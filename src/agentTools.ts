import * as vscode from 'vscode';
import * as path from 'path';
import { createHash } from 'crypto';
import { stripVTControlCharacters } from 'util';
import { AnythingLLMClient } from './anythingllmClient';
import { isAnythingLLMError } from './agent';
import { Logger } from './logger';
import { requestPermission, type PermissionRequest } from './agentPermissions';
import { assertPublicHttpUrl, parseFetchUrl } from './netGuard';
import { open as openFile } from 'fs/promises';
import type { VectorSearchResult, NativeToolDefinition } from './types';

/**
 * Agent tool definitions + executors (v0.3.0).
 *
 * Setiap tool:
 *   - Punya schema JSON (OpenAI-style)
 *   - Punya executor async (args, ctx) => string
 *   - Deklarasikan apakah butuh permission
 *   - Bisa emit progress callback
 */

export type ToolProgressFn = (message: string) => void;

export interface ToolContext {
  workspaceSlug: string;
  client: AnythingLLMClient;
  signal?: AbortSignal;
  shell?: string;
  /** MCP call function (provided by MCP client) */
  mcpCall?: (serverId: string, toolName: string, args: Record<string, unknown>) => Promise<string>;
  /** True when the MCP server is running and exposes the tool. When omitted the check is skipped. */
  mcpHasTool?: (serverId: string, toolName: string) => boolean;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  /** Optional structured data to accumulate as context */
  structured?: unknown;
  /** Sources to surface as citations */
  sources?: Array<{ title?: string; source: string; text?: string }>;
}

/** What to ask the user, and what to tell the model if they refuse. */
export interface ToolPermissionPlan {
  request: PermissionRequest;
  deniedMessage?: string;
}

