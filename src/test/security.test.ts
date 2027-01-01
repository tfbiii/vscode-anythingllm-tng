import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as vscode from 'vscode';
import { suite, suiteSetup, suiteTeardown, setup, teardown, test } from 'mocha';
import { buildGitDiffArgs, buildRgArgs, executeTool, MAX_READ_BYTES, readFileContent } from '../agentTools';
import type { ToolContext } from '../agentTools';
import { inlinePermissionPreview, requestPermission, resetPermissions } from '../agentPermissions';
import { isBlockedAddress, parseFetchUrl } from '../netGuard';
import type { AnythingLLMClient } from '../anythingllmClient';

type PickItem = vscode.QuickPickItem & { decision: string };

/** Replace showQuickPick with a scripted chooser and record the items offered on each prompt. */
async function withScriptedQuickPick<T>(
  choose: (items: PickItem[], call: number) => string,
  callback: (prompts: PickItem[][]) => Promise<T>
): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(vscode.window, 'showQuickPick');
  const prompts: PickItem[][] = [];
  Object.defineProperty(vscode.window, 'showQuickPick', {
    configurable: true,
    writable: true,
    value: async (items: PickItem[]) => {
      prompts.push(items);
      const wanted = choose(items, prompts.length);
      // "forge:<decision>" simulates an answer for an item that was never offered.
      if (wanted.startsWith('forge:')) return { label: 'forged', decision: wanted.slice('forge:'.length) };
      return items.find((item) => item.decision === wanted);
    },
  });
  try {
    return await callback(prompts);
  } finally {
    if (descriptor) Object.defineProperty(vscode.window, 'showQuickPick', descriptor);
    else Reflect.deleteProperty(vscode.window, 'showQuickPick');
  }
}

function context(mcpCall?: ToolContext['mcpCall']): ToolContext {
  return { workspaceSlug: 'workspace', client: {} as AnythingLLMClient, mcpCall };
}

