import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { suite, suiteSetup, suiteTeardown, setup, teardown, test } from 'mocha';
import { McpClient } from '../mcpClient';
import { executeTool } from '../agentTools';
import type { AnythingLLMClient } from '../anythingllmClient';
import type { McpServerConfig } from '../types';

/** A tiny MCP server over stdio. Behaviour is selected with the MODE environment variable. */
const FAKE_SERVER = `
const mode = process.env.MODE || 'normal';
if (mode === 'exit_immediately') process.exit(4);
let clientVersion = '';
let buf = '';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => { if (mode !== 'ignore_stdin_end') process.exit(0); });
if (mode === 'ignore_stdin_end') setInterval(() => {}, 1000);
function handle(m) {
  if (m.method === 'initialize') {
    clientVersion = m.params.clientInfo.version;
    return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } });
  }
  if (m.method === 'tools/list') {
    return send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'echo', description: 'v=' + clientVersion }, { name: 'mixed' }] } });
  }
  if (m.method === 'tools/call') {
    if (mode === 'hang') return;
    if (mode === 'die_on_call') process.exit(3);
    if (m.params.name === 'mixed') {
      return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'hello' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] } });
    }
    if (m.params.name === 'fail') {
      return send({ jsonrpc: '2.0', id: m.id, result: { isError: true, content: [{ type: 'text', text: 'boom' }] } });
    }
    return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'echo:' + JSON.stringify(m.params.arguments) }] } });
  }
}
`;

interface ServerInternals {
  process: { exitCode: number | null; signalCode: string | null };
  pending: Map<number, unknown>;
}

suite('MCP client lifecycle', () => {
  let dir = '';
  let scriptPath = '';
  let client: McpClient;

  const config = (mode: string, id = 'fake'): McpServerConfig => ({
    id, name: id, command: process.execPath, args: [scriptPath], env: { MODE: mode }, enabled: true,
  });
  const internals = (id = 'fake'): ServerInternals | undefined =>
    (client as unknown as { servers: Map<string, ServerInternals> }).servers.get(id);
  const hasExited = (s: ServerInternals): boolean => s.process.exitCode !== null || s.process.signalCode !== null;

  suiteSetup(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tng-mcp-'));
    scriptPath = path.join(dir, 'fake-mcp-server.js');
    await fs.writeFile(scriptPath, FAKE_SERVER, 'utf8');
  });
  suiteTeardown(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  setup(function () {
    if (!vscode.workspace.isTrusted) this.skip();
    client = new McpClient();
    client.stopGraceMs = 300;
  });
  teardown(async () => { await client.stopAll(); });

  test('handshake lists tools, reports the real extension version, and calls tools', async () => {
    await client.startServer(config('normal'));
    assert.strictEqual(client.hasServer('fake'), true);
    assert.strictEqual(client.hasTool('fake', 'echo'), true);
    assert.strictEqual(client.hasTool('fake', 'nope'), false);
    assert.strictEqual(client.hasTool('other', 'echo'), false);

    const manifest = JSON.parse(await fs.readFile(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version: string };
    const loaded = vscode.extensions.getExtension('nbs-computers.anythingllm-tng');
    const echo = client.getAllTools().find((t) => t.name === 'echo');
    assert.strictEqual(echo?.description, `v=${loaded ? manifest.version : 'unknown'}`);
    assert.notStrictEqual(echo?.description, 'v=0.3.0');

    assert.strictEqual(await client.callTool('fake', 'echo', { a: 1 }), 'echo:{"a":1}');
  });

  test('non-text content becomes an explicit placeholder and isError still throws', async () => {
    await client.startServer(config('normal'));
    const text = await client.callTool('fake', 'mixed', {});
    assert.match(text, /^hello\n\[image image\/png content omitted/);
    await assert.rejects(() => client.callTool('fake', 'fail', {}), /boom/);
  });

  test('in-flight requests are rejected promptly when the server exits', async () => {
    await client.startServer(config('die_on_call'));
    const started = Date.now();
    await assert.rejects(() => client.callTool('fake', 'echo', {}), /exited/);
    assert.ok(Date.now() - started < 5000, 'must not wait for the 30 s request timeout');
    assert.strictEqual(client.hasServer('fake'), false);
    assert.strictEqual(client.getAllTools().length, 0);
  });

  test('a timed-out request is rejected and removed from the pending map', async () => {
    client.requestTimeoutMs = 300;
    await client.startServer(config('hang'));
    const server = internals();
    assert.ok(server);
    await assert.rejects(() => client.callTool('fake', 'echo', {}), /timeout/);
    assert.strictEqual(server.pending.size, 0);
  });

  test('stopServer closes stdin and the process exits without escalation', async () => {
    await client.startServer(config('normal'));
    const server = internals();
    assert.ok(server);
    await client.stopServer('fake');
    assert.strictEqual(hasExited(server), true);
    assert.strictEqual(server.process.signalCode, null, 'exited on stdin close, not by signal');
    assert.strictEqual(client.hasServer('fake'), false);
  });

  test('a server that ignores stdin close is escalated to a kill', async () => {
    await client.startServer(config('ignore_stdin_end'));
    const server = internals();
    assert.ok(server);
    const started = Date.now();
    await client.stopServer('fake');
    assert.strictEqual(hasExited(server), true);
    assert.ok(Date.now() - started < 3000);
  });

  test('restarting a server id does not let the old process remove the new one', async () => {
    await client.startServer(config('normal'));
    const first = internals();
    assert.ok(first);
    await client.startServer(config('normal'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.strictEqual(hasExited(first), true);
    assert.strictEqual(client.hasServer('fake'), true);
    assert.strictEqual(await client.callTool('fake', 'echo', { n: 2 }), 'echo:{"n":2}');
  });

  test('failed starts leave no registry entry or process behind', async () => {
    await assert.rejects(() => client.startServer({ ...config('normal', 'missing'), command: path.join(dir, 'no-such-binary') }));
    assert.strictEqual(client.hasServer('missing'), false);
    assert.strictEqual(internals('missing'), undefined);

    const started = Date.now();
    await assert.rejects(() => client.startServer(config('exit_immediately', 'early')));
    assert.ok(Date.now() - started < 5000, 'must not wait for the initialize timeout');
    assert.strictEqual(internals('early'), undefined);
  });

  test('mcp_call rejects an unknown server or tool before prompting', async () => {
    await client.startServer(config('normal'));
    let called = 0;
    const context = {
      workspaceSlug: 'workspace',
      client: {} as AnythingLLMClient,
      mcpCall: async () => { called++; return 'ran'; },
      mcpHasTool: (serverId: string, toolName: string) => client.hasTool(serverId, toolName),
    };
    // A prompt here would hang the test, so reaching the assertion proves none was shown.
    for (const args of [{ serverId: 'ghost', toolName: 'echo', args: {} }, { serverId: 'fake', toolName: 'nope', args: {} }]) {
      const result = await executeTool('mcp_call', args, context);
      assert.strictEqual(result.ok, false);
      assert.match(result.output, /not available/);
    }
    assert.strictEqual(called, 0);
  });
});