export interface AgentTool {
  name: string;
  description: string;
  /** OpenAI function calling schema */
  parameters: Record<string, unknown>;
  /** Whether this tool requires explicit user permission */
  requiresPermission?: boolean;
  /** Risk level for the permission dialog UI */
  risk?: 'low' | 'medium' | 'high';
  /**
   * Build the permission prompt for these arguments. Runs before the prompt and before `execute`.
   * Return a failed ToolResult to reject the call without prompting (for example an invalid path).
   * `executeTool` enforces this for every tool with `requiresPermission`; executors must not prompt themselves.
   */
  permission?: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolPermissionPlan | ToolResult>;
  /** Executor */
  execute: (args: Record<string, unknown>, ctx: ToolContext, progress?: ToolProgressFn) => Promise<ToolResult>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper utilities
// ─────────────────────────────────────────────────────────────────────────────

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n... [truncated, ${s.length - max} more chars]`;
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asNumber(v: unknown, fallback = 0): number {
  return typeof v === 'number' && !isNaN(v) ? v : fallback;
}

async function resolveWorkspacePath(targetPath: string): Promise<vscode.Uri> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri;
  if (!root) throw new Error('No workspace folder open.');

  const isFile = root.scheme === 'file';
  const pathApi = isFile ? path : path.posix;
  const rootPath = pathApi.resolve(isFile ? root.fsPath : root.path);
  const resolved = pathApi.resolve(rootPath, targetPath);
  const compareRoot = isFile && process.platform === 'win32' ? rootPath.toLowerCase() : rootPath;
  const compareTarget = isFile && process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const relative = pathApi.relative(compareRoot, compareTarget);
  if (relative === '..' || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative)) {
    throw new Error('Path is outside the workspace folder.');
  }

  const parts = pathApi.relative(rootPath, resolved).split(pathApi.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = vscode.Uri.joinPath(current, part);
    try {
      const stat = await vscode.workspace.fs.stat(current);
      if ((stat.type & vscode.FileType.SymbolicLink) !== 0) {
        throw new Error('Symbolic links are not allowed in workspace tool paths.');
      }
    } catch (err) {
      if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') break;
      throw err;
    }
  }
  return current.with({ path: isFile ? vscode.Uri.file(resolved).path : resolved });
}

/**
 * Resolve a model-supplied working directory. It must be an existing directory inside the
 * first workspace folder (same containment and symbolic-link rules as the file tools).
 * With no `raw` value the workspace root is used; with no workspace open and no `raw`, the
 * result is undefined (the process default), as before.
 */
export async function resolveWorkingDirectory(raw: string): Promise<string | undefined> {
  if (!raw) return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const uri = await resolveWorkspacePath(raw);
  let stat: vscode.FileStat;
  try {
    stat = await vscode.workspace.fs.stat(uri);
  } catch (err) {
    if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') {
      throw new Error(`Working directory does not exist: ${raw}`);
    }
    throw err;
  }
  if ((stat.type & vscode.FileType.Directory) === 0) {
    throw new Error(`Working directory is not a directory: ${raw}`);
  }
  return uri.fsPath;
}

/** Upper bound for any single file read, regardless of the (model-controlled) maxBytes argument. */
export const MAX_READ_BYTES = 1_000_000;
/** Non-file schemes cannot be range-read; refuse files larger than this instead of loading them whole. */
const MAX_UNRANGED_READ_BYTES = 20_000_000;

export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.floor(value), min), max);
}

/**
 * Read at most `maxBytes` (clamped to MAX_READ_BYTES) from the start of a file.
 * Local files are read through a file handle, so a huge file never loads into memory.
 */
export async function readFileContent(uri: vscode.Uri, maxBytes = 100_000): Promise<{ content: string; complete: boolean }> {
  const limit = clampNumber(maxBytes, 1, MAX_READ_BYTES);

  if (uri.scheme === 'file') {
    const handle = await openFile(uri.fsPath, 'r');
    try {
      const { size } = await handle.stat();
      const buffer = Buffer.alloc(Math.min(size, limit));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return { content: buffer.subarray(0, bytesRead).toString('utf-8'), complete: size <= limit };
    } finally {
      await handle.close();
    }
  }

  const stat = await vscode.workspace.fs.stat(uri);
  if (stat.size > MAX_UNRANGED_READ_BYTES) {
    throw new Error(`File is too large to read (${stat.size} bytes; limit ${MAX_UNRANGED_READ_BYTES}).`);
  }
  const buf = await vscode.workspace.fs.readFile(uri);
  return {
    content: Buffer.from(buf.slice(0, limit)).toString('utf-8'),
    complete: stat.size <= limit,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool: file_read
// ─────────────────────────────────────────────────────────────────────────────

const fileReadTool: AgentTool = {
  name: 'file_read',
  description: 'Read the contents of a file in the VS Code workspace. Returns UTF-8 text (truncated to 100KB).',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative or absolute path to the file' },
      maxBytes: { type: 'number', description: 'Max bytes to read (default 100000)', default: 100000 },
    },
    required: ['path'],
  },
  risk: 'low',
  async execute(args, _ctx, progress) {
    const rawPath = asString(args.path);
    if (!rawPath) return { ok: false, output: 'Path is required.' };
    progress?.(`Reading ${rawPath}...`);

    try {
      const uri = await resolveWorkspacePath(rawPath);

      const { content, complete } = await readFileContent(uri, asNumber(args.maxBytes, 100_000));  // clamped inside
      return {
        ok: true,
        output: `--- ${rawPath} (${content.length} chars) ---\n${truncate(content, 50_000)}`,
        structured: complete
          ? { contentHash: createHash('sha256').update(content, 'utf8').digest('hex') }
          : undefined,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `Failed to read ${rawPath}: ${msg}` };
    }
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Tool: file_write
// ─────────────────────────────────────────────────────────────────────────────

const fileWriteTool: AgentTool = {
  name: 'file_write',
  description: 'Write or overwrite a file in the VS Code workspace. Requires user permission.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative path (within workspace) or absolute path' },
      content: { type: 'string', description: 'Full file content (UTF-8)' },
      createIfMissing: { type: 'boolean', default: true },
    },
    required: ['path', 'content'],
  },
  requiresPermission: true,
  risk: 'high',
  async permission(args) {
    const rawPath = asString(args.path);
    const content = asString(args.content);
    if (!rawPath) return { ok: false, output: 'Path is required.' };
    if (!content) return { ok: false, output: 'Content is required.' };

    let uri: vscode.Uri;
    try {
      uri = await resolveWorkspacePath(rawPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `Failed to write ${rawPath}: ${msg}` };
    }

    // Get diff preview for permission dialog
    let existingContent = '';
    try {
      existingContent = (await readFileContent(uri, 500_000)).content;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const notFound = (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') || code === 'ENOENT';
      if (!notFound) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, output: `Failed to read ${rawPath} before writing: ${msg}` };
      }
    }

    const diffPreview = existingContent
      ? generateDiffPreview(existingContent, content)
      : `(new file, ${content.length} chars)`;

    // .vscode/ and .git/ can make the editor or git run code (tasks, settings, hooks):
    // never let a blanket "always allow" cover them.
    const relative = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
    const sensitive = /(^|\/)(\.vscode|\.git)(\/|$)/i.test(relative);

    return {
      request: {
        tool: 'file_write',
        summary: `Write ${content.length} chars to ${rawPath}`,
        detail: [
          existingContent ? 'Existing file will be overwritten' : 'New file will be created',
          sensitive ? 'WARNING: this path can change editor or git behaviour (.vscode/ or .git/).' : '',
        ].filter(Boolean).join('\n'),
        risk: 'high',
        diffPreview,
        allowAlways: !sensitive,
      },
      deniedMessage: `Permission denied for file_write: ${rawPath}`,
    };
  },
  async execute(args, _ctx, progress) {
    const rawPath = asString(args.path);
    const content = asString(args.content);

    progress?.(`Writing ${rawPath}...`);
    try {
      const uri = await resolveWorkspacePath(rawPath);
      const buf = Buffer.from(content, 'utf-8');
      await vscode.workspace.fs.writeFile(uri, new Uint8Array(buf));

      // Open the file in editor
      await vscode.window.showTextDocument(uri, { preview: false });

      return {
        ok: true,
        output: `Successfully wrote ${content.length} chars to ${rawPath}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `Failed to write ${rawPath}: ${msg}` };
    }
  },
};

