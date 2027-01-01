import * as vscode from 'vscode';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { Logger } from './logger';
import type { McpServerConfig, McpTool, McpToolCallResult } from './types';

/**
 * Minimal MCP (Model Context Protocol) client.
 *
 * Spawns MCP servers as child processes communicating via JSON-RPC over stdio.
 * Supports:
 *   - List tools from a server
 *   - Call a tool on a server
 *
 * Note: This is a simplified implementation that handles the common case
 * (stdio transport, tools capability). Full MCP spec compliance is out of scope.
 *
 * Lifecycle (MCP stdio): there is no `shutdown` request. A client stops a server by closing
 * its stdin, waiting for it to exit, then escalating to SIGTERM and SIGKILL.
 */

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRequest {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

interface McpServerProcess {
  config: McpServerConfig;
  process: ChildProcessWithoutNullStreams;
  nextId: number;
  pending: Map<number, PendingRequest>;
  initialized: boolean;
  /** Set once the process has exited or failed to spawn. */
  exited: boolean;
  tools: McpTool[];
  buffer: string;
}

function clientVersion(): string {
  const version = vscode.extensions.getExtension('nbs-computers.anythingllm-tng')?.packageJSON?.version;
  return typeof version === 'string' ? version : 'unknown';
}

export class McpClient {
  private servers = new Map<string, McpServerProcess>();
  private onDidToolsChanged = new vscode.EventEmitter<void>();
  readonly onDidToolsChangedEvent = this.onDidToolsChanged.event;

  /** How long to wait for a JSON-RPC response. Public so tests can shorten it. */
  requestTimeoutMs = 30_000;
  /** Grace period per escalation step when stopping a server (stdin close, SIGTERM, SIGKILL). */
  stopGraceMs = 2_000;

  /**
   * Get configured MCP servers from settings.
   */
  static getConfiguredServers(): McpServerConfig[] {
    return vscode.workspace
      .getConfiguration('anythingllmTng')
      .get<McpServerConfig[]>('mcpServers', []);
  }

  /** True when the server is running. */
  hasServer(serverId: string): boolean {
    const server = this.servers.get(serverId);
    return !!server && !server.exited;
  }

  /** True when the server is running and advertises a tool with this name. */
  hasTool(serverId: string, toolName: string): boolean {
    const server = this.servers.get(serverId);
    return !!server && !server.exited && server.tools.some((t) => t.name === toolName);
  }

  /**
   * Start a single MCP server.
   */
  async startServer(config: McpServerConfig): Promise<void> {
    if (this.servers.has(config.id)) {
      await this.stopServer(config.id);
    }
    if (!config.enabled) return;
    // MCP servers are arbitrary local executables: never start them in an untrusted workspace.
    if (!vscode.workspace.isTrusted) {
      throw new Error('Workspace is not trusted; MCP servers are disabled until you trust it.');
    }

    let server: McpServerProcess | undefined;
    try {
      const child = spawn(config.command, config.args ?? [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...config.env },
      });

      const started: McpServerProcess = {
        config,
        process: child,
        nextId: 1,
        pending: new Map(),
        initialized: false,
        exited: false,
        tools: [],
        buffer: '',
      };
      server = started;

      child.stdout.on('data', (chunk: Buffer) => this.handleStdout(started, chunk));
      child.stderr.on('data', (chunk: Buffer) => {
        Logger.warn(`MCP server "${config.name}" stderr: ${chunk.toString('utf-8').trim()}`);
      });
      // A write to a dead process emits 'error' on stdin; without a listener it would be thrown.
      child.stdin.on('error', (err) => {
        Logger.warn(`MCP server "${config.name}" stdin error: ${err.message}`);
      });
      child.on('exit', (code) => {
        started.exited = true;
        Logger.info(`MCP server "${config.name}" exited with code ${code}`);
        this.failAllPending(started, new Error(`MCP server "${config.name}" exited (code ${code})`));
        this.forget(started);
      });
      child.on('error', (err) => {
        started.exited = true;
        Logger.error(`MCP server "${config.name}" failed to start`, err);
        this.failAllPending(started, err);
        this.forget(started);
      });

      this.servers.set(config.id, started);

      // Send initialize handshake
      await this.sendRequest(started, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'anythingllm-tng-vscode', version: clientVersion() },
      });
      // Send initialized notification
      this.sendNotification(started, 'notifications/initialized', {});
      started.initialized = true;

      // List tools
      await this.refreshTools(config.id);
      Logger.info(`MCP server "${config.name}" started (${started.tools.length} tools)`);
    } catch (err) {
      Logger.error(`Failed to start MCP server "${config.name}"`, err);
      // Do not leave a half-started process or a stale registry entry behind.
      if (server) {
        this.forget(server);
        await this.terminate(server);
      }
      throw err;
    }
  }

  async stopServer(id: string): Promise<void> {
    const server = this.servers.get(id);
    if (!server) return;
    this.servers.delete(id);
    this.failAllPending(server, new Error(`MCP server "${server.config.name}" was stopped`));
    this.onDidToolsChanged.fire();
    await this.terminate(server);
  }

  async stopAll(): Promise<void> {
    const ids = Array.from(this.servers.keys());
    await Promise.all(ids.map((id) => this.stopServer(id)));
  }

  /**
   * Start all configured MCP servers.
   */
  async startAll(): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      Logger.warn('Workspace is not trusted; skipping MCP server auto-start.');
      return;
    }
    const configs = McpClient.getConfiguredServers();
    for (const c of configs) {
      if (c.enabled) {
        try {
          await this.startServer(c);
        } catch (err) {
          Logger.warn(`Skipping MCP server ${c.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  /**
   * Get all tools from all running servers.
   */
  getAllTools(): McpTool[] {
    const tools: McpTool[] = [];
    for (const server of this.servers.values()) {
      for (const t of server.tools) {
        tools.push({
          serverId: server.config.id,
          serverName: server.config.name,
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        });
      }
    }
    return tools;
  }

  /**
   * Call a tool on a server.
   */
  async callTool(serverId: string, toolName: string, args: Record<string, unknown>): Promise<string> {
    const server = this.servers.get(serverId);
    if (!server || server.exited) throw new Error(`MCP server "${serverId}" not running`);

    const result = await this.sendRequest(server, 'tools/call', {
      name: toolName,
      arguments: args,
    }) as McpToolCallResult | undefined;

    if (!result) return '(no result)';
    const text = (result.content ?? []).map(formatContentBlock).join('\n');
    if (result.isError) {
      throw new Error(text);
    }
    return text;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Private implementation
  // ─────────────────────────────────────────────────────────────────────────────

  /** Remove a server from the registry, but only if it is still the registered instance. */
  private forget(server: McpServerProcess): void {
    if (this.servers.get(server.config.id) === server) {
      this.servers.delete(server.config.id);
      this.onDidToolsChanged.fire();
    }
  }

  /** Reject every in-flight request (each rejection also clears that request's timer). */
  private failAllPending(server: McpServerProcess, err: Error): void {
    const pending = Array.from(server.pending.values());
    server.pending.clear();
    for (const p of pending) p.reject(err);
  }

  /**
   * Stop a process the MCP way: close stdin, then SIGTERM, then SIGKILL, each after a grace period.
   * Resolves when the process has exited (or after a final bounded wait).
   */
  private terminate(server: McpServerProcess): Promise<void> {
    if (server.exited) return Promise.resolve();
    const child = server.process;
    return new Promise<void>((resolve) => {
      const timers: NodeJS.Timeout[] = [];
      const done = (): void => {
        timers.forEach(clearTimeout);
        resolve();
      };
      child.once('exit', done);
      child.once('error', done);
      try {
        child.stdin.end();
      } catch {
        // best effort
      }
      timers.push(setTimeout(() => { if (!server.exited) child.kill('SIGTERM'); }, this.stopGraceMs));
      timers.push(setTimeout(() => { if (!server.exited) child.kill('SIGKILL'); }, this.stopGraceMs * 2));
      timers.push(setTimeout(done, this.stopGraceMs * 3));
    });
  }

  private async refreshTools(serverId: string): Promise<void> {
    const server = this.servers.get(serverId);
    if (!server) return;
    const result = await this.sendRequest(server, 'tools/list', {}) as { tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> } | undefined;
    server.tools = (result?.tools ?? []).map((t) => ({
      serverId,
      serverName: server.config.name,
      name: t.name,
      description: t.description ?? '',
      inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
    }));
    this.onDidToolsChanged.fire();
  }

  private handleStdout(server: McpServerProcess, chunk: Buffer): void {
    server.buffer += chunk.toString('utf-8');
    // Split on newlines — each line is one JSON-RPC message
    let idx: number;
    while ((idx = server.buffer.indexOf('\n')) >= 0) {
      const line = server.buffer.slice(0, idx).trim();
      server.buffer = server.buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as JsonRpcResponse;
        const pending = server.pending.get(msg.id);
        if (pending) {
          server.pending.delete(msg.id);
          if (msg.error) {
            pending.reject(new Error(`${msg.error.message} (code ${msg.error.code})`));
          } else {
            pending.resolve(msg.result);
          }
        }
      } catch (err) {
        Logger.warn(`MCP server "${server.config.name}" invalid JSON: ${line.slice(0, 200)}`, err);
      }
    }
  }

  private sendRequest(server: McpServerProcess, method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (server.exited) {
        reject(new Error(`MCP server "${server.config.name}" is not running`));
        return;
      }
      const id = server.nextId++;
      const req: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };
      // The timer is always cleared when the request settles, however it settles.
      const timer = setTimeout(() => {
        if (server.pending.delete(id)) {
          reject(new Error(`MCP request timeout: ${method}`));
        }
      }, this.requestTimeoutMs);
      server.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      const fail = (err: unknown): void => {
        if (server.pending.delete(id)) {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };
      try {
        server.process.stdin.write(JSON.stringify(req) + '\n', (err) => { if (err) fail(err); });
      } catch (err) {
        fail(err);
      }
    });
  }

  private sendNotification(server: McpServerProcess, method: string, params: Record<string, unknown>): void {
    if (server.exited) return;
    try {
      const notif = { jsonrpc: '2.0', method, params };
      server.process.stdin.write(JSON.stringify(notif) + '\n');
    } catch (err) {
      Logger.warn(`MCP notification failed: ${method}`, err);
    }
  }
}

/** Render one MCP content block as text; non-text blocks become an explicit placeholder. */
function formatContentBlock(block: McpToolCallResult['content'][number]): string {
  if (block.type === 'text') return block.text ?? '';
  const mime = block.mimeType ? ` ${block.mimeType}` : '';
  return `[${block.type}${mime} content omitted: not supported as text]`;
}
