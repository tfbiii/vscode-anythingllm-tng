import * as assert from 'assert';
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import * as vscode from 'vscode';
import { suite, suiteSetup, suiteTeardown, test } from 'mocha';
import { AnythingLLMClient, AnythingLLMError } from '../anythingllmClient';
import { Logger } from '../logger';
import {
  Agent,
  appendBoundedObservation,
  decodeReActArguments,
  extractReActContent,
  formatObservationContext,
  getCommandPrefixGuard,
  hasEmptyTerminalStdout,
  normalizeMaxIterations,
  normalizeTerminalCommandKey,
  normalizeTerminalVariantKey,
  parseReActAction,
  ReActFailureGuards,
  truncateObservation,
} from '../agent';
import { ChatPanelProvider } from '../chatPanel';
import { Config } from '../config';
import { executeTool } from '../agentTools';
import { requestPermission } from '../agentPermissions';
import { HistoryStore } from '../historyStore';
import { createLanguageModelTools } from '../languageModelTools';
import { StateManager } from '../state';
import { SecretStore } from '../secretStore';
import type { ToolContext } from '../agentTools';

function createStreamingClient(responses: string[], prompts: string[] = []): AnythingLLMClient {
  let responseIndex = 0;
  return {
    async streamChat(
      _workspaceSlug: string,
      options: { message: string },
      onChunk: (chunk: { id: string; type: string; textResponse: string; close: boolean }) => void
    ) {
      prompts.push(options.message);
      onChunk({
        id: 'test',
        type: 'textResponse',
        textResponse: responses[responseIndex++] ?? '',
        close: true,
      });
    },
  } as unknown as AnythingLLMClient;
}

async function withAutomaticallyAllowedTool<T>(callback: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(vscode.window, 'showQuickPick');
  Object.defineProperty(vscode.window, 'showQuickPick', {
    configurable: true,
    writable: true,
    value: async () => ({ label: 'Always allow', decision: 'always_allow' }),
  });

  try {
    return await callback();
  } finally {
    if (descriptor) {
      Object.defineProperty(vscode.window, 'showQuickPick', descriptor);
    } else {
      Reflect.deleteProperty(vscode.window, 'showQuickPick');
    }
  }
}

function createTerminalToolContext(): ToolContext {
  return {
    workspaceSlug: 'workspace',
    client: createStreamingClient([]),
    shell: process.env.ComSpec,
  };
}

let historyStorageRoot = '';
let historyStorageCounter = 0;

function createHistoryContext(values = new Map<string, unknown>()): vscode.ExtensionContext {
  const context = {
    globalStorageUri: vscode.Uri.file(path.join(historyStorageRoot, String(++historyStorageCounter))),
    globalState: {
      keys: () => Array.from(values.keys()),
      get: <T>(key: string, defaultValue?: T): T | undefined =>
        values.has(key) ? values.get(key) as T : defaultValue,
      update: async (key: string, value: unknown) => {
        if (value === undefined) values.delete(key);
        else values.set(key, value);
      },
    },
  } as unknown as vscode.ExtensionContext;
  return context;
}

function createHistoryStore(): HistoryStore {
  return new HistoryStore(createHistoryContext());
}

type ChatPanelHarness = ChatPanelProvider & {
  testOutbound: Array<{ type: string; payload?: unknown }>;
};

function createPanelHarness(client: AnythingLLMClient, historyStore = createHistoryStore()): ChatPanelHarness {
  const panel = Object.create(ChatPanelProvider.prototype) as ChatPanelHarness;
  const outbound: Array<{ type: string; payload?: unknown }> = [];
  Object.defineProperties(panel, {
    client: { value: client },
    historyStore: { value: historyStore },
    panel: { value: { webview: { postMessage: (message: { type: string; payload?: unknown }) => {
      outbound.push(message);
    } } } },
    testOutbound: { value: outbound },
  });
  return panel;
}