function generateDiffPreview(oldText: string, newText: string): string {
  // Simple line-based diff — not full Myers algorithm, just for preview
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  const maxLines = Math.min(Math.max(oldLines.length, newLines.length), 30);

  const lines: string[] = [];
  for (let i = 0; i < maxLines; i++) {
    const o = oldLines[i];
    const n = newLines[i];
    if (o === n) continue;
    if (o !== undefined && n === undefined) lines.push(`- ${o}`);
    else if (o === undefined && n !== undefined) lines.push(`+ ${n}`);
    else lines.push(`- ${o}\n+ ${n}`);
  }
  return lines.join('\n') || '(no changes)';
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool: grep_search
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build ripgrep arguments. The pattern is passed with `-e` and the path after `--`, so a
 * model-supplied pattern or glob that starts with `-` can never be parsed as an rg option
 * (for example `--pre=<program>`, which makes rg execute a program).
 */
export function buildRgArgs(pattern: string, include: string, maxResults: number, caseSensitive: boolean, cwd: string): string[] {
  return [
    '--json',
    '--max-count', String(maxResults),
    caseSensitive ? '--case-sensitive' : '--ignore-case',
    '--glob', include,
    '-e', pattern,
    '--',
    cwd,
  ];
}

const grepSearchTool: AgentTool = {
  name: 'grep_search',
  description: 'Search file contents in the VS Code workspace using ripgrep regex.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regex pattern (ripgrep syntax)' },
      glob: { type: 'string', description: 'Glob pattern to filter files, e.g. "*.ts"', default: '**/*' },
      maxResults: { type: 'number', default: 50 },
      caseSensitive: { type: 'boolean', default: false },
    },
    required: ['pattern'],
  },
  risk: 'low',
  async execute(args, _ctx, progress) {
    const pattern = asString(args.pattern);
    if (!pattern) return { ok: false, output: 'Pattern is required.' };

    progress?.(`Searching for /${pattern}/...`);

    try {
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!cwd) return { ok: false, output: 'No workspace folder open.' };

      const include = asString(args.glob, '**/*');
      const maxResults = clampNumber(asNumber(args.maxResults, 50), 1, 500);
      if (pattern.length > 2000 || include.length > 500) {
        return { ok: false, output: 'Pattern or glob is too long.' };
      }

      const { execFile } = await import('child_process');
      const rgArgs = buildRgArgs(pattern, include, maxResults, Boolean(args.caseSensitive), cwd);

      const result = await new Promise<string>((resolve, reject) => {
        execFile('rg', rgArgs, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
          if (err && err.code === 1) {
            // exit code 1 = no matches
            resolve('[]');
            return;
          }
          if (err) {
            reject(err);
            return;
          }
          resolve(stdout);
        });
      });

      const matches: Array<{ file: string; line: number; text: string }> = [];
      for (const line of result.split('\n')) {
        if (!line.startsWith('{')) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.type === 'match' && obj.data) {
            matches.push({
              file: obj.data.path?.text ?? '',
              line: obj.data.line_number ?? 0,
              text: (obj.data.lines?.text ?? '').trim().slice(0, 300),
            });
          }
        } catch {
          // skip
        }
      }

      if (matches.length === 0) {
        return { ok: true, output: `No matches found for /${pattern}/` };
      }

      const out = matches
        .slice(0, maxResults)
        .map((m, i) => `${i + 1}. ${m.file}:${m.line}\n    ${m.text}`)
        .join('\n');

      return {
        ok: true,
        output: `Found ${matches.length} matches for /${pattern}/:\n${out}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `Search failed: ${msg}` };
    }
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Tool: find_references
// ─────────────────────────────────────────────────────────────────────────────

const findReferencesTool: AgentTool = {
  name: 'find_references',
  description: 'Use VS Code\'s reference provider to find all references to a symbol at a location.',
  parameters: {
    type: 'object',
    properties: {
      file: { type: 'string', description: 'Path to the file containing the symbol' },
      line: { type: 'number', description: '0-indexed line number' },
      character: { type: 'number', description: '0-indexed column' },
    },
    required: ['file', 'line', 'character'],
  },
  risk: 'low',
  async execute(args, _ctx, progress) {
    const file = asString(args.file);
    const line = asNumber(args.line, -1);
    const character = asNumber(args.character, -1);
    if (!file || line < 0 || character < 0) {
      return { ok: false, output: 'file, line, character are all required.' };
    }

    progress?.(`Finding references at ${file}:${line}:${character}...`);
    try {
      const uri = await resolveWorkspacePath(file);

      const pos = new vscode.Position(line, character);
      const refs = await vscode.commands.executeCommand<vscode.Location[]>(
        'vscode.executeReferenceProvider',
        uri,
        pos
      );

      if (!refs || refs.length === 0) {
        return { ok: true, output: 'No references found.' };
      }

      const lines = refs.slice(0, 50).map((r, i) => {
        const f = vscode.workspace.asRelativePath(r.uri);
        return `${i + 1}. ${f}:${r.range.start.line + 1}:${r.range.start.character + 1}`;
      });
      return {
        ok: true,
        output: `Found ${refs.length} references:\n${lines.join('\n')}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `find_references failed: ${msg}` };
    }
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Tool: terminal_exec
// ─────────────────────────────────────────────────────────────────────────────