suite('Security hardening', () => {
  setup(() => resetPermissions());
  teardown(() => resetPermissions());

  suite('central permission gate (#1, #3, #5)', () => {
    test('mcp_call is denied without running the MCP tool when the user refuses', async () => {
      let called = 0;
      await withScriptedQuickPick(() => 'deny', async (prompts) => {
        const result = await executeTool('mcp_call', { serverId: 's', toolName: 't', args: {} }, context(async () => { called++; return 'ran'; }));
        assert.strictEqual(result.ok, false);
        assert.match(result.output, /Permission denied for mcp_call/);
        assert.strictEqual(prompts.length, 1);
      });
      assert.strictEqual(called, 0);
    });

    test('mcp_call prompts and runs once allowed; always-allow covers only that server/tool', async () => {
      const calls: string[] = [];
      const mcpCall: ToolContext['mcpCall'] = async (server, tool) => { calls.push(`${server}/${tool}`); return 'ok'; };
      await withScriptedQuickPick(() => 'always_allow', async (prompts) => {
        assert.strictEqual((await executeTool('mcp_call', { serverId: 'a', toolName: 'one', args: { x: 1 } }, context(mcpCall))).ok, true);
        assert.strictEqual((await executeTool('mcp_call', { serverId: 'a', toolName: 'one', args: {} }, context(mcpCall))).ok, true);
        assert.strictEqual(prompts.length, 1, 'second identical call must use the cached approval');
        assert.strictEqual((await executeTool('mcp_call', { serverId: 'a', toolName: 'two', args: {} }, context(mcpCall))).ok, true);
        assert.strictEqual(prompts.length, 2, 'a different MCP tool must prompt again');
        assert.ok(prompts[0].some((item) => item.detail?.includes('"x": 1')), 'arguments are shown to the user');
      });
      assert.deepStrictEqual(calls, ['a/one', 'a/one', 'a/two']);
    });

    test('terminal_exec never offers "always allow", and a forged always_allow answer does not cache', async () => {
      const command = 'echo hi';
      await withScriptedQuickPick(() => 'forge:always_allow', async (prompts) => {
        for (let i = 0; i < 2; i++) {
          const result = await executeTool('terminal_exec', { command }, { ...context(), shell: process.env.ComSpec });
          assert.strictEqual(result.ok, true, result.output);
        }
        assert.strictEqual(prompts.length, 2, 'every command must be prompted');
        for (const items of prompts) assert.ok(!items.some((item) => item.decision === 'always_allow'));
      });
    });

    test('long or multi-line requests offer full details and the inline preview says what is hidden', async () => {
      const long = `echo ${'a'.repeat(500)}`;
      const preview = inlinePermissionPreview(long);
      assert.match(preview, /more characters hidden/);
      assert.ok(preview.length < long.length);
      assert.strictEqual(inlinePermissionPreview('short'), 'short');

      await withScriptedQuickPick(() => 'deny', async (prompts) => {
        await requestPermission({ tool: 't', summary: 's', risk: 'high', diffPreview: long });
        assert.ok(prompts[0].some((item) => item.decision === 'view'));
        await requestPermission({ tool: 't', summary: 's', risk: 'high', diffPreview: 'short' });
        assert.ok(!prompts[1].some((item) => item.decision === 'view'));
      });
    });

    test('file_write under .vscode or .git never offers "always allow"', async () => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!root) return; // needs an open workspace folder
      await withScriptedQuickPick(() => 'deny', async (prompts) => {
        await executeTool('file_write', { path: path.join('.vscode', 'tasks.json'), content: '{}' }, context());
        await executeTool('file_write', { path: 'security-test-plain.txt', content: 'x' }, context());
        if (prompts.length === 2) {
          assert.ok(!prompts[0].some((item) => item.decision === 'always_allow'));
          assert.ok(prompts[1].some((item) => item.decision === 'always_allow'));
        }
      });
    });
  });

  suite('MCP trust (#2)', () => {
    test('mcpServers is machine-scoped and restricted in untrusted workspaces', async () => {
      const manifest = JSON.parse(await fs.readFile(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
        contributes: { configuration: { properties: Record<string, { scope?: string }> } };
        capabilities?: { untrustedWorkspaces?: { supported?: string; restrictedConfigurations?: string[] } };
      };
      assert.strictEqual(manifest.contributes.configuration.properties['anythingllmTng.mcpServers'].scope, 'machine');
      assert.strictEqual(manifest.capabilities?.untrustedWorkspaces?.supported, 'limited');
      assert.ok(manifest.capabilities?.untrustedWorkspaces?.restrictedConfigurations?.includes('anythingllmTng.mcpServers'));
    });
  });

  suite('baseUrl scope (#29)', () => {
    test('baseUrl is machine-scoped and restricted in untrusted workspaces', async () => {
      const manifest = JSON.parse(await fs.readFile(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
        contributes: { configuration: { properties: Record<string, { scope?: string }> } };
        capabilities?: { untrustedWorkspaces?: { restrictedConfigurations?: string[] } };
      };
      assert.strictEqual(manifest.contributes.configuration.properties['anythingllmTng.baseUrl'].scope, 'machine');
      assert.ok(manifest.capabilities?.untrustedWorkspaces?.restrictedConfigurations?.includes('anythingllmTng.baseUrl'));
    });
  });

  suite('web_fetch SSRF guard (#4)', () => {
    test('blocks private, loopback, link-local and reserved addresses', () => {
      for (const ip of [
        '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
        '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
      ]) {
        assert.strictEqual(isBlockedAddress(ip), true, ip);
      }
      for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
        assert.strictEqual(isBlockedAddress(ip), false, ip);
      }
    });

    test('rejects bad schemes, credentials, localhost names and IP-literal tricks', () => {
      for (const url of [
        'file:///etc/passwd', 'ftp://example.com/', 'javascript:alert(1)', 'not a url',
        'http://user:pw@example.com/', 'http://localhost:3001/api', 'http://app.localhost/',
        'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data/',
      ]) {
        assert.throws(() => parseFetchUrl(url), Error, url);
      }
      assert.strictEqual(parseFetchUrl('https://example.com/a?b=1').hostname, 'example.com');
    });

    test('web_fetch rejects blocked URLs before prompting the user', async () => {
      await withScriptedQuickPick(() => 'allow', async (prompts) => {
        for (const url of ['http://169.254.169.254/', 'http://localhost:3001/', 'file:///etc/passwd']) {
          const result = await executeTool('web_fetch', { url }, context());
          assert.strictEqual(result.ok, false, url);
          assert.match(result.output, /web_fetch blocked/);
        }
        assert.strictEqual(prompts.length, 0);
      });
    });

    test('web_fetch is prompted with the full URL and honours denial', async () => {
      await withScriptedQuickPick(() => 'deny', async (prompts) => {
        const result = await executeTool('web_fetch', { url: 'https://example.com/?q=secret' }, context());
        assert.strictEqual(result.ok, false);
        assert.match(result.output, /Permission denied for web_fetch/);
        assert.strictEqual(prompts.length, 1);
        assert.ok(prompts[0].some((item) => item.detail?.includes('https://example.com/?q=secret')));
      });
    });
  });

  suite('grep_search argument safety (#6)', () => {
    test('pattern is bound with -e and the path follows --, so option-like patterns stay data', () => {
      const args = buildRgArgs('--pre=calc.exe', '-g', 10, false, 'C:/ws');
      const dashDash = args.indexOf('--');
      assert.ok(dashDash > 0);
      assert.strictEqual(args[dashDash + 1], 'C:/ws');
      assert.strictEqual(args[args.indexOf('-e') + 1], '--pre=calc.exe');
      assert.strictEqual(args[args.indexOf('--glob') + 1], '-g');
      assert.ok(args.indexOf('-e') < dashDash);
      assert.ok(!args.slice(dashDash + 1).includes('--pre=calc.exe'));
    });

    test('caseSensitive actually changes the flag, and flags are not duplicated', () => {
      const insensitive = buildRgArgs('x', '**/*', 5, false, '.');
      const sensitive = buildRgArgs('x', '**/*', 5, true, '.');
      assert.ok(insensitive.includes('--ignore-case') && !insensitive.includes('--case-sensitive'));
      assert.ok(sensitive.includes('--case-sensitive') && !sensitive.includes('--ignore-case'));
      assert.strictEqual(insensitive.filter((a) => a === '--ignore-case').length, 1);
    });
  });

  suite('terminal_exec cwd and git_diff file confinement (#31)', () => {
    let workspace = '';
    let outside = '';
    let foldersDescriptor: PropertyDescriptor | undefined;
    let gitAvailable = true;
    const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: workspace });

    suiteSetup(async () => {
      workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'tng-confine-ws-'));
      outside = await fs.mkdtemp(path.join(os.tmpdir(), 'tng-confine-out-'));
      await fs.mkdir(path.join(workspace, 'sub'));
      await fs.writeFile(path.join(workspace, 'tracked.txt'), 'one\n');
      await fs.writeFile(path.join(outside, 'secret.txt'), 'outside\n');
      foldersDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
      Object.defineProperty(vscode.workspace, 'workspaceFolders', {
        configurable: true,
        value: [{ uri: vscode.Uri.file(workspace), name: 'ws', index: 0 }],
      });
      try {
        await git('init', '-q');
        await git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.');
        await git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init');
        await fs.writeFile(path.join(workspace, 'tracked.txt'), 'one\ntwo\n');
      } catch {
        gitAvailable = false;
      }
    });
    suiteTeardown(async () => {
      if (foldersDescriptor) Object.defineProperty(vscode.workspace, 'workspaceFolders', foldersDescriptor);
      else Reflect.deleteProperty(vscode.workspace, 'workspaceFolders');
      await fs.rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await fs.rm(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const pwdCommand = 'node -e "console.log(process.cwd())"';
    const sameDir = (a: string, b: string): boolean =>
      path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

    test('terminal_exec rejects cwd outside the workspace, files, and missing dirs before prompting', async () => {
      await withScriptedQuickPick(() => 'allow', async (prompts) => {
        for (const cwd of [outside, path.join('..', path.basename(outside)), '..', path.join(workspace, 'tracked.txt'), 'no-such-dir']) {
          const result = await executeTool('terminal_exec', { command: pwdCommand, cwd }, { ...context(), shell: process.env.ComSpec });
          assert.strictEqual(result.ok, false, cwd);
          assert.match(result.output, /terminal_exec blocked: .*(outside the workspace|not a directory|does not exist)/i, cwd);
        }
        assert.strictEqual(prompts.length, 0, 'invalid directories must not reach the prompt');
      });
    });

    test('terminal_exec rejects a cwd that goes through a symbolic link', async () => {
      const link = path.join(workspace, 'escape-link');
      await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
      try {
        const result = await executeTool('terminal_exec', { command: pwdCommand, cwd: 'escape-link' }, { ...context(), shell: process.env.ComSpec });
        assert.strictEqual(result.ok, false);
        assert.match(result.output, /symbolic links/i);
      } finally {
        await fs.rm(link, { recursive: true, force: true });
      }
    });

    test('terminal_exec runs in the workspace root by default and in a workspace subdirectory when asked', async () => {
      await withScriptedQuickPick(() => 'allow', async (prompts) => {
        const root = await executeTool('terminal_exec', { command: pwdCommand }, { ...context(), shell: process.env.ComSpec });
        assert.strictEqual(root.ok, true, root.output);
        assert.ok(root.output.split(/\r?\n/).some((line) => sameDir(line.trim(), workspace)), root.output);

        for (const cwd of ['sub', path.join(workspace, 'sub')]) {
          const sub = await executeTool('terminal_exec', { command: pwdCommand, cwd }, { ...context(), shell: process.env.ComSpec });
          assert.strictEqual(sub.ok, true, sub.output);
          assert.ok(sub.output.split(/\r?\n/).some((line) => sameDir(line.trim(), path.join(workspace, 'sub'))), sub.output);
        }
        assert.strictEqual(prompts.length, 3);
        assert.ok(prompts[1][0].detail !== undefined);
      });
    });

    test('git_diff rejects files outside the workspace and shows diffs for files inside', async function () {
      if (!gitAvailable) this.skip();
      for (const file of [path.join(outside, 'secret.txt'), path.join('..', path.basename(outside), 'secret.txt'), '..']) {
        const result = await executeTool('git_diff', { file }, context());
        assert.strictEqual(result.ok, false, file);
        assert.match(result.output, /outside the workspace/i, file);
      }
      const relative = await executeTool('git_diff', { file: 'tracked.txt' }, context());
      assert.strictEqual(relative.ok, true, relative.output);
      assert.match(relative.output, /\+two/);
      const absolute = await executeTool('git_diff', { file: path.join(workspace, 'tracked.txt') }, context());
      assert.match(absolute.output, /\+two/);
    });

    test('git diff runs without external diff drivers, textconv or fsmonitor, and the path follows --', () => {
      const args = buildGitDiffArgs(true, path.join('C:', 'ws', '--output=x'));
      assert.deepStrictEqual(args.slice(0, 2), ['-c', 'core.fsmonitor=false']);
      assert.ok(args.includes('--no-ext-diff') && args.includes('--no-textconv') && args.includes('--staged'));
      const dashDash = args.indexOf('--');
      assert.ok(dashDash > args.indexOf('--staged'));
      assert.strictEqual(args[dashDash + 1], path.join('C:', 'ws', '--output=x'));
      assert.strictEqual(args.length, dashDash + 2);
      assert.ok(!buildGitDiffArgs(false).includes('--'));
    });
  });

  suite('bounded file reads (#7)', () => {
    let dir = '';
    suiteSetup(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tng-read-')); });
    suiteTeardown(async () => { await fs.rm(dir, { recursive: true, force: true }); });

    test('reads only the requested prefix and reports incompleteness', async () => {
      const file = path.join(dir, 'a.txt');
      await fs.writeFile(file, 'abcdefghij');
      const partial = await readFileContent(vscode.Uri.file(file), 4);
      assert.deepStrictEqual(partial, { content: 'abcd', complete: false });
      const whole = await readFileContent(vscode.Uri.file(file), 100);
      assert.deepStrictEqual(whole, { content: 'abcdefghij', complete: true });
    });

    test('a model-supplied maxBytes cannot exceed the hard cap or go below one byte', async () => {
      const file = path.join(dir, 'big.txt');
      await fs.writeFile(file, 'x'.repeat(MAX_READ_BYTES + 5000));
      const huge = await readFileContent(vscode.Uri.file(file), Number.MAX_SAFE_INTEGER);
      assert.strictEqual(huge.content.length, MAX_READ_BYTES);
      assert.strictEqual(huge.complete, false);
      const tiny = await readFileContent(vscode.Uri.file(file), -50);
      assert.strictEqual(tiny.content.length, 1);
    });

    test('an empty file reads as complete empty content', async () => {
      const file = path.join(dir, 'empty.txt');
      await fs.writeFile(file, '');
      assert.deepStrictEqual(await readFileContent(vscode.Uri.file(file)), { content: '', complete: true });
    });
  });
});