class WebviewTestElement {
  value = '';
  textContent = '';
  className = '';
  dataset: Record<string, string> = {};
  disabled = false;
  scrollHeight = 0;
  scrollTop = 0;
  style: Record<string, string> = {};
  children: WebviewTestElement[] = [];
  private html = '';
  private listeners = new Map<string, Array<(event: { target: WebviewTestElement }) => void>>();
  private classes = new Set<string>();
  classList = {
    add: (...names: string[]) => names.forEach((name) => this.classes.add(name)),
    remove: (...names: string[]) => names.forEach((name) => this.classes.delete(name)),
    contains: (name: string) => this.classes.has(name),
    toggle: (name: string, force?: boolean) => {
      const add = force ?? !this.classes.has(name);
      if (add) this.classes.add(name);
      else this.classes.delete(name);
      return add;
    },
  };
  get innerHTML(): string { return this.html; }
  set innerHTML(value: string) { this.html = value; this.children = []; }
  addEventListener(type: string, listener: (event: { target: WebviewTestElement }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ target: this });
  }
  appendChild(child: WebviewTestElement): void { this.children.push(child); }
  querySelector(selector: string): WebviewTestElement | null {
    const className = selector.startsWith('.') ? selector.slice(1) : '';
    for (const child of this.children) {
      if (className && child.className.split(/\s+/).includes(className)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
  querySelectorAll(): WebviewTestElement[] { return []; }
  focus(): void {}
}

async function createWebviewHarness() {
  const elements: Record<string, WebviewTestElement> = {};
  for (const id of [
    'workspace-select', 'thread-select', 'btn-agent', 'btn-new-thread', 'btn-upload', 'btn-search',
    'btn-clear', 'btn-settings', 'auth-banner', 'auth-base-url', 'btn-set-api-key', 'messages',
    'progress', 'progress-text', 'input', 'input-wrapper', 'btn-send', 'btn-stop',
    'active-command', 'chat-mode', 'citations-status', 'editor-ctx-hint', 'agent-status-hint',
    'settings-modal', 'image-previews',
  ]) elements[id] = new WebviewTestElement();
  elements['settings-modal'].classList.add('hidden');
  const outbound: Array<{ type: string; payload?: unknown }> = [];
  let receiver: ((event: { data: unknown }) => void) | undefined;
  let saved: unknown = { walkthroughDismissed: true };
  const document = {
    body: new WebviewTestElement(),
    querySelector: (selector: string) => selector.startsWith('#') ? elements[selector.slice(1)] ?? null : null,
    querySelectorAll: () => [],
    getElementById: (id: string) => elements[id] ?? null,
    createElement: () => new WebviewTestElement(),
    addEventListener: () => undefined,
  };
  const window = {
    addEventListener: (type: string, listener: (event: { data: unknown }) => void) => {
      if (type === 'message') receiver = listener;
    },
  };
  const api = {
    getState: () => saved,
    setState: (value: unknown) => { saved = value; },
    postMessage: (message: { type: string; payload?: unknown }) => { outbound.push(message); },
  };
  const script = await fs.readFile(path.join(__dirname, '..', '..', 'media', 'chat-ui.js'), 'utf8');
  vm.runInNewContext(script, {
    document, window, acquireVsCodeApi: () => api, setTimeout, clearTimeout,
    requestAnimationFrame: (callback: () => void) => callback(),
  });
  assert.ok(receiver);
  return {
    elements, outbound,
    receive: (message: unknown) => receiver!({ data: message }),
  };
}

suite('Command Palette contributions', () => {
  test('standalone metadata and settings About section do not retain upstream donation branding', async () => {
    const root = path.join(__dirname, '..', '..');
    const files = [
      'package.json',
      'README.md',
      path.join('src', 'chatPanel.ts'),
      path.join('media', 'chat-ui.js'),
    ];
    const removedBranding = new RegExp([
      ['saw', 'eria'].join(''),
      ['pay', 'pal'].join(''),
      ['do', 'nasi'].join(''),
      ['anythingllm', 'assistant'].join('-'),
      ['v0', '3', '5'].join('\\.'),
    ].join('|'), 'i');
    for (const file of files) {
      const content = await fs.readFile(path.join(root, file), 'utf8');
      assert.doesNotMatch(content, removedBranding, `${file} contains removed branding`);
    }

    const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as {
      icon: string;
      author: { name: string; url: string };
      homepage: string;
      bugs: { url: string };
      repository: { url: string };
    };
    assert.strictEqual(manifest.author.name, 'NBS Computers');
    assert.strictEqual(manifest.author.url, 'https://github.com/tfbiii');
    assert.strictEqual(manifest.homepage, 'https://github.com/tfbiii/vscode-anythingllm-tng#readme');
    assert.strictEqual(manifest.bugs.url, 'https://github.com/tfbiii/vscode-anythingllm-tng/issues');
    assert.strictEqual(manifest.repository.url, 'https://github.com/tfbiii/vscode-anythingllm-tng');

    const chatPanel = await fs.readFile(path.join(root, 'src', 'chatPanel.ts'), 'utf8');
    const webview = await fs.readFile(path.join(root, 'media', 'chat-ui.js'), 'utf8');
    const readme = await fs.readFile(path.join(root, 'README.md'), 'utf8');
    assert.match(chatPanel, /vscode\.extensions\.getExtension\('nbs-computers\.anythingllm-tng'\)\?\.packageJSON\.version/);
    assert.match(webview, /AnythingLLM TNG Settings/);
    assert.match(webview, /AnythingLLM TNG by NBS/);
    assert.match(webview, /THIRD_PARTY_NOTICES\.md/);
    assert.match(webview, /github\.com\/tfbiii\/vscode-anythingllm-tng/);
    assert.match(readme, /standalone fork of \[riphputra\/vscode-anythingllm-chat\]\(https:\/\/github\.com\/riphputra\/vscode-anythingllm-chat\) at `v1\.1\.3`/);
    assert.match(readme, /pre-fork history/);
    assert.match(readme, /\[THIRD_PARTY_NOTICES\.md\]\(\.\/THIRD_PARTY_NOTICES\.md\).*preserved MIT license notice/);
    assert.match(readme, /\[x\] Workspace-aware chat threads in the panel UI/);
  });

  test('TNG contributions use isolated IDs and nonduplicated command titles', async () => {
    const manifest = JSON.parse(await fs.readFile(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
      icon: string;
      contributes: {
        commands: Array<{ command: string; category?: string; title: string }>;
        keybindings: Array<{ command: string; key: string; mac: string }>;
        configuration: { properties: Record<string, unknown> };
        viewsContainers: { activitybar: Array<{ id: string; title: string; icon: string }> };
        views: Record<string, Array<{ id: string }>>;
      };
    };
    const contributions = manifest.contributes;
    const commands = contributions.commands;
    assert.ok(commands.length > 0);
    for (const command of commands) {
      assert.ok(command.command.startsWith('anythingllmTng.'));
      assert.strictEqual(command.category, 'AnythingLLM TNG');
      assert.ok(!command.title.startsWith('AnythingLLM TNG: '), `${command.command} repeats its category`);
    }
    assert.ok(Object.keys(contributions.configuration.properties).every((key) => key.startsWith('anythingllmTng.')));
    assert.deepStrictEqual(contributions.viewsContainers.activitybar.map(({ id, title, icon }) => ({ id, title, icon })), [
      { id: 'anythingllm-tng-sidebar', title: 'AnythingLLM TNG', icon: 'media/activity-bar-icon.svg' },
    ]);
    assert.strictEqual(manifest.icon, 'media/icon.png');
    assert.ok(contributions.views['anythingllm-tng-sidebar'].every(({ id }) => id.startsWith('anythingllmTng.')));
    const allContributions = JSON.stringify(contributions);
    assert.doesNotMatch(allContributions, /anythingllm\./);
    assert.doesNotMatch(allContributions, /anythingllm_(?!tng_)/);
    assert.doesNotMatch(allContributions, /anythingllm-(?!tng)/);
    assert.deepStrictEqual(contributions.keybindings, [
      { command: 'anythingllmTng.openChatPanel', key: 'ctrl+k ctrl+shift+a', mac: 'cmd+k cmd+shift+a' },
      { command: 'anythingllmTng.toggleAgentMode', key: 'ctrl+k ctrl+shift+g', mac: 'cmd+k cmd+shift+g' },
    ]);
  });

  test('API key operations never read or write the old secret', async () => {
    const extension = vscode.extensions.getExtension('nbs-computers.anythingllm-tng');
    assert.ok(extension);
    await extension.activate();
    const values = new Map<string, string>([['anythingllm.apiKey', 'old-key']]);
    const accesses: string[] = [];
    const context = {
      secrets: {
        get: async (key: string) => { accesses.push(`get:${key}`); return values.get(key); },
        store: async (key: string, value: string) => { accesses.push(`store:${key}`); values.set(key, value); },
        delete: async (key: string) => { accesses.push(`delete:${key}`); values.delete(key); },
      },
    } as unknown as vscode.ExtensionContext;
    const store = new SecretStore(context);
    assert.strictEqual(await store.getApiKey(), undefined);
    await store.setApiKey('new-key');
    assert.strictEqual(await store.getApiKey(), 'new-key');
    await store.deleteApiKey();
    assert.strictEqual(values.get('anythingllm.apiKey'), 'old-key');
    assert.deepStrictEqual(accesses, [
      'get:anythingllmTng.apiKey', 'store:anythingllmTng.apiKey',
      'get:anythingllmTng.apiKey', 'delete:anythingllmTng.apiKey',
    ]);
  });

  test('configuration reads and writes only the TNG section', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'getConfiguration');
    const sections: Array<string | undefined> = [];
    Object.defineProperty(vscode.workspace, 'getConfiguration', {
      configurable: true,
      value: (section?: string) => {
        sections.push(section);
        return {
          get: (_key: string, defaultValue: unknown) => defaultValue,
          update: async () => undefined,
        };
      },
    });
    try {
      assert.strictEqual(Config.baseUrl, 'http://localhost:3001/api');
      await Config.setDefaultWorkspace('test');
      assert.deepStrictEqual(sections, ['anythingllmTng', 'anythingllmTng']);
    } finally {
      if (descriptor) Object.defineProperty(vscode.workspace, 'getConfiguration', descriptor);
      else Reflect.deleteProperty(vscode.workspace, 'getConfiguration');
    }
  });
});

suite('Native AnythingLLM language model tools', () => {
  const names = [
    'anythingllm_tng_list_workspaces',
    'anythingllm_tng_vector_search',
    'anythingllm_tng_query_workspace',
    'anythingllm_tng_upload_document',
  ];

  test('contributes and registers all tools without a chat participant', async () => {
    const manifest = JSON.parse(await fs.readFile(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
      contributes: {
        chatParticipants?: unknown;
        languageModelTools: Array<{ name: string; toolReferenceName: string; tags: string[]; displayName: string; inputSchema: { type: string }; canBeReferencedInPrompt: boolean }>;
      };
    };
    assert.strictEqual(manifest.contributes.chatParticipants, undefined);
    assert.deepStrictEqual(manifest.contributes.languageModelTools.map((item) => item.name), names);
    assert.deepStrictEqual(manifest.contributes.languageModelTools.map((item) => item.toolReferenceName), [
      'anythingllmTngListWorkspaces', 'anythingllmTngVectorSearch',
      'anythingllmTngQueryWorkspace', 'anythingllmTngUploadDocument',
    ]);
    assert.ok(manifest.contributes.languageModelTools.every((item) =>
      item.inputSchema.type === 'object' && item.canBeReferencedInPrompt &&
      item.displayName.startsWith('AnythingLLM TNG: ') && item.tags.length === 1 && item.tags[0] === 'anythingllm-tng'
    ));
    const extension = vscode.extensions.getExtension('nbs-computers.anythingllm-tng');
    assert.ok(extension);
    await extension.activate();
    for (const name of names) {
      assert.ok(vscode.lm.tools.some((tool) => tool.name === name), `Missing registered tool ${name}`);
    }
  });

  test('routes list, search, chat, thread chat and text upload through the client', async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ path: string; method: string; body: unknown }> = [];
    globalThis.fetch = async (input, init) => {
      const requestPath = new URL(String(input)).pathname;
      let body: unknown;
      if (init?.body instanceof FormData) {
        const file = init.body.get('file');
        assert.ok(file instanceof File);
        body = { name: file.name, content: await file.text(), addToWorkspaces: init.body.get('addToWorkspaces') };
      } else {
        body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      }
      requests.push({ path: requestPath, method: init?.method ?? 'GET', body });
      if (requestPath.endsWith('/workspaces')) {
        return new Response(JSON.stringify({ workspaces: [{ id: 1, name: 'Docs', slug: 'docs' }] }), { status: 200 });
      }
      if (requestPath.endsWith('/vector-search')) {
        return new Response(JSON.stringify({
          results: [{ score: 0.9, document: { name: 'guide.txt', type: 'text' }, text: 'Matching text' }],
        }), { status: 200 });
      }
      if (requestPath.endsWith('/chat')) {
        return new Response(JSON.stringify({ type: 'textResponse', textResponse: 'Answer', sources: [{ title: 'Guide' }] }), { status: 200 });
      }
      if (requestPath.endsWith('/document/upload')) {
        return new Response(JSON.stringify({ success: true, documents: [{ id: '1', name: 'notes.txt' }] }), { status: 200 });
      }
      throw new Error('Unexpected mocked route');
    };
    try {
      const tools = createLanguageModelTools(new AnythingLLMClient(async () => 'secret-key'));
      const invoke = async (name: string, input: unknown): Promise<string> => {
        const entry = tools.find((item) => item.name === name);
        assert.ok(entry);
        const result = await entry.tool.invoke({ input, toolInvocationToken: undefined }, new vscode.CancellationTokenSource().token);
        assert.ok(result instanceof vscode.LanguageModelToolResult);
        const part = result.content[0];
        assert.ok(part instanceof vscode.LanguageModelTextPart);
        return part.value;
      };
      assert.match(await invoke(names[0], {}), /"slug":"docs"/);
      assert.match(await invoke(names[1], { workspaceSlug: 'my docs', query: 'hello', topN: 6 }), /Matching text/);
      assert.match(await invoke(names[2], { workspaceSlug: 'my docs', message: 'question' }), /Answer/);
      assert.match(await invoke(names[2], { workspaceSlug: 'my docs', message: 'thread question', threadSlug: 't/1', mode: 'query' }), /Answer/);
      assert.match(await invoke(names[3], { fileName: 'notes.txt', content: 'hello world' }), /not embedded/i);
      assert.deepStrictEqual(requests, [
        { path: '/api/v1/workspaces', method: 'GET', body: undefined },
        { path: '/api/v1/workspace/my%20docs/vector-search', method: 'POST', body: { query: 'hello', topN: 6 } },
        { path: '/api/v1/workspace/my%20docs/chat', method: 'POST', body: { message: 'question', mode: 'chat' } },
        { path: '/api/v1/workspace/my%20docs/thread/t%2F1/chat', method: 'POST', body: { message: 'thread question', mode: 'query' } },
        { path: '/api/v1/document/upload', method: 'POST', body: { name: 'notes.txt', content: 'hello world', addToWorkspaces: null } },
      ]);
      for (const name of names.slice(1)) {
        const entry = tools.find((tool) => tool.name === name);
        assert.ok(entry?.tool.prepareInvocation);
        const input = name === names[1] ? { workspaceSlug: 'docs', query: 'find' }
          : name === names[2] ? { workspaceSlug: 'docs', message: 'ask' }
            : { fileName: 'notes.txt', content: 'private' };
        const prepared = await entry.tool.prepareInvocation({ input }, new vscode.CancellationTokenSource().token);
        assert.ok(prepared?.confirmationMessages);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('rejects invalid input and masks server errors containing secrets', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(JSON.stringify({ error: 'secret-key from server' }), { status: 403 });
    };
    try {
      const tools = createLanguageModelTools(new AnythingLLMClient(async () => 'secret-key'));
      const invoke = async (name: string, input: unknown): Promise<void> => {
        const entry = tools.find((item) => item.name === name);
        assert.ok(entry);
        await entry.tool.invoke({ input, toolInvocationToken: undefined }, new vscode.CancellationTokenSource().token);
      };
      await assert.rejects(invoke(names[1], { workspaceSlug: 'docs', query: 'test', topN: 0 }), /topN/);
      await assert.rejects(invoke(names[3], { fileName: '../secret.txt', content: 'text' }), /plain file name/);
      await assert.rejects(invoke(names[2], { workspaceSlug: 'docs', message: ' ' }), /message/);
      assert.strictEqual(calls, 0);
      await assert.rejects(invoke(names[0], {}), (err: unknown) =>
        err instanceof Error && /denied access/i.test(err.message) && !err.message.includes('secret-key')
      );
      assert.strictEqual(calls, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('reports rejected chat and upload responses without leaking their content or retrying', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async (input) => {
      calls++;
      if (String(input).endsWith('/chat')) {
        return new Response(JSON.stringify({ type: 'abort', error: 'secret-key', textResponse: '' }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'secret-key' }), { status: 500 });
    };
    try {
      const tools = createLanguageModelTools(new AnythingLLMClient(async () => 'secret-key'));
      const token = new vscode.CancellationTokenSource();
      try {
        await assert.rejects(Promise.resolve(tools[2].tool.invoke({
          input: { workspaceSlug: 'docs', message: 'question' }, toolInvocationToken: undefined,
        }, token.token)), (err: unknown) =>
          err instanceof Error && !err.message.includes('secret-key')
        );
        await assert.rejects(Promise.resolve(tools[3].tool.invoke({
          input: { fileName: 'notes.txt', content: 'text' }, toolInvocationToken: undefined,
        }, token.token)), (err: unknown) =>
          err instanceof Error && !err.message.includes('secret-key')
        );
      } finally {
        token.dispose();
      }
      assert.strictEqual(calls, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('cancels an in-flight tool request without retrying', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    let started: (() => void) | undefined;
    const requestStarted = new Promise<void>((resolve) => { started = resolve; });
    globalThis.fetch = async (_input, init) => {
      calls++;
      started?.();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    };
    const token = new vscode.CancellationTokenSource();
    try {
      const tool = createLanguageModelTools(new AnythingLLMClient(async () => 'key'))[1].tool;
      const result = Promise.resolve(tool.invoke({
        input: { workspaceSlug: 'docs', query: 'test' }, toolInvocationToken: undefined,
      }, token.token));
      await requestStarted;
      token.cancel();
      await assert.rejects(result, (err: unknown) => err instanceof vscode.CancellationError);
      assert.strictEqual(calls, 1);
    } finally {
      token.dispose();
      globalThis.fetch = originalFetch;
    }
  });
});

suite('Agent ReAct parsing and observations', () => {
  let sysAuditWorkspacePath = '';
  let workspaceFoldersDescriptor: PropertyDescriptor | undefined;
  let initialWorkspaceSlug = '';
  let initialThreadSlug = 'default';

  suiteSetup(async () => {
    sysAuditWorkspacePath = await fs.mkdtemp(path.join(os.tmpdir(), 'anythingllm-agent-test-'));
    historyStorageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'anythingllm-history-test-'));
    await fs.mkdir(path.join(sysAuditWorkspacePath, 'SysAudit'));
    workspaceFoldersDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
    initialWorkspaceSlug = StateManager.instance.activeWorkspaceSlug;
    initialThreadSlug = StateManager.instance.activeThreadSlug;
    Object.defineProperty(vscode.workspace, 'workspaceFolders', {
      configurable: true,
      value: [{
        uri: vscode.Uri.file(sysAuditWorkspacePath),
        name: path.basename(sysAuditWorkspacePath),
        index: 0,
      }],
    });
  });

  suiteTeardown(async () => {
    if (workspaceFoldersDescriptor) {
      Object.defineProperty(vscode.workspace, 'workspaceFolders', workspaceFoldersDescriptor);
    } else {
      Reflect.deleteProperty(vscode.workspace, 'workspaceFolders');
    }
    if (sysAuditWorkspacePath) {
      await fs.rm(sysAuditWorkspacePath, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
    if (historyStorageRoot) {
      await fs.rm(historyStorageRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
    if (initialWorkspaceSlug) {
      StateManager.instance.setActiveThread(initialWorkspaceSlug, initialThreadSlug);
    }
  });

  test('migrates all legacy histories to files and preserves thread scope, pins and exports', async () => {
    const pinned = { id: 'pin', role: 'user', content: 'x'.repeat(530000), timestamp: 1, pinned: true };
    const session = {
      id: 'legacy-id', workspaceSlug: 'legacy', threadSlug: 'default',
      createdAt: 1, updatedAt: 1, title: 'Legacy', messages: [pinned],
    };
    const threadSession = { ...session, id: 'thread-id', threadSlug: 'thread', messages: [{ ...pinned, id: 'thread-pin' }] };
    const values = new Map<string, unknown>([
      ['anythingllm.chatHistory.legacy', [session]],
      ['anythingllm.chatHistory.legacy.thread', [threadSession]],
      ['anythingllm.activeSession.legacy', 'legacy-id'],
      ['anythingllm.activeSession.legacy.thread', 'thread-id'],
      ['unrelated', 'keep'],
    ]);
    const context = createHistoryContext(values);
    const store = new HistoryStore(context);
    await store.initialize();
    assert.ok(!values.has('anythingllm.chatHistory.legacy'));
    assert.ok(!values.has('anythingllm.chatHistory.legacy.thread'));
    assert.ok(!values.has('anythingllm.activeSession.legacy'));
    assert.ok(!values.has('anythingllm.activeSession.legacy.thread'));
    assert.strictEqual(values.get('anythingllmTng.activeSession.legacy'), 'legacy-id');
    assert.strictEqual(values.get('anythingllmTng.activeSession.legacy.thread'), 'thread-id');
    assert.strictEqual(values.get('unrelated'), 'keep');
    const files = await fs.readdir(path.join(context.globalStorageUri.fsPath, 'history'));
    assert.strictEqual(files.filter((file) => file.endsWith('.json')).length, 2);
    assert.strictEqual((await store.getSession('legacy'))?.messages[0].pinned, true);
    assert.strictEqual((await store.getSession('legacy', 'thread'))?.messages[0].id, 'thread-pin');
    assert.strictEqual(JSON.parse(await store.exportToJson('legacy')).id, 'legacy-id');
    assert.match(await store.exportToMarkdown('legacy'), /Legacy/);
    await store.clearSession('legacy');
    assert.strictEqual((await store.getSession('legacy'))?.messages[0].excludeFromContext, true);
    const reopened = new HistoryStore(context);
    await reopened.initialize();
    assert.strictEqual((await reopened.getSession('legacy'))?.messages[0].id, 'pin');
    assert.strictEqual((await reopened.getSession('legacy', 'thread'))?.messages[0].id, 'thread-pin');
    assert.strictEqual((await fs.readdir(path.join(context.globalStorageUri.fsPath, 'history'))).length, 2);
  });

  test('preserves existing file-backed TNG history and migrates its active pointer before use', async () => {
    const session = {
      id: 'existing-id', workspaceSlug: 'existing', threadSlug: 'thread',
      createdAt: 1, updatedAt: 1, title: 'Existing', messages: [],
    };
    const values = new Map<string, unknown>([['anythingllm.activeSession.existing.thread', session.id]]);
    const context = createHistoryContext(values);
    const historyDir = path.join(context.globalStorageUri.fsPath, 'history');
    await fs.mkdir(historyDir, { recursive: true });
    const filename = createHash('sha256').update('anythingllm.chatHistory.existing.thread').digest('hex') + '.json';
    await fs.writeFile(path.join(historyDir, filename), JSON.stringify([session]));
    const store = new HistoryStore(context);
    assert.strictEqual((await store.getOrCreateSession('existing', 'thread')).id, session.id);
    assert.strictEqual(values.get('anythingllmTng.activeSession.existing.thread'), session.id);
    assert.ok(!values.has('anythingllm.activeSession.existing.thread'));
    assert.deepStrictEqual(await fs.readdir(historyDir), [filename]);
  });

  test('retains and retries legacy active pointers on cleanup failure or conflicts', async () => {
    const oldKey = 'anythingllm.activeSession.retry';
    const newKey = 'anythingllmTng.activeSession.retry';
    const values = new Map<string, unknown>([[oldKey, 'saved'], [newKey, 'different']]);
    const context = createHistoryContext(values);
    const store = new HistoryStore(context);
    await assert.rejects(store.initialize(), /existing active session differs/);
    assert.strictEqual(values.get(oldKey), 'saved');
    values.delete(newKey);
    const update = context.globalState.update.bind(context.globalState);
    let fail = true;
    context.globalState.update = async (key, value) => {
      if (key === oldKey && value === undefined && fail) {
        fail = false;
        throw new Error('simulated pointer cleanup failure');
      }
      await update(key, value);
    };
    await assert.rejects(store.initialize(), /simulated pointer cleanup failure/);
    assert.strictEqual(values.get(oldKey), 'saved');
    assert.strictEqual(values.get(newKey), 'saved');
    await store.initialize();
    assert.ok(!values.has(oldKey));
    assert.strictEqual(values.get(newKey), 'saved');
  });

  test('retries interrupted migration without losing data and rejects conflicting files', async () => {
    const key = 'anythingllm.chatHistory.retry';
    const legacy = [{ id: 'old', workspaceSlug: 'retry', messages: [] }];
    const values = new Map<string, unknown>([[key, legacy]]);
    const context = createHistoryContext(values);
    const update = context.globalState.update.bind(context.globalState);
    let fail = true;
    context.globalState.update = async (item, value) => {
      if (item === key && fail) {
        fail = false;
        throw new Error('simulated cleanup failure');
      }
      await update(item, value);
    };
    const store = new HistoryStore(context);
    await assert.rejects(store.initialize(), /simulated cleanup failure/);
    assert.deepStrictEqual(values.get(key), legacy);
    await store.initialize();
    assert.ok(!values.has(key));
    assert.deepStrictEqual(await store.listSessions('retry'), legacy);
    values.set(key, [{ id: 'different' }]);
    await assert.rejects(new HistoryStore(context).initialize(), /existing history differs/);
    assert.deepStrictEqual(values.get(key), [{ id: 'different' }]);
    assert.deepStrictEqual(await store.listSessions('retry'), legacy);
  });

  test('retains legacy history when the storage directory cannot be created', async () => {
    const key = 'anythingllm.chatHistory.failed';
    const values = new Map<string, unknown>([[key, [{ id: 'preserved' }]]]);
    const context = createHistoryContext(values);
    await fs.writeFile(context.globalStorageUri.fsPath, 'not a directory');
    await assert.rejects(new HistoryStore(context).initialize());
    assert.deepStrictEqual(values.get(key), [{ id: 'preserved' }]);
  });

  test('serializes overlapping chat writes without losing messages', async () => {
    const store = createHistoryStore();
    await Promise.all(['one', 'two', 'three'].map((id) => store.addMessage('parallel', {
      id, role: 'user', content: id, timestamp: Date.now(),
    })));
    assert.deepStrictEqual((await store.getSession('parallel'))?.messages.map((message) => message.id), [
      'one', 'two', 'three',
    ]);
  });

  test('reads and updates workspace chat history with scope-aware errors', async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ path: string; method: string; body: unknown }> = [];
    let denied = false;
    globalThis.fetch = async (input, init) => {
      requests.push({
        path: new URL(String(input)).pathname,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      if (denied) return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 });
      if (init?.method === 'POST') return new Response(JSON.stringify({ workspace: { openAiHistory: 12 } }), { status: 200 });
      return new Response(JSON.stringify({ workspace: [{ openAiHistory: 12 }] }), { status: 200 });
    };
    try {
      const client = new AnythingLLMClient(async () => 'test-key');
      assert.strictEqual(await client.getWorkspaceChatHistory('my workspace'), 12);
      await client.updateWorkspaceChatHistory('my workspace', 12);
      assert.deepStrictEqual(requests[1], {
        path: '/api/v1/workspace/my%20workspace/update', method: 'POST', body: { openAiHistory: 12 },
      });
      await assert.rejects(client.updateWorkspaceChatHistory('my workspace', 51), /0 to 50/);
      denied = true;
      await assert.rejects(client.updateWorkspaceChatHistory('my workspace', 6), (err: unknown) =>
        err instanceof AnythingLLMError && err.status === 403 && /workspace scope/i.test(err.message)
      );
      assert.strictEqual(requests.length, 3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('never sends client history on stream-chat even when passed by an older caller', async () => {
    const originalFetch = globalThis.fetch;
    let body: Record<string, unknown> | undefined;
    globalThis.fetch = async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response('', { status: 200 });
    };
    try {
      const client = new AnythingLLMClient(async () => 'test-key');
      const options = {
        message: 'Hello', threadSlug: 'default',
        history: [{ role: 'user', content: 'must not be sent' }],
      };
      await client.streamChat('workspace', options, () => undefined);
      assert.ok(body);
      assert.strictEqual(body.history, undefined);
      assert.strictEqual(body.message, 'Hello');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('workspace chat history settings report server values and 403 without updating another workspace', async () => {
    const originalFetch = globalThis.fetch;
    const originalWorkspace = StateManager.instance.activeWorkspaceSlug;
    const requests: string[] = [];
    let denied = false;
    globalThis.fetch = async (input, init) => {
      requests.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`);
      if (denied) return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 });
      if (init?.method === 'POST') return new Response('{}', { status: 200 });
      return new Response(JSON.stringify({ workspace: { openAiHistory: 6 } }), { status: 200 });
    };
    try {
      StateManager.instance.setActiveWorkspace('settings-workspace');
      const panel = createPanelHarness(new AnythingLLMClient(async () => 'test-key'));
      const handler = panel as unknown as {
        handleWorkspaceChatHistory(payload: { workspaceSlug: string; requestId: number }, value?: number): Promise<void>;
      };
      await handler.handleWorkspaceChatHistory({ workspaceSlug: 'settings-workspace', requestId: 1 });
      assert.deepStrictEqual(panel.testOutbound.at(-1)?.payload, {
        workspaceSlug: 'settings-workspace', requestId: 1, value: 6, updated: false,
      });
      await handler.handleWorkspaceChatHistory({ workspaceSlug: 'settings-workspace', requestId: 2 }, 6);
      assert.deepStrictEqual(panel.testOutbound.at(-1)?.payload, {
        workspaceSlug: 'settings-workspace', requestId: 2, value: 6, updated: true,
      });
      denied = true;
      await handler.handleWorkspaceChatHistory({ workspaceSlug: 'settings-workspace', requestId: 3 }, 0);
      assert.match(JSON.stringify(panel.testOutbound.at(-1)?.payload), /workspace scope/i);
      const count = requests.length;
      await handler.handleWorkspaceChatHistory({ workspaceSlug: 'other', requestId: 4 }, 0);
      assert.strictEqual(requests.length, count);
      assert.match(JSON.stringify(panel.testOutbound.at(-1)?.payload), /active workspace/i);
    } finally {
      globalThis.fetch = originalFetch;
      StateManager.instance.setActiveWorkspace(originalWorkspace);
    }
  });

  test('parses command code containing shell substitutions and parentheses', () => {
    const args = JSON.stringify({ command: 'Write-Output $(Get-Date)' });
    const action = parseReActAction(`ACTION: terminal_exec(${args})`);

    assert.deepStrictEqual(action, { toolName: 'terminal_exec', argsStr: args });
    assert.deepStrictEqual(decodeReActArguments('terminal_exec', action?.argsStr, ''), {
      ok: true,
      args: { command: 'Write-Output $(Get-Date)' },
    });
  });

  test('parses escaped nested quotes and balanced nested JSON', () => {
    const args = JSON.stringify({
      serverId: 'local',
      toolName: 'inspect',
      args: { command: 'Write-Output "inside (quotes)" $(Get-Date)' },
    });
    const action = parseReActAction(`THOUGHT: inspect nested args\nACTION: mcp_call(${args})`);

    assert.deepStrictEqual(action, { toolName: 'mcp_call', argsStr: args });
  });

  test('decodes file_write objects and one JSON-stringified object layer', () => {
    const fileArgs = { path: 'output.txt', content: 'contents' };
    const encoded = JSON.stringify(fileArgs);

    assert.deepStrictEqual(decodeReActArguments('file_write', encoded, ''), {
      ok: true,
      args: fileArgs,
    });
    assert.deepStrictEqual(decodeReActArguments('file_write', JSON.stringify(encoded), ''), {
      ok: true,
      args: fileArgs,
    });
  });

  test('explains escaping for invalid terminal_exec JSON, including stringified arguments', () => {
    const invalid = '{"command":"C:\\bad\\path"}';
    let parseError = '';
    try {
      JSON.parse(invalid);
    } catch (error) {
      if (error instanceof Error) parseError = error.message.slice(0, 180);
    }
    assert.ok(parseError);
    for (const input of [invalid, JSON.stringify(invalid)]) {
      const result = decodeReActArguments('terminal_exec', input, '');
      assert.strictEqual(result.ok, false);
      if (!result.ok) {
        assert.match(result.error, /Invalid JSON(?:-stringified)? arguments for terminal_exec/);
        assert.ok(result.error.includes('backslashes as \\\\'));
        assert.ok(result.error.includes('inner double quotes as \\"'));
        assert.match(result.error, /or use \/ for Windows paths/);
        assert.ok(result.error.includes(parseError));
      }
    }
  });

  test('a valid tool call resets the malformed-argument streak', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const invalid = 'THOUGHT: Inspect.\nACTION: list_directory({"path":})';
    const valid = 'THOUGHT: Inspect the workspace.\nACTION: list_directory({})';
    const client = createStreamingClient([
      invalid, invalid, valid, invalid, invalid, 'FINAL_ANSWER: Inspection attempted.', 'Inspection attempted.',
    ], prompts);

    await new Agent(client).run('workspace', 'Inspect the workspace', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 20,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 6);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.notStrictEqual(
      (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
      'loop_detected'
    );
  });

  test('stops after three consecutive malformed tool calls with partial progress', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const malformed = 'THOUGHT: Run the command.\nACTION: terminal_exec({"command":"C:\\bad\\path"})';
    const client = createStreamingClient([
      malformed, malformed, malformed, 'Stopped with partial progress.',
    ], prompts);

    await new Agent(client).run('workspace', 'Run the command', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 20,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 3);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 0);
    assert.strictEqual(events.filter((event) => event.type === 'tool_result').length, 3);
    assert.match(prompts[1], /Escape backslashes/);
    assert.match(prompts[3], /partial-progress result/i);
    assert.strictEqual(
      (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
      'loop_detected'
    );
  });

  test('rejects malformed file_write JSON without emitting a tool call', async () => {
    const responses = [
      'THOUGHT: write the file\nACTION: file_write({"path":"output.txt","content":})',
      'THOUGHT: The invalid action was rejected. FINAL_ANSWER: done',
      'Completed.',
    ];
    let responseIndex = 0;
    const client = {
      async streamChat(
        _workspaceSlug: string,
        _options: unknown,
        onChunk: (chunk: { id: string; type: string; textResponse: string; close: boolean }) => void
      ) {
        onChunk({
          id: 'test',
          type: 'textResponse',
          textResponse: responses[responseIndex++] ?? '',
          close: true,
        });
      },
    } as unknown as AnythingLLMClient;
    const events: Array<{ type: string; payload?: unknown }> = [];
    const agent = new Agent(client);

    await agent.run('workspace', 'Write output.txt', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 3,
    });

    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 0);
    assert.ok(events.some((event) =>
      event.type === 'step_failed' &&
      typeof (event.payload as { error?: unknown })?.error === 'string' &&
      (event.payload as { error: string }).error.includes('Invalid JSON arguments for file_write')
    ));
  });

  test('retries raw prose and code dumps with a corrective observation before executing a tool', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const client = createStreamingClient([
      'THOUGHT: Here is the implementation:\n```ts\nconst value = 1;\n```',
      'THOUGHT: Inspect the workspace first.\nACTION: git_status({})',
      'FINAL_ANSWER: The workspace was inspected.',
      'Inspection complete.',
    ], prompts);

    await new Agent(client).run('workspace', 'Inspect and update the workspace', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 5,
    });

    assert.match(prompts[0], /In Agent mode, you MUST use tools/);
    assert.match(prompts[0], /Never dump file contents or code blocks.*file_write/);
    assert.match(prompts[1], /No tool was executed/);
    assert.match(prompts[1], /Respond ONLY with THOUGHT: and a single ACTION:/);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 3);
  });

  test('retries premature final answers containing code or file-change claims', async () => {
    const prematureAnswers = [
      'FINAL_ANSWER: Created the file:\n```ts\nexport const value = 1;\n```',
      'FINAL_ANSWER: Created src/output.ts and verified it.',
    ];

    for (const prematureAnswer of prematureAnswers) {
      const prompts: string[] = [];
      const events: Array<{ type: string; payload?: unknown }> = [];
      const client = createStreamingClient([
        prematureAnswer,
        'THOUGHT: Check the workspace.\nACTION: git_status({})',
        'FINAL_ANSWER: The workspace was checked.',
        'Check complete.',
      ], prompts);

      await new Agent(client).run('workspace', 'Create and verify a file', (event) => events.push(event), undefined, {
        strategy: 'react',
        maxIterations: 5,
      });

      assert.match(prompts[1], /No tool was executed/);
      assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
      assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 3);
    }
  });

  test('resolves absolute workspace paths and rejects outside and symbolic-link paths', async () => {
    const file = path.join(sysAuditWorkspacePath, 'SysAudit', 'absolute-path-test.txt');
    await fs.writeFile(file, 'inside workspace', 'utf8');
    const mixedCase = (value: string) => process.platform === 'win32'
      ? value.replace(/^[a-z]/i, (letter) => letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase())
      : value;
    const context = createTerminalToolContext();

    const listing = await executeTool('list_directory', { path: mixedCase(sysAuditWorkspacePath) }, context);
    assert.strictEqual(listing.ok, true, listing.output);
    assert.match(listing.output, /SysAudit/);
    const read = await executeTool('file_read', { path: mixedCase(file) }, context);
    assert.strictEqual(read.ok, true, read.output);
    assert.match(read.output, /inside workspace/);

    await withAutomaticallyAllowedTool(async () => {
      const writtenFile = path.join(sysAuditWorkspacePath, 'SysAudit', 'absolute-write-test.txt');
      const written = await executeTool('file_write', { path: mixedCase(writtenFile), content: 'absolute write' }, context);
      assert.strictEqual(written.ok, true, written.output);
      assert.strictEqual(await fs.readFile(writtenFile, 'utf8'), 'absolute write');
    });

    for (const outside of [path.dirname(sysAuditWorkspacePath), `${sysAuditWorkspacePath}-sibling`, '..']) {
      for (const tool of ['list_directory', 'file_read']) {
        const result = await executeTool(tool, { path: outside }, context);
        assert.strictEqual(result.ok, false, `${tool}: ${outside}`);
        assert.match(result.output, /outside the workspace/i);
      }
    }
    const write = await executeTool('file_write', { path: path.join('..', 'outside.txt'), content: 'not written' }, context);
    assert.strictEqual(write.ok, false);
    assert.match(write.output, /outside the workspace/i);

    const link = path.join(sysAuditWorkspacePath, 'outside-link');
    await fs.symlink(os.tmpdir(), link, process.platform === 'win32' ? 'junction' : 'dir');
    const linked = await executeTool('list_directory', { path: link }, context);
    assert.strictEqual(linked.ok, false);
    assert.match(linked.output, /symbolic links/i);
  });

  test('skips repeated successful list_directory calls with a corrective observation', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const firstCall = 'THOUGHT: Inspect the target.\nACTION: list_directory({"path":"SysAudit","recursive":false})';
    const reorderedRepeat = 'THOUGHT: Inspect the target again.\nACTION: list_directory({"recursive":false,"path":"SysAudit"})';
    const client = createStreamingClient([
      firstCall,
      reorderedRepeat,
      'FINAL_ANSWER: The directory was inspected.',
      'The directory was inspected.',
    ], prompts);

    await new Agent(client).run('workspace', 'Inspect SysAudit', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 8,
    });

    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.match(prompts[2], /Repeated read-only call skipped/);
    assert.match(prompts[2], /iteration 1.*result is unchanged/i);
    assert.match(prompts[2], /file_read, file_write, or terminal_exec/);
  });

  test('clears repeated-read cache after terminal_exec executes', async () => {
    await withAutomaticallyAllowedTool(async () => {
      const prompts: string[] = [];
      const events: Array<{ type: string; payload?: unknown }> = [];
      const listCall = 'THOUGHT: Inspect the target.\nACTION: list_directory({"path":"SysAudit"})';
      const client = createStreamingClient([
        listCall,
        'THOUGHT: Check the environment.\nACTION: terminal_exec({"command":"echo repeat-guard-test"})',
        listCall,
        'FINAL_ANSWER: The directory was inspected around the command.',
        'The directory was inspected around the command.',
      ], prompts);

      await new Agent(client).run('workspace', 'Inspect SysAudit and verify', (event) => events.push(event), undefined, {
        strategy: 'react',
        maxIterations: 8,
      });

      const toolCalls = events
        .filter((event) => event.type === 'tool_call')
        .map((event) => (event.payload as { tool: string }).tool);
      assert.deepStrictEqual(toolCalls, ['list_directory', 'terminal_exec', 'list_directory']);
      assert.doesNotMatch(prompts[2], /Repeated read-only call skipped/);
    });
  });

  test('direct /agent input sends a stripped goal and Continue retains the originating agent mode', async () => {
    const ui = await createWebviewHarness();
    const { elements, receive, outbound } = ui;
    receive({ type: 'authStatus', payload: { ok: true } });
    receive({ type: 'activeWorkspace', payload: { slug: 'ui-agent', threadSlug: 'default' } });
    elements.input.value = '/agent  ';
    elements['btn-send'].dispatch('click');
    assert.ok(!outbound.some((message) => message.type === 'sendMessage'));
    assert.strictEqual(elements.input.value, '/agent  ');
    elements.input.value = '/agent   Inspect the workspace';
    elements['btn-send'].dispatch('click');
    const first = outbound.filter((message) => message.type === 'sendMessage').at(-1)?.payload as {
      message: string; command: string; agentMode: boolean;
    };
    assert.deepStrictEqual([first.message, first.command, first.agentMode], ['Inspect the workspace', 'agent', true]);
    receive({ type: 'agentStart', payload: { goal: first.message } });
    receive({ type: 'agentPlan', payload: { goal: first.message } });
    elements['btn-agent'].dispatch('click');
    receive({ type: 'chatChunk', payload: { text: 'Result' } });
    receive({ type: 'chatDone', payload: {} });
    const assistant = elements.messages.children.filter((child) =>
      child.className.includes('role-assistant')
    ).at(-1);
    assert.strictEqual(assistant?.dataset.command, 'agent');
    assert.match(assistant?.querySelector('.message-header')?.innerHTML ?? '', /\/agent/);
    const followups = assistant?.querySelector('.followups');
    const continueButton = followups?.children.find((child) => child.textContent === 'Continue');
    assert.ok(continueButton);
    continueButton.dispatch('click');
    const next = outbound.filter((message) => message.type === 'sendMessage').at(-1)?.payload as {
      message: string; command: string; agentMode: boolean;
    };
    assert.deepStrictEqual([next.message, next.command, next.agentMode], ['Continue from the previous result', 'agent', true]);
  });

  test('ask follow-ups retain ask mode after the agent toggle changes mid-response', async () => {
    const { elements, receive, outbound } = await createWebviewHarness();
    receive({ type: 'authStatus', payload: { ok: true } });
    receive({ type: 'activeWorkspace', payload: { slug: 'ui-ask', threadSlug: 'default' } });
    elements.input.value = '/agently is not a command';
    elements['btn-send'].dispatch('click');
    elements['btn-agent'].dispatch('click');
    receive({ type: 'chatStart', payload: { command: 'ask' } });
    receive({ type: 'chatChunk', payload: { text: 'Answer' } });
    receive({ type: 'chatDone', payload: {} });
    const assistant = elements.messages.children.filter((child) =>
      child.className.includes('role-assistant')
    ).at(-1);
    assert.strictEqual(assistant?.dataset.command, 'ask');
    const followup = assistant?.querySelector('.followups')?.children.find((child) => child.textContent === 'More detail');
    assert.ok(followup);
    followup.dispatch('click');
    const sent = outbound.filter((message) => message.type === 'sendMessage').map((message) =>
      message.payload as { message: string; command: string; agentMode: boolean }
    );
    assert.deepStrictEqual([sent[0].message, sent[0].command, sent[0].agentMode], ['/agently is not a command', 'ask', false]);
    assert.deepStrictEqual([sent[1].command, sent[1].agentMode], ['ask', false]);
  });

  test('host routes direct /agent text to the selected thread and records the agent tag', async () => {
    const workspace = 'direct-agent-host';
    const store = createHistoryStore();
    const panel = createPanelHarness(createStreamingClient([]), store);
    const runs: Array<{ goal: string; workspace: string; thread: string }> = [];
    Object.defineProperty(panel, 'runAgent', {
      value: async (goal: string, slug: string, thread: string) => { runs.push({ goal, workspace: slug, thread }); },
    });
    const dispatcher = panel as unknown as { handleSendMessage(payload: unknown): Promise<void> };
    try {
      StateManager.instance.setActiveWorkspace(workspace);
      StateManager.instance.setActiveThread(workspace, 'chosen');
      await dispatcher.handleSendMessage({ message: '/agent   Inspect files', command: 'ask', workspaceSlug: workspace, agentMode: false });
      assert.deepStrictEqual(runs, [{ goal: 'Inspect files', workspace, thread: 'chosen' }]);
      const session = await store.getSession(workspace, 'chosen');
      assert.deepStrictEqual(session?.messages.map((m) => [m.content, m.command]), [['Inspect files', 'agent']]);
      await dispatcher.handleSendMessage({
        message: '/agent Keep this draft', command: 'ask', workspaceSlug: workspace,
        expectedThreadSlug: 'other', agentMode: false,
      });
      assert.strictEqual(runs.length, 1);
      assert.ok(panel.testOutbound.some((message) => message.type === 'chatError' &&
        JSON.stringify(message.payload).includes('/agent Keep this draft')));
      await dispatcher.handleSendMessage({ message: '/agent ', command: 'ask', workspaceSlug: workspace, agentMode: false });
      assert.strictEqual(runs.length, 1);
      assert.ok(panel.testOutbound.some((message) => message.type === 'chatError' && JSON.stringify(message.payload).includes('empty')));
    } finally {
      StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
      StateManager.instance.setActiveThread(workspace, 'default');
    }
  });

  test('webview thread selection restores drafts by workspace and thread and ignores stale lists', async () => {
    const ui = await createWebviewHarness();
    const { elements, receive, outbound } = ui;
    receive({ type: 'authStatus', payload: { ok: true } });
    receive({ type: 'activeWorkspace', payload: { slug: 'alpha', threadSlug: 'default' } });
    receive({ type: 'threadsList', payload: { workspaceSlug: 'alpha', threads: [
      { slug: 'default', name: 'Default' }, { slug: 'shared', name: '<Shared>' },
    ] } });
    assert.deepStrictEqual(elements['thread-select'].children.map((option) => option.textContent), ['Default', '<Shared>']);
    elements.input.value = 'alpha default draft';
    elements['thread-select'].value = 'shared';
    elements['thread-select'].dispatch('change');
    assert.strictEqual(elements['thread-select'].value, 'default');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(outbound.at(-1))), {
      type: 'selectThread', payload: { workspaceSlug: 'alpha', threadSlug: 'shared', requestId: 1 },
    });
    assert.strictEqual(elements['btn-send'].disabled, true);
    elements['btn-send'].dispatch('click');
    assert.strictEqual(outbound.at(-1)?.type, 'selectThread');
    receive({ type: 'activeThread', payload: { workspaceSlug: 'alpha', threadSlug: 'shared' } });
    assert.strictEqual(elements['thread-select'].value, 'shared');
    assert.strictEqual(elements['btn-send'].disabled, true);
    receive({ type: 'selectionCompleted', payload: { requestId: 1 } });
    assert.strictEqual(elements['btn-send'].disabled, false);
    assert.strictEqual(elements.input.value, '');
    elements.input.value = 'alpha shared draft';
    receive({ type: 'activeWorkspace', payload: { slug: 'beta', threadSlug: 'shared' } });
    assert.strictEqual(elements.input.value, '');
    elements.input.value = 'beta shared draft';
    receive({ type: 'threadsList', payload: { workspaceSlug: 'alpha', threads: [{ slug: 'stale', name: 'Stale' }] } });
    assert.ok(!elements['thread-select'].children.some((option) => option.value === 'stale'));
    receive({ type: 'activeWorkspace', payload: { slug: 'alpha', threadSlug: 'shared' } });
    assert.strictEqual(elements.input.value, 'alpha shared draft');
    receive({ type: 'activeThread', payload: { workspaceSlug: 'alpha', threadSlug: 'default' } });
    assert.strictEqual(elements.input.value, 'alpha default draft');
    receive({ type: 'activeWorkspace', payload: { slug: 'beta', threadSlug: 'shared' } });
    assert.strictEqual(elements.input.value, 'beta shared draft');
    elements.messages.innerHTML = 'current conversation';
    receive({ type: 'historyLoaded', payload: { workspaceSlug: 'alpha', threadSlug: 'shared', session: null } });
    assert.strictEqual(elements.messages.innerHTML, 'current conversation');
    elements.input.value = 'Message for beta';
    elements['btn-send'].dispatch('click');
    assert.strictEqual(elements['workspace-select'].disabled, true);
    assert.strictEqual(elements['thread-select'].disabled, true);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(outbound.at(-1)?.payload)), {
      message: 'Message for beta', command: 'ask', workspaceSlug: 'beta', threadSlug: 'shared',
      expectedThreadSlug: 'shared', agentMode: false,
    });
    receive({ type: 'activeThread', payload: { workspaceSlug: 'beta', threadSlug: 'default' } });
    receive({ type: 'chatError', payload: {
      message: 'Conversation changed',
      restoreDraft: { workspaceSlug: 'beta', threadSlug: 'shared', text: 'Message for beta' },
    } });
    assert.strictEqual(elements['thread-select'].disabled, false);
    receive({ type: 'activeThread', payload: { workspaceSlug: 'beta', threadSlug: 'shared' } });
    assert.strictEqual(elements.input.value, 'Message for beta');
  });

  test('thread selection loads scoped history and routes agent requests using host state', async () => {
    const workspace = 'selector-host';
    const store = createHistoryStore();
    await store.addMessage(workspace, { id: 'one', role: 'user', content: 'first', timestamp: 1 }, 'one');
    await store.addMessage(workspace, { id: 'two', role: 'user', content: 'second', timestamp: 2 }, 'two');
    const client = {
      listThreads: async () => [{ slug: 'one', name: 'One', createdAt: '' }, { slug: 'two', name: 'Two', createdAt: '' }],
    } as unknown as AnythingLLMClient;
    const panel = createPanelHarness(client, store);
    const calls: string[] = [];
    Object.defineProperty(panel, 'runAgent', { value: async (_goal: string, slug: string, thread: string) => {
      calls.push(`${slug}/${thread}`);
    } });
    const dispatcher = panel as unknown as {
      handleMessage(message: unknown): Promise<void>;
      handleSendMessage(payload: unknown): Promise<void>;
    };
    try {
      await dispatcher.handleMessage({ type: 'selectThread', payload: { workspaceSlug: workspace, threadSlug: 'two' } });
      assert.strictEqual(StateManager.instance.activeWorkspaceSlug, workspace);
      assert.strictEqual(StateManager.instance.getActiveThreadSlug(workspace), 'two');
      const history = panel.testOutbound.find((message) => message.type === 'historyLoaded');
      assert.deepStrictEqual((history?.payload as { session: { messages: Array<{ id: string }> } }).session.messages.map((m) => m.id), ['two']);
      await dispatcher.handleSendMessage({ message: 'agent goal', command: 'ask', workspaceSlug: workspace, threadSlug: 'one', agentMode: true });
      assert.deepStrictEqual(calls, [`${workspace}/two`]);
      await dispatcher.handleSendMessage({
        message: 'stale goal', command: 'ask', workspaceSlug: workspace, threadSlug: 'one', expectedThreadSlug: 'one', agentMode: true,
      });
      assert.deepStrictEqual(calls, [`${workspace}/two`]);
      assert.ok(panel.testOutbound.some((message) => message.type === 'chatError' &&
        JSON.stringify(message.payload).includes('stale goal')));
      assert.deepStrictEqual((await store.getSession(workspace, 'one'))?.messages.map((m) => m.id), ['one']);
    } finally {
      StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
      StateManager.instance.setActiveThread(workspace, 'default');
    }
  });

  test('discards late thread lists when the active workspace changes', async () => {
    type Threads = Array<{ slug: string; name: string; createdAt: string }>;
    const pending = new Map<string, (threads: Threads) => void>();
    const client = {
      listThreads: (slug: string) => new Promise<Threads>((resolve) => pending.set(slug, resolve)),
    } as unknown as AnythingLLMClient;
    const panel = createPanelHarness(client);
    try {
      StateManager.instance.setActiveWorkspace('list-a');
      const first = panel.refreshThreads('list-a');
      StateManager.instance.setActiveWorkspace('list-b');
      const second = panel.refreshThreads('list-b');
      pending.get('list-b')!([{ slug: 'b', name: 'B', createdAt: '' }]);
      await second;
      pending.get('list-a')!([{ slug: 'a', name: 'A', createdAt: '' }]);
      await first;
      const lists = panel.testOutbound.filter((message) => message.type === 'threadsList');
      assert.strictEqual(lists.length, 1);
      assert.strictEqual((lists[0].payload as { workspaceSlug: string }).workspaceSlug, 'list-b');
      assert.ok(JSON.stringify(lists[0].payload).includes('"b"'));
    } finally {
      StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
    }
  });

  test('blocks sidebar and workspace switches until an active agent run finishes', async () => {
    const warningDescriptor = Object.getOwnPropertyDescriptor(vscode.window, 'showWarningMessage');
    Object.defineProperty(vscode.window, 'showWarningMessage', { configurable: true, value: async () => undefined });
    const client = {
      listThreads: async () => [{ slug: 'one', name: 'One', createdAt: '' }, { slug: 'two', name: 'Two', createdAt: '' }],
    } as unknown as AnythingLLMClient;
    const panel = createPanelHarness(client);
    let finish!: () => void;
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    Object.defineProperty(panel, 'runAgent', { value: () => {
      signalStarted();
      return new Promise<void>((resolve) => { finish = resolve; });
    } });
    const dispatcher = panel as unknown as { handleSendMessage(payload: unknown): Promise<void> };
    try {
      await panel.activateThread('busy-workspace', 'one');
      const run = dispatcher.handleSendMessage({
        message: 'Continue working', command: 'ask', workspaceSlug: 'busy-workspace', agentMode: true,
      });
      await started;
      assert.strictEqual(await panel.activateThread('busy-workspace', 'two'), false);
      assert.strictEqual(await panel.activateThread('other-workspace', 'default'), false);
      assert.strictEqual(StateManager.instance.activeWorkspaceSlug, 'busy-workspace');
      assert.strictEqual(StateManager.instance.getActiveThreadSlug('busy-workspace'), 'one');
      finish();
      await run;
      assert.strictEqual(await panel.activateThread('busy-workspace', 'two'), true);
    } finally {
      if (warningDescriptor) Object.defineProperty(vscode.window, 'showWarningMessage', warningDescriptor);
      else Reflect.deleteProperty(vscode.window, 'showWarningMessage');
      StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
    }
  });

  test('a late New Thread response does not override a newer thread selection', async () => {
    let complete!: (thread: { slug: string; name: string; createdAt: string }) => void;
    const client = {
      listThreads: async () => [{ slug: 'other', name: 'Other', createdAt: '' }],
      createThread: () => new Promise<{ slug: string; name: string; createdAt: string }>((resolve) => { complete = resolve; }),
    } as unknown as AnythingLLMClient;
    const panel = createPanelHarness(client);
    try {
      await panel.activateThread('creation-race', 'default');
      const creating = panel.createAndActivateThread('creation-race', 'New');
      await panel.activateThread('creation-race', 'other');
      complete({ slug: 'created', name: 'New', createdAt: '' });
      await creating;
      assert.strictEqual(StateManager.instance.getActiveThreadSlug('creation-race'), 'other');
      const latest = panel.testOutbound.filter((message) => message.type === 'threadsList').at(-1);
      assert.ok(JSON.stringify(latest?.payload).includes('"created"'));
    } finally {
      StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
      StateManager.instance.setActiveThread('creation-race', 'default');
    }
  });

  test('optionally imports server thread history once, preserving cleared local sessions and handling errors', async () => {
    const originalFetch = globalThis.fetch;
    const sectionDescriptor = Object.getOwnPropertyDescriptor(Config, 'section')!;
    const section = Config.section;
    Object.defineProperty(Config, 'section', { configurable: true, get: () => ({
      get: (key: string, fallback: unknown) => key === 'hydrateThreadHistory' ? true : section.get(key, fallback),
      update: section.update.bind(section),
    }) });
    const requests: string[] = [];
    globalThis.fetch = async (input) => {
      const url = new URL(String(input)).pathname;
      requests.push(url);
      if (url.endsWith('/workspace/hydrate-test')) {
        return new Response(JSON.stringify({ workspace: { threads: [
          { slug: 'saved', name: 'Saved' }, { slug: 'empty', name: 'Empty' }, { slug: 'denied', name: 'Denied' },
        ] } }), { status: 200 });
      }
      if (url.endsWith('/thread/saved/chats')) {
        return new Response(JSON.stringify({ history: [
          { role: 'user', content: 'Server question', sentAt: 123 },
          { role: 'assistant', content: 'Server answer', sentAt: 124 },
        ] }), { status: 200 });
      }
      if (url.endsWith('/thread/empty/chats')) return new Response(JSON.stringify({ history: [] }), { status: 200 });
      if (url.endsWith('/thread/denied/chats')) return new Response('Forbidden', { status: 403 });
      throw new Error(`Unexpected request: ${url}`);
    };
    const store = createHistoryStore();
    const panel = createPanelHarness(new AnythingLLMClient(async () => 'test-key'), store);
    try {
      await panel.activateThread('hydrate-test', 'saved');
      assert.deepStrictEqual((await store.getSession('hydrate-test', 'saved'))?.messages.map((m) => [m.role, m.content, m.timestamp]), [
        ['user', 'Server question', 123000], ['assistant', 'Server answer', 124000],
      ]);
      await store.clearSession('hydrate-test', 'saved');
      await panel.activateThread('hydrate-test', 'empty');
      assert.strictEqual(await store.getSession('hydrate-test', 'empty'), undefined);
      await panel.activateThread('hydrate-test', 'saved');
      assert.deepStrictEqual((await store.getSession('hydrate-test', 'saved'))?.messages, []);
      assert.strictEqual(requests.filter((url) => url.endsWith('/thread/saved/chats')).length, 1);
      await panel.activateThread('hydrate-test', 'denied');
      assert.strictEqual(await store.getSession('hydrate-test', 'denied'), undefined);
      assert.ok(panel.testOutbound.some((message) => message.type === 'threadHistoryError'));
      assert.ok(!requests.some((url) => url.endsWith('/threads')));
    } finally {
      globalThis.fetch = originalFetch;
      Object.defineProperty(Config, 'section', sectionDescriptor);
      StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
    }
  });

  test('a clear racing with server hydration is not overwritten', async () => {
    const sectionDescriptor = Object.getOwnPropertyDescriptor(Config, 'section')!;
    const section = Config.section;
    Object.defineProperty(Config, 'section', { configurable: true, get: () => ({
      get: (key: string, fallback: unknown) => key === 'hydrateThreadHistory' ? true : section.get(key, fallback),
      update: section.update.bind(section),
    }) });
    let resolveHistory!: (history: Array<{ role: 'user'; content: string }>) => void;
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const client = {
      listThreads: async () => [{ slug: 'race', name: 'Race', createdAt: '' }],
      getThreadChats: () => {
        signalStarted();
        return new Promise<Array<{ role: 'user'; content: string }>>((resolve) => { resolveHistory = resolve; });
      },
    } as unknown as AnythingLLMClient;
    const store = createHistoryStore();
    const panel = createPanelHarness(client, store);
    try {
      const activation = panel.activateThread('hydrate-race', 'race');
      await started;
      await store.clearSession('hydrate-race', 'race');
      resolveHistory([{ role: 'user', content: 'Must not reappear' }]);
      await activation;
      assert.deepStrictEqual((await store.getSession('hydrate-race', 'race'))?.messages, []);
    } finally {
      Object.defineProperty(Config, 'section', sectionDescriptor);
      StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
    }
  });

  test('lists threads from array or object workspace details and falls back only when empty or missing', async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ path: string; method: string }> = [];
    const replies = [
      { workspace: [{ threads: [
        { slug: ' Named ', name: 'Display Name', createdAt: 'created', lastUpdatedAt: 'updated', workspaceId: 7 },
        { slug: ' Empty ', name: '', createdAt: 'empty-created' },
        { slug: ' Null ', name: null },
        { slug: ' Whitespace ', name: '   ' },
      ] }] },
      { workspace: { threads: [{ slug: ' Object ', name: 'Object Thread', createdAt: 'object-created' }] } },
      { workspace: { slug: 'space test' } },
      { history: [
        { threadSlug: ' Legacy ', prompt: 'Old conversation', createdAt: 'legacy-created' },
        { threadSlug: 'Legacy', prompt: 'Duplicate', createdAt: 'later' },
      ] },
      { workspace: [{ threads: [] }] },
      { history: [] },
    ];
    globalThis.fetch = async (input, init) => {
      requests.push({ path: new URL(String(input)).pathname, method: init?.method ?? 'GET' });
      const reply = replies.shift();
      if (!reply) throw new Error('Unexpected request');
      return new Response(JSON.stringify(reply), { status: 200 });
    };
    try {
      const client = new AnythingLLMClient(async () => 'test-key');
      const workspaceSlug = 'space test';
      assert.deepStrictEqual(await client.listThreads(workspaceSlug), [
        { slug: 'Named', name: 'Display Name', createdAt: 'created', lastUpdatedAt: 'updated', workspaceId: 7 },
        { slug: 'Empty', name: 'Empty', createdAt: 'empty-created', lastUpdatedAt: undefined, workspaceId: undefined },
        { slug: 'Null', name: 'Null', createdAt: '', lastUpdatedAt: undefined, workspaceId: undefined },
        { slug: 'Whitespace', name: 'Whitespace', createdAt: '', lastUpdatedAt: undefined, workspaceId: undefined },
      ]);
      assert.deepStrictEqual(await client.listThreads(workspaceSlug), [
        { slug: 'Object', name: 'Object Thread', createdAt: 'object-created', lastUpdatedAt: undefined, workspaceId: undefined },
      ]);
      assert.deepStrictEqual(await client.listThreads(workspaceSlug), [
        { slug: 'Legacy', name: 'Old conversation', createdAt: 'legacy-created' },
      ]);
      assert.deepStrictEqual(await client.listThreads(workspaceSlug), []);
      assert.deepStrictEqual(requests, [
        { path: '/api/v1/workspace/space%20test', method: 'GET' },
        { path: '/api/v1/workspace/space%20test', method: 'GET' },
        { path: '/api/v1/workspace/space%20test', method: 'GET' },
        { path: '/api/v1/workspace/space%20test/chats', method: 'GET' },
        { path: '/api/v1/workspace/space%20test', method: 'GET' },
        { path: '/api/v1/workspace/space%20test/chats', method: 'GET' },
      ]);
      assert.strictEqual(replies.length, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('does not fall back when workspace thread lookup fails or has an invalid shape', async () => {
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    let response = new Response(JSON.stringify({ error: 'Access denied' }), { status: 403 });
    globalThis.fetch = async (input) => {
      requests.push(new URL(String(input)).pathname);
      return response;
    };
    try {
      const client = new AnythingLLMClient(async () => 'test-key');
      await assert.rejects(client.listThreads('denied'), (err: unknown) =>
        err instanceof AnythingLLMError && err.status === 403
      );
      response = new Response(JSON.stringify({ workspace: { threads: 'invalid' } }), { status: 200 });
      await assert.rejects(client.listThreads('denied'), /invalid thread list/i);
      assert.deepStrictEqual(requests, ['/api/v1/workspace/denied', '/api/v1/workspace/denied']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('creates and activates a thread that is sent with chat requests', async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const historyStore = createHistoryStore();
    const workspaceSlug = 'thread-sync-test';
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.endsWith('/thread/new')) {
        return new Response(JSON.stringify({
          slug: ' Created-Thread ',
          name: 'Created Thread',
          createdAt: '',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/workspace/thread-sync-test')) {
        return new Response(JSON.stringify({
          workspace: [{ threads: [{ slug: 'Created-Thread', name: 'Created Thread', createdAt: '' }] }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/chats')) {
        return new Response(JSON.stringify({ history: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/stream-chat')) return new Response('', { status: 200 });
      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    try {
      const client = new AnythingLLMClient(async () => 'test-key');
      const panel = createPanelHarness(client, historyStore);
      await panel.createAndActivateThread(workspaceSlug, 'Created Thread');

      const createRequest = requests.find((request) => request.url.endsWith('/thread/new'));
      assert.ok(createRequest);
      assert.strictEqual(createRequest.method, 'POST');
      assert.strictEqual(
        new URL(createRequest.url).pathname,
        '/api/v1/workspace/thread-sync-test/thread/new'
      );
      assert.deepStrictEqual(JSON.parse(createRequest.body ?? '{}'), { name: 'Created Thread' });
      const listRequest = requests.find((request) => request.url.endsWith('/workspace/thread-sync-test'));
      assert.ok(listRequest);
      assert.strictEqual(listRequest.method, 'GET');
      assert.ok(!requests.some((request) => request.url.endsWith('/threads')));
      assert.ok(panel.testOutbound.some((message) =>
        message.type === 'threadsList' &&
        JSON.stringify(message.payload).includes('Created-Thread')
      ));

      assert.strictEqual(StateManager.instance.getActiveThreadSlug(workspaceSlug), 'Created-Thread');
      assert.ok(panel.testOutbound.some((message) =>
        message.type === 'activeThread' &&
        (message.payload as { threadSlug?: string }).threadSlug === 'Created-Thread'
      ));
      const threadCreatedNotice = panel.testOutbound.find((message) => message.type === 'threadCreated');
      assert.ok(threadCreatedNotice);
      assert.doesNotMatch(
        JSON.stringify(threadCreatedNotice),
        /\b(baru dibuat|dibuat|dihapus|dibersihkan|mengupload|menunggu)\b/i
      );

      await client.streamChat(
        workspaceSlug,
        { message: 'Use the created thread.', threadSlug: StateManager.instance.getActiveThreadSlug(workspaceSlug) },
        () => undefined
      );
      const streamRequest = requests.find((request) => request.url.endsWith('/stream-chat'));
      assert.ok(streamRequest);
      assert.strictEqual(
        new URL(streamRequest.url).pathname,
        '/api/v1/workspace/thread-sync-test/thread/Created-Thread/stream-chat'
      );

      const panelWithAsk = panel as unknown as {
        handleSendMessage(payload: {
          message: string;
          command: string;
          workspaceSlug: string;
          threadSlug?: string;
          agentMode: boolean;
        }): Promise<void>;
      };
      await panelWithAsk.handleSendMessage({
        message: 'Ask through /ask.',
        command: 'ask',
        workspaceSlug,
        threadSlug: 'default',
        agentMode: false,
      });
      const askRequest = requests.filter((request) => request.url.endsWith('/stream-chat')).at(-1);
      assert.ok(askRequest);
      assert.strictEqual(
        new URL(askRequest.url).pathname,
        '/api/v1/workspace/thread-sync-test/thread/Created-Thread/stream-chat'
      );
      assert.strictEqual(JSON.parse(askRequest.body ?? '{}').threadSlug, undefined);

      await historyStore.addMessage(workspaceSlug, {
        id: 'default-history',
        role: 'user',
        content: 'Default conversation',
        timestamp: Date.now(),
      }, 'default');
      await historyStore.addMessage(workspaceSlug, {
        id: 'thread-history',
        role: 'user',
        content: 'Thread conversation',
        timestamp: Date.now(),
      }, 'Created-Thread');
      assert.deepStrictEqual(
        (await historyStore.getSession(workspaceSlug, 'default'))?.messages.map((message) => message.id),
        ['default-history']
      );
      const createdThreadIds = (await historyStore.getSession(workspaceSlug, 'Created-Thread'))?.messages
        .map((message) => message.id) ?? [];
      assert.ok(createdThreadIds.includes('thread-history'));
    } finally {
      globalThis.fetch = originalFetch;
      StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
      StateManager.instance.setActiveThread(workspaceSlug, 'default');
    }
  });

  test('clearChat resets the host-selected new thread and excludes retained pins from later context', async () => {
    const originalFetch = globalThis.fetch;
    const originalInfo = Logger.info;
    const warningDescriptor = Object.getOwnPropertyDescriptor(vscode.window, 'showWarningMessage');
    const logs: string[] = [];
    Logger.info = (message) => logs.push(message);
    Object.defineProperty(vscode.window, 'showWarningMessage', {
      configurable: true,
      value: async () => 'Clear',
    });
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const workspaceSlug = 'clear-created-thread';
    const threadSlug = 'new-thread';
    const historyStore = createHistoryStore();
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.endsWith('/thread/new')) {
        return new Response(JSON.stringify({ thread: { slug: threadSlug, name: 'New Thread' } }), { status: 200 });
      }
      if (url.endsWith('/workspace/clear-created-thread')) {
        return new Response(JSON.stringify({ workspace: { threads: [{ slug: threadSlug, name: 'New Thread' }] } }), { status: 200 });
      }
      if (url.endsWith('/stream-chat')) return new Response('', { status: 200 });
      if (url.endsWith('/chat')) {
        return new Response(JSON.stringify({
          type: 'textResponse', textResponse: 'Chat history was reset!', error: null,
        }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    try {
      const panel = createPanelHarness(new AnythingLLMClient(async () => 'test-key'), historyStore);
      await panel.createAndActivateThread(workspaceSlug, 'New Thread');
      await historyStore.addMessage(workspaceSlug, {
        id: 'secret-pin', role: 'user', content: 'Secret: avocado', pinned: true, timestamp: Date.now(),
      }, threadSlug);
      await historyStore.addMessage(workspaceSlug, {
        id: 'secret-unpinned', role: 'assistant', content: 'avocado', timestamp: Date.now(),
      }, threadSlug);
      await historyStore.addMessage(workspaceSlug, {
        id: 'other-thread', role: 'user', content: 'Keep other thread', timestamp: Date.now(),
      }, 'default');

      const dispatcher = panel as unknown as {
        handleMessage(message: { type: string; payload?: { threadSlug?: string } }): Promise<void>;
        handleSendMessage(payload: {
          message: string; command: string; workspaceSlug: string; threadSlug?: string; agentMode: boolean;
        }): Promise<void>;
      };
      await dispatcher.handleMessage({ type: 'clearChat', payload: { threadSlug: 'default' } });
      await dispatcher.handleMessage({ type: 'clearChat' });
      const resets = requests.filter((request) => request.url.endsWith('/chat'));
      assert.strictEqual(resets.length, 2);
      for (const reset of resets) {
        assert.strictEqual(reset.method, 'POST');
        assert.strictEqual(new URL(reset.url).pathname, '/api/v1/workspace/clear-created-thread/thread/new-thread/chat');
        assert.deepStrictEqual(JSON.parse(reset.body ?? '{}'), { message: '', mode: 'chat', reset: true });
        assert.ok(logs.some((message) => message.includes(reset.url) &&
          message.includes('threadSlug="new-thread"') && message.includes('"textResponse":"Chat history was reset!"') &&
          message.includes('"type":"textResponse"') && message.includes('"error":null')));
      }
      assert.deepStrictEqual((await historyStore.getSession(workspaceSlug, threadSlug))?.messages.map((m) => m.id), ['secret-pin']);
      assert.deepStrictEqual(await historyStore.getMultiTurnContext(workspaceSlug, 10, threadSlug), []);
      assert.deepStrictEqual((await historyStore.getMultiTurnContext(workspaceSlug, 10, 'default')).map((m) => m.id), ['other-thread']);
      assert.strictEqual(StateManager.instance.getActiveThreadSlug(workspaceSlug), threadSlug);

      await dispatcher.handleSendMessage({
        message: 'Question after clear', command: 'ask', workspaceSlug, threadSlug: 'default', agentMode: false,
      });
      const ask = requests.find((request) => request.url.endsWith('/stream-chat'));
      assert.ok(ask);
      assert.strictEqual(new URL(ask.url).pathname, '/api/v1/workspace/clear-created-thread/thread/new-thread/stream-chat');
      const body = JSON.parse(ask.body ?? '{}') as { history?: unknown; message: string };
      assert.strictEqual(body.history, undefined);
      assert.ok(body.message.startsWith('Question after clear'));
    } finally {
      globalThis.fetch = originalFetch;
      Logger.info = originalInfo;
      if (warningDescriptor) {
        Object.defineProperty(vscode.window, 'showWarningMessage', warningDescriptor);
      } else {
        Reflect.deleteProperty(vscode.window, 'showWarningMessage');
      }
      StateManager.instance.setActiveThread(workspaceSlug, 'default');
      StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
      if (initialWorkspaceSlug) StateManager.instance.setActiveThread(initialWorkspaceSlug, initialThreadSlug);
    }
  });

  test('resets the active thread context and preserves local history on API errors', async () => {
    const originalFetch = globalThis.fetch;
    const originalLoggerError = Logger.error;
    const originalLoggerInfo = Logger.info;
    const logs: string[] = [];
    const infoLogs: string[] = [];
    Logger.error = (message) => logs.push(message);
    Logger.info = (message) => infoLogs.push(message);
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const workspaceSlug = 'thread-clear-test';
    const threadSlug = 'existing-thread';
    const historyStore = createHistoryStore();
    await historyStore.addMessage(workspaceSlug, {
      id: 'keep-on-error',
      role: 'user',
      content: 'Keep this if the server rejects clear.',
      timestamp: Date.now(),
    }, threadSlug);
    StateManager.instance.setActiveWorkspace(workspaceSlug);
    StateManager.instance.setActiveThread(workspaceSlug, threadSlug);
    let status = 400;
    let payload: object = { error: 'Thread reset rejected.' };
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
      return new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    try {
      const client = new AnythingLLMClient(async () => 'test-key');
      const panel = createPanelHarness(client, historyStore);
      assert.strictEqual(await panel.clearActiveThread(), false);
      assert.strictEqual(requests[0].method, 'POST');
      assert.strictEqual(
        new URL(requests[0].url).pathname,
        '/api/v1/workspace/thread-clear-test/thread/existing-thread/chat'
      );
      assert.deepStrictEqual(JSON.parse(requests[0].body ?? '{}'), { message: '', mode: 'chat', reset: true });
      assert.ok(logs.some((message) => message.includes('HTTP 400') && message.includes(requests[0].url)));
      assert.ok(infoLogs.some((message) => message.includes('HTTP 400') &&
        message.includes(requests[0].url) && message.includes('threadSlug="existing-thread"')));
      assert.ok(panel.testOutbound.some((message) =>
        message.type === 'chatError' &&
        (message.payload as { message?: string }).message?.includes('HTTP 400')
      ));
      assert.deepStrictEqual(
        (await historyStore.getSession(workspaceSlug, threadSlug))?.messages.map((message) => message.id),
        ['keep-on-error']
      );
      assert.ok(panel.testOutbound.some((message) => message.type === 'chatError'));
      assert.ok(!panel.testOutbound.some((message) => message.type === 'chatCleared'));

      status = 200;
      assert.strictEqual(await panel.clearActiveThread(), false);
      assert.ok(logs.some((message) => message.includes('HTTP 200') && message.includes(requests[1].url)));
      assert.ok(panel.testOutbound.some((message) =>
        message.type === 'chatError' &&
        (message.payload as { message?: string }).message?.includes('Thread reset rejected.')
      ));
      assert.deepStrictEqual(
        (await historyStore.getSession(workspaceSlug, threadSlug))?.messages.map((message) => message.id),
        ['keep-on-error']
      );
      assert.ok(!panel.testOutbound.some((message) => message.type === 'chatCleared'));

      payload = { type: 'abort', error: null, textResponse: null };
      assert.strictEqual(await panel.clearActiveThread(), false);
      assert.ok(panel.testOutbound.some((message) =>
        message.type === 'chatError' &&
        (message.payload as { message?: string }).message?.includes('aborted')
      ));
      assert.ok(infoLogs.some((message) => message.includes('"type":"abort"') &&
        message.includes(requests[2].url) && message.includes('threadSlug="existing-thread"')));
      assert.deepStrictEqual(
        (await historyStore.getSession(workspaceSlug, threadSlug))?.messages.map((message) => message.id),
        ['keep-on-error']
      );
      assert.ok(!panel.testOutbound.some((message) => message.type === 'chatCleared'));

      payload = { error: null, textResponse: 'Chat history was reset!' };
      await historyStore.addMessage(workspaceSlug, {
        id: 'default-history-remains',
        role: 'user',
        content: 'Default thread history.',
        timestamp: Date.now(),
      }, 'default');
      assert.strictEqual(await panel.clearActiveThread(), true);
      assert.deepStrictEqual(
        (await historyStore.getSession(workspaceSlug, threadSlug))?.messages,
        []
      );
      assert.deepStrictEqual(
        (await historyStore.getSession(workspaceSlug, 'default'))?.messages.map((message) => message.id),
        ['default-history-remains']
      );
      const notice = panel.testOutbound.find((message) => message.type === 'chatCleared');
      assert.ok(notice);
      const noticePayload = notice.payload as { workspaceSlug: string; threadSlug: string; message: string };
      assert.strictEqual(noticePayload.workspaceSlug, workspaceSlug);
      assert.strictEqual(noticePayload.threadSlug, threadSlug);
      assert.match(noticePayload.message, /local chat was cleared.*server-side LLM context was reset/i);
      assert.match(noticePayload.message, /prior messages remain visible in the AnythingLLM web UI/i);

      StateManager.instance.setActiveThread(workspaceSlug, 'default');
      assert.strictEqual(await panel.clearActiveThread(), true);
      assert.strictEqual(StateManager.instance.getActiveThreadSlug(workspaceSlug), 'default');
      assert.strictEqual(requests[4].method, 'POST');
      assert.strictEqual(new URL(requests[4].url).pathname, '/api/v1/workspace/thread-clear-test/chat');
      assert.deepStrictEqual(JSON.parse(requests[4].body ?? '{}'), { message: '', mode: 'chat', reset: true });
      assert.deepStrictEqual((await historyStore.getSession(workspaceSlug, 'default'))?.messages, []);

      await client.clearThreadChats(workspaceSlug);
      assert.strictEqual(requests[5].method, 'POST');
      assert.strictEqual(new URL(requests[5].url).pathname, '/api/v1/workspace/thread-clear-test/chat');
      assert.deepStrictEqual(JSON.parse(requests[5].body ?? '{}'), { message: '', mode: 'chat', reset: true });
    } finally {
      globalThis.fetch = originalFetch;
      Logger.error = originalLoggerError;
      Logger.info = originalLoggerInfo;
      StateManager.instance.setActiveThread(workspaceSlug, 'default');
      StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
      if (initialWorkspaceSlug) {
        StateManager.instance.setActiveThread(initialWorkspaceSlug, initialThreadSlug);
      }
    }
  });

  test('strips ANSI and OSC sequences from both terminal streams before detecting empty output', async () => {
    await withAutomaticallyAllowedTool(async () => {
      const command = `node -e "process.stdout.write(String.fromCharCode(27)+'[91mRed'+String.fromCharCode(27)+'[0m');process.stderr.write(String.fromCharCode(27)+']0;title'+String.fromCharCode(7)+String.fromCharCode(27)+'[33mWarning'+String.fromCharCode(27)+'[0m')"`;
      const result = await executeTool('terminal_exec', { command }, createTerminalToolContext());
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.output, 'STDOUT:\nRed\nSTDERR:\nWarning\nExit code: 0');
      assert.deepStrictEqual(result.structured, { stdoutEmpty: false, stderrEmpty: false });

      const colorOnly = `node -e "process.stdout.write(String.fromCharCode(27)+'[91m'+String.fromCharCode(27)+'[0m');process.stderr.write('warning')"`;
      const empty = await executeTool('terminal_exec', { command: colorOnly }, createTerminalToolContext());
      assert.strictEqual(empty.output, 'STDERR:\nwarning\nSTDOUT: (empty)\nExit code: 0');
      assert.deepStrictEqual(empty.structured, { stdoutEmpty: true, stderrEmpty: false });
    });
  });

  test('repeat-command guidance points to STDERR when STDOUT was empty', async () => {
    await withAutomaticallyAllowedTool(async () => {
      const prompts: string[] = [];
      const command = `node -e "process.stderr.write('warning from stderr')"`;
      const action = `THOUGHT: Run the command.\nACTION: terminal_exec(${JSON.stringify({ command })})`;
      const events: Array<{ type: string; payload?: unknown }> = [];
      const client = createStreamingClient([
        action, action, 'FINAL_ANSWER: The command ran once.', 'The command ran once.',
      ], prompts);
      await new Agent(client).run('workspace', 'Run the command once', (event) => events.push(event), undefined, {
        strategy: 'react', maxIterations: 8,
      });
      assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
      assert.match(prompts[2], /STDOUT was empty; see STDERR in the previous result/);
      assert.doesNotMatch(prompts[2], /command produced no output/);
      assert.match(prompts[2], /warning from stderr/);
    });
  });

  test('permission notifications are emitted only while unfocused and never replace the QuickPick', async () => {
    const stateDescriptor = Object.getOwnPropertyDescriptor(vscode.window, 'state');
    const quickPickDescriptor = Object.getOwnPropertyDescriptor(vscode.window, 'showQuickPick');
    const warningDescriptor = Object.getOwnPropertyDescriptor(vscode.window, 'showWarningMessage');
    const notices: string[] = [];
    let quickPicks = 0;
    let decision = 'allow';
    Object.defineProperty(vscode.window, 'showWarningMessage', {
      configurable: true, value: async (message: string) => { notices.push(message); },
    });
    Object.defineProperty(vscode.window, 'showQuickPick', {
      configurable: true, value: async () => { quickPicks++; return { decision }; },
    });
    try {
      for (const focused of [true, false]) {
        Object.defineProperty(vscode.window, 'state', { configurable: true, value: { focused } });
        const result = await requestPermission({ tool: 'notification-test', summary: 'Test permission', risk: 'high' });
        assert.strictEqual(result.decision, 'allow');
        assert.strictEqual(notices.length, focused ? 0 : 1);
      }
      assert.strictEqual(quickPicks, 2);
      assert.match(notices[0], /waiting for permission/);
      decision = 'always_allow';
      await requestPermission({ tool: 'notification-cached-test', summary: 'Test permission', risk: 'high' });
      await requestPermission({ tool: 'notification-cached-test', summary: 'Test permission', risk: 'high' });
      assert.strictEqual(notices.length, 2);
      assert.strictEqual(quickPicks, 3);
    } finally {
      for (const [key, descriptor] of [
        ['state', stateDescriptor], ['showQuickPick', quickPickDescriptor], ['showWarningMessage', warningDescriptor],
      ] as const) {
        if (descriptor) Object.defineProperty(vscode.window, key, descriptor);
        else Reflect.deleteProperty(vscode.window, key);
      }
    }
  });

  test('agent completion, stopped, and error notifications occur only while unfocused', async () => {
    const descriptors = new Map(
      ['state', 'showInformationMessage', 'showWarningMessage', 'showErrorMessage']
        .map((key) => [key, Object.getOwnPropertyDescriptor(vscode.window, key)] as const)
    );
    const notices: string[] = [];
    for (const [key, level] of [
      ['showInformationMessage', 'info'], ['showWarningMessage', 'warning'], ['showErrorMessage', 'error'],
    ] as const) {
      Object.defineProperty(vscode.window, key, {
        configurable: true, value: async () => { notices.push(level); },
      });
    }
    const cases = [
      { event: { type: 'done', payload: { reason: 'completed' } }, level: 'info' },
      { event: { type: 'done', payload: { reason: 'loop_detected' } }, level: 'warning' },
      { event: { type: 'error', payload: { message: 'Stopped', reason: 'stream_aborted' } }, level: 'warning' },
      { event: { type: 'error', payload: { message: 'Timed out', reason: 'timeout' } }, level: 'error' },
      { event: { type: 'throw', payload: { message: 'Unexpected failure' } }, level: 'error' },
    ];
    try {
      for (const focused of [true, false]) {
        Object.defineProperty(vscode.window, 'state', { configurable: true, value: { focused } });
        for (const scenario of cases) {
          notices.length = 0;
          const panel = createPanelHarness(createStreamingClient([]), {
            addMessage: async () => undefined,
          } as unknown as HistoryStore);
          Object.defineProperties(panel, {
            agent: { value: { run: async (_slug: string, _goal: string, emit: (event: unknown) => void) => {
              if (scenario.event.type === 'throw') throw new Error('Unexpected failure');
              emit(scenario.event);
              if (scenario.event.type === 'error') emit({ type: 'done', payload: { reason: 'completed' } });
            } } },
            mcpClient: { value: {} },
            tokenTracker: { value: { record: () => undefined } },
            agentRunHistory: { value: { saveRun: async () => undefined } },
            getStats: { value: () => ({}) },
          });
          await (panel as unknown as { runAgent(goal: string, workspace: string, thread: string): Promise<void> })
            .runAgent('Test', 'workspace', 'default');
          assert.deepStrictEqual(notices, focused ? [] : [scenario.level]);
        }
      }
    } finally {
      for (const [key, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(vscode.window, key, descriptor);
        else Reflect.deleteProperty(vscode.window, key);
      }
    }
  });

  test('makes silent terminal command success and failure output explicit', async () => {
    await withAutomaticallyAllowedTool(async () => {
      const successCommand = process.platform === 'win32' ? 'exit /b 0' : 'exit 0';
      const failedCommand = process.platform === 'win32' ? 'exit /b 7' : 'exit 7';
      const success = await executeTool(
        'terminal_exec',
        { command: successCommand },
        createTerminalToolContext()
      );
      const failure = await executeTool(
        'terminal_exec',
        { command: failedCommand },
        createTerminalToolContext()
      );

      assert.deepStrictEqual(success, {
        ok: true,
        output: 'STDOUT: (empty)\nExit code: 0',
        structured: { stdoutEmpty: true, stderrEmpty: true },
      });
      assert.deepStrictEqual(failure, {
        ok: false,
        output: 'STDOUT: (empty)\nSTDERR: (empty)\nExit code: 7',
        structured: { stdoutEmpty: true, stderrEmpty: true },
      });
    });
  });

  test('normalizes PowerShell executable, wrapper, and -File path variants', () => {
    const command = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\\SysAudit\\Public\\Get-DiskReport.ps1';
    const variant = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\pwsh.exe -NoP -EP=RemoteSigned -File ./SysAudit/Public/Get-DiskReport.ps1';

    assert.notStrictEqual(normalizeTerminalCommandKey(command), normalizeTerminalCommandKey(variant));
    assert.strictEqual(normalizeTerminalVariantKey(command), normalizeTerminalVariantKey(variant));
    assert.strictEqual(
      normalizeTerminalVariantKey('powershell -EP Bypass -File .\\SysAudit\\Public\\Get-DiskReport.ps1'),
      normalizeTerminalVariantKey('powershell.exe -ExecutionPolicy=RemoteSigned -File SysAudit/Public/Get-DiskReport.ps1')
    );
  });

  test('detects silent terminal output from markers or missing stdout content', () => {
    assert.strictEqual(hasEmptyTerminalStdout('STDOUT: (empty)\nExit code: 0', undefined), true);
    assert.strictEqual(hasEmptyTerminalStdout('Exit code: 0', undefined), true);
    assert.strictEqual(hasEmptyTerminalStdout('STDOUT:\nDisk report\nExit code: 0', undefined), false);
  });

  test('skips equivalent successful terminal_exec variants with silent-output guidance', async function () {
    if (process.platform !== 'win32') this.skip();
    await withAutomaticallyAllowedTool(async () => {
      const prompts: string[] = [];
      const events: Array<{ type: string; payload?: unknown }> = [];
      const command = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "exit 0"';
      const variant = 'powershell -NoP -EP=RemoteSigned -Command "exit 0"';
      const client = createStreamingClient([
        `THOUGHT: Run the command.\nACTION: terminal_exec(${JSON.stringify({ command })})`,
        `THOUGHT: Try a different wrapper.\nACTION: terminal_exec(${JSON.stringify({ command: variant })})`,
        'FINAL_ANSWER: The command ran once.',
        'The command ran once.',
      ], prompts);

      await new Agent(client).run('workspace', 'Run the command once', (event) => events.push(event), undefined, {
        strategy: 'react',
        maxIterations: 8,
      });

      assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
      assert.match(prompts[2], /equivalent command variant already succeeded in iteration 1/);
      assert.match(prompts[2], /unchanged workspace state/);
      assert.match(prompts[2], /command produced no output/);
      assert.match(prompts[2], /edit workspace files with file_write/);
      assert.match(prompts[2], /Do not retry with wrapper or path spelling variants/);
    });
  });

  test('clears successful terminal_exec variant cache after file_write succeeds', async function () {
    if (process.platform !== 'win32') this.skip();
    await withAutomaticallyAllowedTool(async () => {
      const prompts: string[] = [];
      const events: Array<{ type: string; payload?: unknown }> = [];
      const command = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "exit 0"';
      const variant = 'powershell -NoP -EP=Bypass -Command "exit 0"';
      const client = createStreamingClient([
        `THOUGHT: Run the command.\nACTION: terminal_exec(${JSON.stringify({ command })})`,
        'THOUGHT: Update a workspace file.\nACTION: file_write({"path":"SysAudit/repeat-cache-reset.txt","content":"updated"})',
        `THOUGHT: Run an equivalent wrapper after the edit.\nACTION: terminal_exec(${JSON.stringify({ command: variant })})`,
        'FINAL_ANSWER: The command was rerun after the file update.',
        'The command was rerun after the file update.',
      ], prompts);

      await new Agent(client).run('workspace', 'Run, update, and rerun', (event) => events.push(event), undefined, {
        strategy: 'react',
        maxIterations: 8,
      });

      const toolCalls = events
        .filter((event) => event.type === 'tool_call')
        .map((event) => (event.payload as { tool: string }).tool);
      assert.deepStrictEqual(toolCalls, ['terminal_exec', 'file_write', 'terminal_exec']);
      assert.doesNotMatch(prompts[3], /equivalent command variant already succeeded/);
    });
  });

  test('stops after three consecutive blocked successful terminal_exec variants', async function () {
    if (process.platform !== 'win32') this.skip();
    await withAutomaticallyAllowedTool(async () => {
      const prompts: string[] = [];
      const events: Array<{ type: string; payload?: unknown }> = [];
      const commands = [
        'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "exit 0"',
        'powershell -NoP -EP Bypass -Command "exit 0"',
        'pwsh.exe -ExecutionPolicy=RemoteSigned -Command "exit 0"',
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -EP Bypass -Command "exit 0"',
      ];
      const calls = commands.map((command) =>
        `THOUGHT: Run a wrapper variant.\nACTION: terminal_exec(${JSON.stringify({ command })})`
      );
      const client = createStreamingClient([
        ...calls,
        'Stopped after repeated terminal calls.',
      ], prompts);

      await new Agent(client).run('workspace', 'Run and stop repeating the command', (event) => events.push(event), undefined, {
        strategy: 'react',
        maxIterations: 20,
      });

      assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 4);
      assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
      assert.strictEqual(prompts.length, 5);
      assert.match(prompts[4], /Loop detected: stopped after three consecutive repeated calls/);
      assert.match(prompts[4], /partial-progress result/i);
      assert.strictEqual(
        (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
        'loop_detected'
      );
    });
  });

  test('stops after three consecutive blocked read-only repeats', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const repeatedCall = 'THOUGHT: Inspect the target.\nACTION: list_directory({"path":"SysAudit"})';
    const client = createStreamingClient([
      repeatedCall,
      repeatedCall,
      repeatedCall,
      repeatedCall,
      'Stopped after repeated directory reads.',
    ], prompts);

    await new Agent(client).run('workspace', 'Inspect SysAudit', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 20,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 4);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.strictEqual(prompts.length, 5);
    assert.match(prompts[4], /Loop detected: stopped after three consecutive repeated calls/);
    assert.match(prompts[4], /Report ONLY actions actually observed/);
    assert.strictEqual(
      (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
      'loop_detected'
    );
  });

  test('stops after three consecutive blocked repeats of a failed read-only call', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const call = 'THOUGHT: Inspect a missing directory.\nACTION: list_directory({"path":"missing-directory"})';
    const client = createStreamingClient([call, call, call, call, 'Stopped after repeated failures.'], prompts);

    await new Agent(client).run('workspace', 'Inspect the missing directory', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 20,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 4);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.match(prompts[2], /Repeated identical list_directory call skipped after it failed/);
    assert.match(prompts[4], /partial-progress result/i);
    assert.strictEqual(
      (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
      'loop_detected'
    );
  });

  test('counts command-prefix blocks toward the three-strike loop guard', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const call = 'THOUGHT: Try the command.\nACTION: terminal_exec({"command":"invoke pwsh -Command Get-Date"})';
    const client = createStreamingClient([call, call, call, 'Stopped after blocked commands.'], prompts);

    await new Agent(client).run('workspace', 'Inspect the environment', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 20,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 3);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 0);
    assert.match(prompts[3], /Loop detected: stopped after three consecutive repeated calls/);
    assert.strictEqual(
      (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
      'loop_detected'
    );
  });

  test('counts different guard types in the same three-strike sequence', async () => {
    const events: Array<{ type: string; payload?: unknown }> = [];
    const call = 'THOUGHT: Inspect a missing directory.\nACTION: list_directory({"path":"missing-directory"})';
    const prefix = 'THOUGHT: Try the command.\nACTION: terminal_exec({"command":"invoke pwsh -Command Get-Date"})';
    const client = createStreamingClient([call, call, prefix, call, 'Stopped after blocked calls.']);

    await new Agent(client).run('workspace', 'Inspect the environment', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 20,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 4);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.strictEqual(
      (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
      'loop_detected'
    );
  });

  test('allows a failed read-only call to execute again after a mutating tool', async () => {
    await withAutomaticallyAllowedTool(async () => {
      const events: Array<{ type: string; payload?: unknown }> = [];
      const call = 'THOUGHT: Inspect a missing directory.\nACTION: list_directory({"path":"missing-directory"})';
      const client = createStreamingClient([
        call,
        'THOUGHT: Check the environment.\nACTION: terminal_exec({"command":"echo failed-read-cache-reset"})',
        call,
        'FINAL_ANSWER: Inspection attempted.',
        'Inspection attempted.',
      ]);

      await new Agent(client).run('workspace', 'Inspect the directory', (event) => events.push(event), undefined, {
        strategy: 'react',
        maxIterations: 8,
      });

      assert.deepStrictEqual(
        events.filter((event) => event.type === 'tool_call').map((event) => (event.payload as { tool: string }).tool),
        ['list_directory', 'terminal_exec', 'list_directory']
      );
    });
  });

  test('surfaces a stubborn malformed response after the bounded format retries', async () => {
    const finalResponse = 'THOUGHT: I will keep describing the file instead of using a tool.';
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const client = createStreamingClient([finalResponse, finalResponse, finalResponse], prompts);

    await new Agent(client).run('workspace', 'Create a file', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 12,
    });

    assert.strictEqual(prompts.length, 3);
    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 3);
    assert.ok(events.some((event) => event.type === 'token' && (event.payload as { text?: string }).text === finalResponse));
    assert.ok(!events.some((event) => event.type === 'step_start' && (event.payload as { stepId?: string }).stepId === 'final-synthesize'));
  });

  test('returns a short plain final answer without a format retry', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const client = createStreamingClient([
      'FINAL_ANSWER: The answer is 42.',
      'The answer is 42.',
    ], prompts);

    await new Agent(client).run('workspace', 'What is the answer?', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 5,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 1);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 0);
    assert.strictEqual(prompts.length, 2);
  });

  test('rejects file_write without content instead of creating a generic fallback', () => {
    const result = decodeReActArguments('file_write', JSON.stringify({ path: 'output.txt' }), 'output.txt');

    assert.strictEqual(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /file_write.*content/i);
    }
  });

  test('keeps recent observations and trailing diagnostics within the context cap', () => {
    const longResult = `${'verbose output\n'.repeat(1_000)}Pester test failed: expected 1, received 0\nExit code: 1`;
    const observation = truncateObservation(`Tool terminal_exec returned:\n${longResult}`, 8_000);
    const context = formatObservationContext(
      [`older observation ${'x'.repeat(8_000)}`, observation, 'Most recent observation'],
      8_500
    );

    assert.ok(context.length <= 8_500);
    assert.ok(context.includes('Most recent observation'));
    assert.ok(context.includes('Pester test failed: expected 1, received 0'));
    assert.ok(context.includes('Exit code: 1'));
  });

  test('keeps think-block actions out of the parsed ReAct action', () => {
    const text = '<think>Do not run this: ACTION: file_write({"path":"bad","content":"bad"})</think>\nACTION: git_status({})';
    const content = extractReActContent(text);

    assert.match(content.reasoning, /Do not run this/);
    assert.deepStrictEqual(parseReActAction(content.actionText), { toolName: 'git_status', argsStr: '{}' });
    assert.strictEqual(parseReActAction('<think>ACTION: terminal_exec({"command":"bad"})</think>'), null);
  });

  test('clamps configurable iteration counts to one through twenty', () => {
    assert.strictEqual(normalizeMaxIterations(20), 20);
    assert.strictEqual(normalizeMaxIterations(50), 20);
    assert.strictEqual(normalizeMaxIterations(0), 1);
    assert.strictEqual(normalizeMaxIterations(Number.NaN), 5);
  });

  test('blocks repeated identical failures but permits changed commands and writes', () => {
    const guards = new ReActFailureGuards();
    const terminalArgs = { command: 'npm test' };
    guards.recordFailure('terminal_exec', terminalArgs);
    assert.match(guards.getRepeatFailureHint('terminal_exec', terminalArgs) ?? '', /skipped after it failed/);
    assert.strictEqual(guards.getRepeatFailureHint('terminal_exec', { command: 'npm run lint' }), undefined);

    const writeArgs = { path: 'same-file.txt', content: 'same content' };
    guards.recordFailure('file_write', writeArgs);
    assert.match(guards.getRepeatFailureHint('file_write', writeArgs) ?? '', /same path and content/);
    assert.strictEqual(
      guards.getRepeatFailureHint('file_write', { path: 'same-file.txt', content: 'changed content' }),
      undefined
    );

    const readArgs = { path: 'missing' };
    guards.recordFailure('list_directory', readArgs);
    assert.match(guards.getRepeatFailureHint('list_directory', readArgs) ?? '', /skipped after it failed/);
    guards.clearReadOnlyFailures();
    assert.strictEqual(guards.getRepeatFailureHint('list_directory', readArgs), undefined);
  });

  test('allows a failed terminal command again after a successful file write', () => {
    const guards = new ReActFailureGuards();
    const terminalArgs = { command: 'Test-ModuleManifest .\\Module.psd1' };

    guards.recordFailure('terminal_exec', terminalArgs);
    assert.match(guards.getRepeatFailureHint('terminal_exec', terminalArgs) ?? '', /skipped after it failed/);

    guards.recordSuccess('file_write', { path: 'Module.psd1', content: 'fixed manifest' });
    assert.strictEqual(guards.getRepeatFailureHint('terminal_exec', terminalArgs), undefined);

    guards.recordFailure('terminal_exec', terminalArgs);
    assert.match(guards.getRepeatFailureHint('terminal_exec', terminalArgs) ?? '', /skipped after it failed/);
  });

  test('skips identical successful file writes with a no-op pivot hint', () => {
    const guards = new ReActFailureGuards();
    const writeArgs = { path: 'same-file.txt', content: 'same content' };

    guards.recordSuccess('file_write', writeArgs);

    const hint = guards.getRepeatFailureHint('file_write', writeArgs);
    assert.match(hint ?? '', /already contains this exact content/);
    assert.match(hint ?? '', /move to the next step|different edit/i);
  });

  test('guards common shell-prefix hallucinations using the probed capabilities', () => {
    const capabilities = {
      platform: 'win32' as NodeJS.Platform,
      shell: 'C:\\Windows\\System32\\cmd.exe (ComSpec)',
      comSpec: 'C:\\Windows\\System32\\cmd.exe',
    };
    assert.match(getCommandPrefixGuard('invoke pwsh -Command Get-Date', capabilities) ?? '', /not a valid shell prefix/);
    assert.match(getCommandPrefixGuard('sudo dir', capabilities) ?? '', /not available.*Windows/);
    assert.match(getCommandPrefixGuard('mkdir -p output', capabilities) ?? '', /not cmd\.exe syntax/);
    assert.strictEqual(getCommandPrefixGuard('mkdir output', capabilities), undefined);
  });

  test('bounds stored observations while retaining the newest diagnostic tail', () => {
    const observations: string[] = [];
    appendBoundedObservation(observations, `old ${'x'.repeat(80)}`, 100, 3);
    appendBoundedObservation(observations, `new ${'y'.repeat(80)}`, 100, 3);
    appendBoundedObservation(observations, 'latest\nExit code: 1', 100, 3);

    assert.ok(observations.length <= 3);
    assert.ok(observations.reduce((total, item) => total + item.length, 0) <= 100);
    assert.ok(observations.join('\n').includes('Exit code: 1'));
  });

  test('injects runtime capabilities, emits per-iteration reasoning, and reports usage', async () => {
    const prompts: string[] = [];
    let call = 0;
    const client = {
      async streamChat(
        _workspaceSlug: string,
        options: { message: string },
        onChunk: (chunk: {
          id: string;
          type: string;
          textResponse: string;
          reasoningResponse?: string;
          close: boolean;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        }) => void
      ) {
        prompts.push(options.message);
        call++;
        onChunk({
          id: 'test',
          type: 'textResponse',
          textResponse: call === 1 ? '<think>Inspect the available evidence.</think>\nFINAL_ANSWER: complete' : 'Done.',
          reasoningResponse: call === 1 ? 'Reasoning token stream.' : undefined,
          close: true,
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        });
      },
    } as unknown as AnythingLLMClient;
    const events: Array<{ type: string; payload?: unknown }> = [];
    const agent = new Agent(client);

    await agent.run('workspace', 'Check the environment', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 30,
    });

    assert.ok(prompts[0].includes('RUNTIME CAPABILITY CONTRACT'));
    assert.ok(prompts[0].includes(`Platform: ${process.platform}`));
    assert.ok(prompts[0].includes('pwsh:'));
    assert.ok(prompts[0].includes('powershell:'));
    assert.ok(events.some((event) =>
      event.type === 'thinking' &&
      (event.payload as { iteration?: number }).iteration === 1 &&
      (event.payload as { text?: string }).text?.includes('Inspect the available evidence.')
    ));
    assert.ok(events.some((event) =>
      event.type === 'thinking' &&
      (event.payload as { iteration?: number }).iteration === 1 &&
      (event.payload as { text?: string }).text?.includes('Reasoning token stream.')
    ));
    const done = events.find((event) => event.type === 'done')?.payload as { tokensIn?: number; tokensOut?: number };
    assert.deepStrictEqual([done.tokensIn, done.tokensOut], [8, 4]);
    const plan = events.find((event) => event.type === 'plan_created')?.payload as { maxIterations: number };
    assert.strictEqual(plan.maxIterations, 20);
  });

  test('reports timed out and pre-aborted runs with distinct termination reasons', async () => {
    const timeoutClient = {
      async streamChat() {
        throw new AnythingLLMError('Request timeout after 100ms', 408, '/stream-chat');
      },
    } as unknown as AnythingLLMClient;
    const timeoutEvents: Array<{ type: string; payload?: unknown }> = [];
    await new Agent(timeoutClient).run('workspace', 'Test timeout', (event) => timeoutEvents.push(event), undefined, {
      strategy: 'react',
    });
    assert.strictEqual(
      (timeoutEvents.find((event) => event.type === 'error')?.payload as { reason?: string }).reason,
      'timeout'
    );

    const abortController = new AbortController();
    abortController.abort();
    const abortEvents: Array<{ type: string; payload?: unknown }> = [];
    await new Agent(timeoutClient).run('workspace', 'Test cancellation', (event) => abortEvents.push(event), abortController.signal, {
      strategy: 'react',
    });
    assert.strictEqual(
      (abortEvents.find((event) => event.type === 'error')?.payload as { reason?: string }).reason,
      'stream_aborted'
    );
  });
});