const terminalExecTool: AgentTool = {
  name: 'terminal_exec',
  description: 'Execute a shell command in the integrated terminal. HIGH RISK — requires explicit permission each time.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command to execute' },
      cwd: { type: 'string', description: 'Working directory inside the workspace (default: workspace root)' },
      timeoutMs: { type: 'number', default: 30000, description: 'Max execution time' },
    },
    required: ['command'],
  },
  requiresPermission: true,
  risk: 'high',
  async permission(args) {
    const command = asString(args.command);
    if (!command) return { ok: false, output: 'Command is required.' };
    const timeoutMs = asNumber(args.timeoutMs, 30000);
    let cwd: string | undefined;
    try {
      cwd = await resolveWorkingDirectory(asString(args.cwd));
    } catch (err) {
      return { ok: false, output: `terminal_exec blocked: ${err instanceof Error ? err.message : String(err)}` };
    }
    return {
      request: {
        tool: 'terminal_exec',
        summary: `Run: ${command.slice(0, 100)}`,
        detail: `Working dir: ${cwd ?? '(none)'}\nTimeout: ${timeoutMs}ms`,
        risk: 'high',
        diffPreview: command,
        // Shell commands are arbitrary code: every command needs its own approval.
        allowAlways: false,
      },
      deniedMessage: 'Permission denied for terminal_exec.',
    };
  },
  async execute(args, _ctx, progress) {
    const command = asString(args.command);
    if (!command) return { ok: false, output: 'Command is required.' };

    const timeoutMs = asNumber(args.timeoutMs, 30000);
    // Re-resolve at execution time (the check above ran before the user's approval).
    let cwd: string | undefined;
    try {
      cwd = await resolveWorkingDirectory(asString(args.cwd));
    } catch (err) {
      return { ok: false, output: `terminal_exec blocked: ${err instanceof Error ? err.message : String(err)}` };
    }

    progress?.(`Executing: ${command}...`);

    try {
      const { exec } = await import('child_process');
      const result = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
        const child = exec(command, {
          cwd,
          shell: _ctx.shell,
          maxBuffer: 5 * 1024 * 1024,
          timeout: timeoutMs,
        }, (err, stdout, stderr) => {
          resolve({
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            code: err ? (err as { code?: number }).code ?? 1 : 0,
          });
        });
        _ctx.signal?.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
      });

      const stdout = stripVTControlCharacters(result.stdout);
      const stderr = stripVTControlCharacters(result.stderr);
      let out = '';
      if (stdout.trim()) out += `STDOUT:\n${truncate(stdout, 20_000)}\n`;
      if (stderr.trim()) out += `STDERR:\n${truncate(stderr, 10_000)}\n`;
      if (!stdout.trim()) out += 'STDOUT: (empty)\n';
      if (result.code !== 0 && !stderr.trim()) out += 'STDERR: (empty)\n';
      out += `Exit code: ${result.code}`;

      return {
        ok: result.code === 0,
        output: out,
        structured: { stdoutEmpty: !stdout.trim(), stderrEmpty: !stderr.trim() },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `terminal_exec failed: ${msg}` };
    }
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Tool: web_fetch
// ─────────────────────────────────────────────────────────────────────────────

const webFetchTool: AgentTool = {
  name: 'web_fetch',
  description: 'Fetch a URL and return its text content (HTML stripped, max 50KB).',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'HTTP(S) URL to fetch' },
      maxBytes: { type: 'number', default: 50000 },
    },
    required: ['url'],
  },
  // A fetched URL is both an SSRF vector and an exfiltration channel (data can be placed in
  // the query string), so every fetch is shown to the user in full and must be approved.
  requiresPermission: true,
  risk: 'medium',
  async permission(args) {
    const url = asString(args.url);
    if (!url) return { ok: false, output: 'URL is required.' };
    try {
      parseFetchUrl(url);
    } catch (err) {
      return { ok: false, output: `web_fetch blocked: ${err instanceof Error ? err.message : String(err)}` };
    }
    return {
      request: {
        tool: 'web_fetch',
        summary: `Fetch ${url.slice(0, 100)}`,
        detail: 'The agent will send an HTTP GET request to this URL. Only public http(s) hosts are allowed.',
        risk: 'medium',
        diffPreview: url,
        key: 'web_fetch',
      },
      deniedMessage: 'Permission denied for web_fetch.',
    };
  },
  async execute(args, _ctx, progress) {
    const url = asString(args.url);
    if (!url) return { ok: false, output: 'URL is required.' };

    progress?.(`Fetching ${url}...`);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    const onAbort = (): void => controller.abort();
    _ctx.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // Follow redirects manually so every hop is re-validated against the SSRF guard.
      let current = (await assertPublicHttpUrl(url)).toString();
      let res: Response | undefined;
      for (let hop = 0; hop <= MAX_FETCH_REDIRECTS; hop++) {
        res = await fetch(current, {
          headers: { 'User-Agent': 'AnythingLLM-VSCode-Agent/0.3' },
          redirect: 'manual',
          signal: controller.signal,
        });
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
          if (hop === MAX_FETCH_REDIRECTS) {
            return { ok: false, output: `web_fetch failed: more than ${MAX_FETCH_REDIRECTS} redirects.` };
          }
          await res.body?.cancel();
          current = (await assertPublicHttpUrl(new URL(res.headers.get('location') as string, current).toString())).toString();
          continue;
        }
        break;
      }
      if (!res) return { ok: false, output: 'web_fetch failed: no response.' };

      if (!res.ok) {
        await res.body?.cancel();
        return { ok: false, output: `HTTP ${res.status} ${res.statusText}` };
      }

      const text = await readBodyCapped(res, MAX_FETCH_BODY_BYTES);
      const maxBytes = clampNumber(asNumber(args.maxBytes, 50_000), 1, 200_000);

      // Strip HTML tags if response is HTML
      const contentType = res.headers.get('content-type') ?? '';
      let processed = text;
      if (contentType.includes('text/html')) {
        processed = stripHtml(text);
      }

      return {
        ok: true,
        output: `--- ${url} (${contentType || 'unknown'}) ---\n${truncate(processed, maxBytes)}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `web_fetch failed: ${msg}` };
    } finally {
      clearTimeout(timeout);
      _ctx.signal?.removeEventListener('abort', onAbort);
    }
  },
};

const MAX_FETCH_REDIRECTS = 5;
/** Hard cap on bytes read from a response body, whatever the server sends. */
const MAX_FETCH_BODY_BYTES = 1_000_000;

async function readBodyCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const remaining = maxBytes - received;
    chunks.push(value.length > remaining ? value.subarray(0, remaining) : value);
    received += Math.min(value.length, remaining);
    if (received >= maxBytes) {
      await reader.cancel();
      break;
    }
  }
  return Buffer.concat(chunks).toString('utf-8');
}

function stripHtml(html: string): string {
  return html
    // Remove scripts and styles
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    // Remove tags
    .replace(/<[^>]+>/g, ' ')
    // Decode entities
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    // Collapse whitespace
    .replace(/\s+/g, ' ')
    .trim();
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool: run_diagnostics
// ─────────────────────────────────────────────────────────────────────────────

const runDiagnosticsTool: AgentTool = {
  name: 'run_diagnostics',
  description: 'Get VS Code diagnostics (errors/warnings) for a file or the whole workspace.',
  parameters: {
    type: 'object',
    properties: {
      file: { type: 'string', description: 'Optional file path. If omitted, returns all workspace diagnostics.' },
      severity: { type: 'string', enum: ['error', 'warning', 'info', 'hint', 'all'], default: 'all' },
    },
  },
  risk: 'low',
  async execute(args, _ctx, _progress) {
    const file = asString(args.file);
    const severity = asString(args.severity, 'all');

    let targetUri: vscode.Uri | undefined;
    try {
      targetUri = file ? await resolveWorkspacePath(file) : undefined;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `Failed to get diagnostics for ${file}: ${msg}` };
    }

    // VS Code API:
    //   getDiagnostics() → [Uri, Diagnostic[]][]  (all workspace diagnostics)
    //   getDiagnostics(resource: Uri) → Diagnostic[]  (single file)
    const allDiag: Array<[vscode.Uri, vscode.Diagnostic[]]> = targetUri
      ? [[targetUri, vscode.languages.getDiagnostics(targetUri)]]
      : vscode.languages.getDiagnostics();

    const lines: string[] = [];
    let totalShown = 0;
    for (const [uri, diags] of allDiag) {
      if (diags.length === 0) continue;
      const relPath = vscode.workspace.asRelativePath(uri);
      for (const d of diags) {
        if (severity !== 'all' && vscode.DiagnosticSeverity[d.severity].toLowerCase() !== severity) continue;
        lines.push(`${relPath}:${d.range.start.line + 1}:${d.range.start.character + 1} [${vscode.DiagnosticSeverity[d.severity]}] ${d.message}`);
        totalShown++;
        if (totalShown >= 100) {
          lines.push('... (truncated at 100 diagnostics)');
          break;
        }
      }
      if (totalShown >= 100) break;
    }

    if (lines.length === 0) {
      return { ok: true, output: 'No diagnostics found.' };
    }

    return {
      ok: true,
      output: `Found ${totalShown} diagnostics:\n${lines.join('\n')}`,
    };
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Tool: git_status / git_diff
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Git runs with `core.fsmonitor` disabled, and diffs without external diff drivers or textconv,
 * because a repository's own config can otherwise make `git status`/`git diff` run programs.
 */
const GIT_SAFE_CONFIG = ['-c', 'core.fsmonitor=false'];

/** Build `git diff` arguments. `filePath` must already be resolved inside the workspace. */
export function buildGitDiffArgs(staged: boolean, filePath?: string): string[] {
  const argList = [...GIT_SAFE_CONFIG, 'diff', '--no-ext-diff', '--no-textconv'];
  if (staged) argList.push('--staged');
  if (filePath) argList.push('--', filePath);
  return argList;
}

async function runGit(args: string[], cwd?: string): Promise<{ ok: boolean; out: string; err: string; code: number }> {
  const { execFile } = await import('child_process');
  return new Promise((resolve) => {
    execFile('git', args, { cwd, maxBuffer: 5 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (err as { code?: number }).code ?? 1 : 0;
      resolve({ ok: code === 0, out: stdout ?? '', err: stderr ?? '', code });
    });
  });
}

const gitStatusTool: AgentTool = {
  name: 'git_status',
  description: 'Run `git status --porcelain` in the workspace root. Returns modified/untracked files.',
  parameters: { type: 'object', properties: {} },
  risk: 'low',
  async execute(_args, _ctx, _progress) {
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!cwd) return { ok: false, output: 'No workspace folder open.' };
    const r = await runGit([...GIT_SAFE_CONFIG, 'status', '--porcelain'], cwd);
    if (!r.ok) return { ok: false, output: `git status failed: ${r.err}` };
    const out = r.out.trim() || '(clean working tree)';
    return { ok: true, output: `git status:\n${out}` };
  },
};

const gitDiffTool: AgentTool = {
  name: 'git_diff',
  description: 'Run `git diff` to show uncommitted changes. Can be staged or unstaged.',
  parameters: {
    type: 'object',
    properties: {
      staged: { type: 'boolean', default: false, description: 'If true, run --staged' },
      file: { type: 'string', description: 'Optional file path inside the workspace to diff' },
    },
  },
  risk: 'low',
  async execute(args, _ctx, _progress) {
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!cwd) return { ok: false, output: 'No workspace folder open.' };
    let filePath: string | undefined;
    const rawFile = asString(args.file);
    if (rawFile) {
      try {
        filePath = (await resolveWorkspacePath(rawFile)).fsPath;
      } catch (err) {
        return { ok: false, output: `git diff failed: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    const r = await runGit(buildGitDiffArgs(Boolean(args.staged), filePath), cwd);
    if (!r.ok) return { ok: false, output: `git diff failed: ${r.err}` };
    const out = r.out.trim() || '(no changes)';
    return { ok: true, output: `git diff:\n${truncate(out, 50_000)}` };
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Tool: open_file
// ─────────────────────────────────────────────────────────────────────────────

const openFileTool: AgentTool = {
  name: 'open_file',
  description: 'Open a file in the VS Code editor (read-only is just opening; doesn\'t modify).',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      line: { type: 'number', description: 'Line to reveal (1-indexed)' },
      column: { type: 'number', description: 'Column to reveal (1-indexed)' },
    },
    required: ['path'],
  },
  risk: 'low',
  async execute(args, _ctx, progress) {
    const path = asString(args.path);
    if (!path) return { ok: false, output: 'Path is required.' };
    progress?.(`Opening ${path}...`);
    try {
      const uri = await resolveWorkspacePath(path);
      const line = asNumber(args.line, 1) - 1;
      const col = asNumber(args.column, 1) - 1;
      await vscode.window.showTextDocument(uri, {
        selection: new vscode.Range(line, col, line, col),
        preview: false,
      });
      return { ok: true, output: `Opened ${path} at line ${line + 1}` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `Failed to open ${path}: ${msg}` };
    }
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Tool: list_directory
// ─────────────────────────────────────────────────────────────────────────────

const listDirectoryTool: AgentTool = {
  name: 'list_directory',
  description: 'List files and directories in the given path. Returns names + sizes + types.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', default: '.', description: 'Relative or absolute path within workspace' },
      recursive: { type: 'boolean', default: false },
      maxEntries: { type: 'number', default: 200 },
    },
  },
  risk: 'low',
  async execute(args, _ctx, progress) {
    const relPath = asString(args.path, '.');
    const recursive = Boolean(args.recursive);
    const maxEntries = asNumber(args.maxEntries, 200);
    progress?.(`Listing ${relPath}...`);

    try {
      const targetUri = await resolveWorkspacePath(relPath);
      const entries = await vscode.workspace.fs.readDirectory(targetUri);

      const lines: string[] = [];
      let count = 0;
      for (const [name, type] of entries.sort((a, b) => a[0].localeCompare(b[0]))) {
        if (count >= maxEntries) {
          lines.push(`... (truncated at ${maxEntries} entries)`);
          break;
        }
        const isDir = type === vscode.FileType.Directory;
        lines.push(`${isDir ? '📁' : '📄'} ${name}${isDir ? '/' : ''}`);
        count++;

        if (recursive && isDir) {
          try {
            const sub = await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(targetUri, name));
            for (const [sname, stype] of sub.sort((a, b) => a[0].localeCompare(b[0]))) {
              if (count >= maxEntries) break;
              const sIsDir = stype === vscode.FileType.Directory;
              lines.push(`  ${sIsDir ? '📁' : '📄'} ${sname}${sIsDir ? '/' : ''}`);
              count++;
            }
          } catch {
            // skip
          }
        }
      }

      return {
        ok: true,
        output: `Contents of ${relPath} (${count} entries):\n${lines.join('\n')}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `list_directory failed: ${msg}` };
    }
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Tool: mcp_call
// ─────────────────────────────────────────────────────────────────────────────

const mcpCallTool: AgentTool = {
  name: 'mcp_call',
  description: 'Call a tool exposed by an MCP (Model Context Protocol) server.',
  parameters: {
    type: 'object',
    properties: {
      serverId: { type: 'string', description: 'MCP server identifier' },
      toolName: { type: 'string', description: 'Tool name exposed by the server' },
      args: { type: 'object', description: 'Arguments object for the tool', additionalProperties: true },
    },
    required: ['serverId', 'toolName', 'args'],
  },
  risk: 'medium',
  requiresPermission: true,
  async permission(args, ctx) {
    if (!ctx.mcpCall) {
      return { ok: false, output: 'MCP is not enabled or no MCP client is configured.' };
    }
    const serverId = asString(args.serverId);
    const toolName = asString(args.toolName);
    if (!serverId || !toolName) return { ok: false, output: 'serverId and toolName are required.' };
    // Reject unknown servers/tools before bothering the user with a prompt that cannot succeed.
    if (ctx.mcpHasTool && !ctx.mcpHasTool(serverId, toolName)) {
      return { ok: false, output: `MCP tool ${serverId}/${toolName} is not available. The server must be running and the tool name must be one it lists.` };
    }
    const toolArgs = JSON.stringify(args.args ?? {}, null, 2);
    return {
      request: {
        tool: 'mcp_call',
        summary: `Call MCP tool ${serverId}/${toolName}`,
        detail: `MCP servers run as local processes with your user's privileges.\nServer: ${serverId}\nTool: ${toolName}`,
        risk: 'medium',
        diffPreview: toolArgs,
        // Approval covers one server/tool pair, not every MCP tool.
        key: `mcp_call:${serverId}/${toolName}`,
      },
      deniedMessage: `Permission denied for mcp_call: ${serverId}/${toolName}`,
    };
  },
  async execute(args, ctx, progress) {
    if (!ctx.mcpCall) {
      return { ok: false, output: 'MCP is not enabled or no MCP client is configured.' };
    }
    const serverId = asString(args.serverId);
    const toolName = asString(args.toolName);
    const toolArgs = (args.args as Record<string, unknown>) ?? {};

    progress?.(`Calling MCP tool ${serverId}/${toolName}...`);
    try {
      const result = await ctx.mcpCall(serverId, toolName, toolArgs);
      return { ok: true, output: truncate(result, 30_000) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `MCP call failed: ${msg}` };
    }
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Tool: vector_search (AnythingLLM-specific, uses AnythingLLMClient)
// ─────────────────────────────────────────────────────────────────────────────

const vectorSearchTool: AgentTool = {
  name: 'vector_search',
  description: 'Search the active AnythingLLM workspace for documents relevant to the query. Returns ranked text chunks.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Natural-language query' },
      topN: { type: 'number', default: 6, description: 'Max results to return' },
    },
    required: ['query'],
  },
  risk: 'low',
  async execute(args, ctx, progress) {
    const query = asString(args.query);
    if (!query) return { ok: false, output: 'Query is required.' };
    const topN = asNumber(args.topN, 6);

    progress?.(`Searching workspace "${ctx.workspaceSlug}" for: ${query.slice(0, 60)}...`);

    try {
      const results: VectorSearchResult[] = await ctx.client.vectorSearch(ctx.workspaceSlug, query, topN);
      if (results.length === 0) {
        return { ok: true, output: 'No documents found.' };
      }

      const blocks = results.map((r, i) => {
        const score = (r.score * 100).toFixed(1);
        return `### Source ${i + 1}: ${r.document.name} (score: ${score}%)\n${r.text.slice(0, 1200)}`;
      });

      const sources = results.map((r) => ({
        title: r.document.name,
        source: r.document.id,
        text: r.text.slice(0, 300),
      }));

      return {
        ok: true,
        output: `Found ${results.length} documents:\n\n${blocks.join('\n\n')}`,
        sources,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isAnythingLLMError(err)) {
        return { ok: false, output: `Vector search API error: ${msg}` };
      }
      return { ok: false, output: `Vector search failed: ${msg}` };
    }
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Registry
// ─────────────────────────────────────────────────────────────────────────────

const ALL_TOOLS: AgentTool[] = [
  fileReadTool,
  fileWriteTool,
  grepSearchTool,
  findReferencesTool,
  terminalExecTool,
  webFetchTool,
  runDiagnosticsTool,
  gitStatusTool,
  gitDiffTool,
  openFileTool,
  listDirectoryTool,
  mcpCallTool,
  vectorSearchTool,
];

const TOOL_MAP = new Map<string, AgentTool>(ALL_TOOLS.map((t) => [t.name, t]));

export function getTool(name: string): AgentTool | undefined {
  return TOOL_MAP.get(name);
}

export function listTools(): AgentTool[] {
  return ALL_TOOLS;
}

export function validateToolArguments(name: string, args: Record<string, unknown>): string | undefined {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return `Invalid arguments for ${name}: expected a JSON object.`;
  }

  const tool = TOOL_MAP.get(name);
  if (!tool) {
    return `Unknown tool: ${name}`;
  }

  const properties = tool.parameters.properties as Record<string, { type?: unknown }> | undefined;
  const required = Array.isArray(tool.parameters.required) ? tool.parameters.required : [];

  for (const key of required) {
    if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(args, key)) {
      return `Invalid arguments for ${name}: required argument "${String(key)}" is missing.`;
    }

    const value = args[key];
    if (value === undefined || value === null) {
      return `Invalid arguments for ${name}: required argument "${key}" is missing.`;
    }

    const expectedType = properties?.[key]?.type;
    if (expectedType === 'string' && typeof value !== 'string') {
      return `Invalid arguments for ${name}: argument "${key}" must be a string.`;
    }
    if (expectedType === 'number' && typeof value !== 'number') {
      return `Invalid arguments for ${name}: argument "${key}" must be a number.`;
    }
    if (expectedType === 'object' && (typeof value !== 'object' || Array.isArray(value))) {
      return `Invalid arguments for ${name}: argument "${key}" must be an object.`;
    }
  }

  if (name === 'file_write') {
    if (typeof args.path !== 'string' || !args.path.trim()) {
      return 'Invalid arguments for file_write: "path" must be a non-empty string.';
    }
    if (typeof args.content !== 'string' || !args.content.trim()) {
      return 'Invalid arguments for file_write: "content" must be a non-empty string.';
    }
  }

  return undefined;
}

/**
 * Convert internal tool definitions to OpenAI-style native function calling format.
 */
export function toNativeToolDefinitions(filter?: string[]): NativeToolDefinition[] {
  return ALL_TOOLS
    .filter((t) => !filter || filter.includes(t.name))
    .map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
}

/**
 * Execute a tool by name with args.
 */
export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  progress?: ToolProgressFn
): Promise<ToolResult> {
  const tool = TOOL_MAP.get(name);
  if (!tool) {
    return { ok: false, output: `Unknown tool: ${name}` };
  }
  const validationError = validateToolArguments(name, args);
  if (validationError) {
    return { ok: false, output: validationError };
  }
  try {
    // Central permission gate: every tool flagged requiresPermission is prompted here, so a tool
    // can neither forget nor skip the prompt. Tools without a custom plan get a generic one.
    if (tool.requiresPermission) {
      const planned = tool.permission
        ? await tool.permission(args, ctx)
        : { request: { tool: name, summary: `Run ${name}`, risk: tool.risk ?? 'high', diffPreview: JSON.stringify(args, null, 2) } satisfies PermissionRequest };
      if (!('request' in planned)) return planned;
      const decision = await requestPermission(planned.request);
      if (decision.decision === 'deny') {
        return { ok: false, output: planned.deniedMessage ?? `Permission denied for ${name}.` };
      }
    }
    return await tool.execute(args, ctx, progress);
  } catch (err) {
    Logger.error(`Tool ${name} threw unexpectedly`, err);
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, output: `Tool ${name} crashed: ${msg}` };
  }
}
