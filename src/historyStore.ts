import * as vscode from 'vscode';
import { createHash, randomUUID } from 'crypto';
import { Logger } from './logger';
import type { ChatMessage, ChatSession } from './types';

/**
 * Chat history persistence under VS Code globalStorageUri.
 *
 * - One active session per workspace and AnythingLLM thread
 * - Auto-saves on every new message
 * - Legacy globalState histories are migrated before use
 * - Supports pin / bookmark
 * - Supports export to Markdown / JSON
 */

const STORAGE_KEY_PREFIX = 'anythingllmTng.chatHistory.';
const ACTIVE_SESSION_KEY_PREFIX = 'anythingllmTng.activeSession.';
const LEGACY_STORAGE_KEY_PREFIX = 'anythingllm.chatHistory.';
const LEGACY_ACTIVE_SESSION_KEY_PREFIX = 'anythingllm.activeSession.';
const MAX_SESSIONS_PER_WORKSPACE = 5;
const MAX_MESSAGES_PER_SESSION = 200;
const MAX_CONTEXT_MESSAGES = 10;

export class HistoryStore {
  private initialization: Promise<void> | undefined;
  private mutation: Promise<void> = Promise.resolve();

  constructor(private context: vscode.ExtensionContext) {}

  initialize(): Promise<void> {
    if (!this.initialization) {
      this.initialization = this.migrateLegacyHistories().catch((err: unknown) => {
        this.initialization = undefined;
        throw err;
      });
    }
    return this.initialization;
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutation.then(operation);
    this.mutation = result.then(() => undefined, () => undefined);
    return result;
  }

  private get historyDir(): vscode.Uri {
    return vscode.Uri.joinPath(this.context.globalStorageUri, 'history');
  }

  private historyUri(key: string): vscode.Uri {
    // Keep file names stable within this extension's own globalStorageUri.
    const fileKey = key.startsWith(STORAGE_KEY_PREFIX)
      ? LEGACY_STORAGE_KEY_PREFIX + key.slice(STORAGE_KEY_PREFIX.length)
      : key;
    const name = createHash('sha256').update(fileKey, 'utf8').digest('hex');
    return vscode.Uri.joinPath(this.historyDir, `${name}.json`);
  }

  private async readHistory(uri: vscode.Uri): Promise<ChatSession[] | undefined> {
    let data: Uint8Array;
    try {
      data = await vscode.workspace.fs.readFile(uri);
    } catch (err) {
      if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') return undefined;
      throw err;
    }
    const sessions: unknown = JSON.parse(Buffer.from(data).toString('utf8'));
    if (!Array.isArray(sessions)) throw new Error(`Invalid chat history file: ${uri.fsPath}`);
    return sessions as ChatSession[];
  }

  private async writeHistory(uri: vscode.Uri, sessions: ChatSession[], overwrite: boolean): Promise<void> {
    await vscode.workspace.fs.createDirectory(this.historyDir);
    const data = Buffer.from(JSON.stringify(sessions), 'utf8');
    const temp = vscode.Uri.joinPath(this.historyDir, `${randomUUID()}.tmp`);
    try {
      await vscode.workspace.fs.writeFile(temp, data);
      const written = await vscode.workspace.fs.readFile(temp);
      if (!Buffer.from(written).equals(data)) throw new Error(`Failed to verify chat history: ${uri.fsPath}`);
      await vscode.workspace.fs.rename(temp, uri, { overwrite });
    } catch (err) {
      try {
        await vscode.workspace.fs.delete(temp);
      } catch (cleanupErr) {
        if (!(cleanupErr instanceof vscode.FileSystemError && cleanupErr.code === 'FileNotFound')) {
          Logger.warn(`Failed to clean up temporary chat history: ${temp.fsPath}`, cleanupErr);
        }
      }
      throw err;
    }
    const saved = await vscode.workspace.fs.readFile(uri);
    if (!Buffer.from(saved).equals(data)) throw new Error(`Failed to verify chat history: ${uri.fsPath}`);
  }

  private async migrateLegacyHistories(): Promise<void> {
    const keys = this.context.globalState.keys();
    for (const key of keys.filter((item) =>
      item.startsWith(STORAGE_KEY_PREFIX) || item.startsWith(LEGACY_STORAGE_KEY_PREFIX)
    )) {
      const legacy = this.context.globalState.get<unknown>(key);
      if (!Array.isArray(legacy)) throw new Error(`Invalid legacy chat history: ${key}`);
      const suffix = key.startsWith(STORAGE_KEY_PREFIX)
        ? key.slice(STORAGE_KEY_PREFIX.length)
        : key.slice(LEGACY_STORAGE_KEY_PREFIX.length);
      const uri = this.historyUri(STORAGE_KEY_PREFIX + suffix);
      const existing = await this.readHistory(uri);
      if (existing !== undefined) {
        if (JSON.stringify(existing) !== JSON.stringify(legacy)) {
          throw new Error(`Cannot migrate ${key}: existing history differs from legacy data.`);
        }
      } else {
        await this.writeHistory(uri, legacy as ChatSession[], false);
      }
      await this.context.globalState.update(key, undefined);
    }
    for (const key of keys.filter((item) => item.startsWith(LEGACY_ACTIVE_SESSION_KEY_PREFIX))) {
      const legacy = this.context.globalState.get<unknown>(key);
      if (typeof legacy !== 'string') throw new Error(`Invalid legacy active session: ${key}`);
      const newKey = ACTIVE_SESSION_KEY_PREFIX + key.slice(LEGACY_ACTIVE_SESSION_KEY_PREFIX.length);
      const existing = this.context.globalState.get<unknown>(newKey);
      if (existing !== undefined && existing !== legacy) {
        throw new Error(`Cannot migrate ${key}: existing active session differs.`);
      }
      if (existing === undefined) await this.context.globalState.update(newKey, legacy);
      if (this.context.globalState.get<unknown>(newKey) !== legacy) {
        throw new Error(`Failed to verify active session migration: ${key}`);
      }
      await this.context.globalState.update(key, undefined);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Session management
  // ─────────────────────────────────────────────────────────────────────────────

  private threadSuffix(threadSlug: string): string {
    return threadSlug === 'default' ? '' : `.${encodeURIComponent(threadSlug)}`;
  }

  private sessionKey(workspaceSlug: string, threadSlug: string): string {
    return `${STORAGE_KEY_PREFIX}${workspaceSlug}${this.threadSuffix(threadSlug)}`;
  }

  private activeKey(workspaceSlug: string, threadSlug: string): string {
    return `${ACTIVE_SESSION_KEY_PREFIX}${workspaceSlug}${this.threadSuffix(threadSlug)}`;
  }

  /**
   * Get or create active session for a workspace.
   */
  async getOrCreateSession(workspaceSlug: string, threadSlug = 'default'): Promise<ChatSession> {
    return this.mutate(() => this.getOrCreateSessionUnlocked(workspaceSlug, threadSlug));
  }

  private async getOrCreateSessionUnlocked(workspaceSlug: string, threadSlug: string): Promise<ChatSession> {
    await this.initialize();
    const activeId = this.context.globalState.get<string | undefined>(this.activeKey(workspaceSlug, threadSlug));
    const sessions = await this.listSessions(workspaceSlug, threadSlug);

    if (activeId) {
      const existing = sessions.find((s) => s.id === activeId);
      if (existing) return existing;
    }

    // Create new session
    const session: ChatSession = {
      id: this.generateId(),
      workspaceSlug,
      threadSlug,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      title: 'New Chat',
      messages: [],
    };
    sessions.unshift(session);
    await this.saveSessions(workspaceSlug, threadSlug, sessions);
    await this.setActiveSession(workspaceSlug, session.id, threadSlug);
    return session;
  }

  /**
   * Start a brand new session (clearing active).
   */
  async newSession(workspaceSlug: string, threadSlug = 'default'): Promise<ChatSession> {
    return this.mutate(async () => {
      const session: ChatSession = {
        id: this.generateId(),
        workspaceSlug,
        threadSlug,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        title: 'New Chat',
        messages: [],
      };
      const sessions = await this.listSessions(workspaceSlug, threadSlug);
      sessions.unshift(session);
      const trimmed = sessions.slice(0, MAX_SESSIONS_PER_WORKSPACE);
      await this.saveSessions(workspaceSlug, threadSlug, trimmed);
      await this.setActiveSession(workspaceSlug, session.id, threadSlug);
      return session;
    });
  }

  async listSessions(workspaceSlug: string, threadSlug = 'default'): Promise<ChatSession[]> {
    await this.initialize();
    return (await this.readHistory(this.historyUri(this.sessionKey(workspaceSlug, threadSlug)))) ?? [];
  }

  async setActiveSession(workspaceSlug: string, sessionId: string, threadSlug = 'default'): Promise<void> {
    await this.context.globalState.update(this.activeKey(workspaceSlug, threadSlug), sessionId);
  }

  private async saveSessions(workspaceSlug: string, threadSlug: string, sessions: ChatSession[]): Promise<void> {
    await this.initialize();
    await this.writeHistory(this.historyUri(this.sessionKey(workspaceSlug, threadSlug)), sessions, true);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Message management
  // ─────────────────────────────────────────────────────────────────────────────

  async addMessage(workspaceSlug: string, message: ChatMessage, threadSlug = 'default'): Promise<void> {
    return this.mutate(async () => {
      const session = await this.getOrCreateSessionUnlocked(workspaceSlug, threadSlug);
      session.messages.push(message);
      session.updatedAt = Date.now();

      // Auto-title from first user message
      if (session.title === 'New Chat' && message.role === 'user') {
        session.title = message.content.slice(0, 60) + (message.content.length > 60 ? '...' : '');
      }

      // Trim if exceeds max
      if (session.messages.length > MAX_MESSAGES_PER_SESSION) {
        session.messages = session.messages.slice(-MAX_MESSAGES_PER_SESSION);
      }

      const sessions = await this.listSessions(workspaceSlug, threadSlug);
      const idx = sessions.findIndex((s) => s.id === session.id);
      if (idx >= 0) {
        sessions[idx] = session;
        await this.saveSessions(workspaceSlug, threadSlug, sessions);
      }
    });
  }

  async updateMessage(
    workspaceSlug: string,
    messageId: string,
    patch: Partial<ChatMessage>,
    threadSlug = 'default'
  ): Promise<void> {
    return this.mutate(async () => {
      const session = await this.getOrCreateSessionUnlocked(workspaceSlug, threadSlug);
      const idx = session.messages.findIndex((m) => m.id === messageId);
      if (idx >= 0) {
        session.messages[idx] = { ...session.messages[idx], ...patch };
        const sessions = await this.listSessions(workspaceSlug, threadSlug);
        const sIdx = sessions.findIndex((s) => s.id === session.id);
        if (sIdx >= 0) {
          sessions[sIdx] = session;
          await this.saveSessions(workspaceSlug, threadSlug, sessions);
        }
      }
    });
  }

  async togglePin(workspaceSlug: string, messageId: string, threadSlug = 'default'): Promise<boolean> {
    return this.mutate(async () => {
      const session = await this.getOrCreateSessionUnlocked(workspaceSlug, threadSlug);
      const msg = session.messages.find((m) => m.id === messageId);
      if (!msg) return false;
      msg.pinned = !msg.pinned;
      const sessions = await this.listSessions(workspaceSlug, threadSlug);
      const idx = sessions.findIndex((s) => s.id === session.id);
      if (idx >= 0) {
        sessions[idx] = session;
        await this.saveSessions(workspaceSlug, threadSlug, sessions);
      }
      return !!msg.pinned;
    });
  }

  async clearSession(workspaceSlug: string, threadSlug = 'default'): Promise<void> {
    return this.mutate(async () => {
      const session = await this.getOrCreateSessionUnlocked(workspaceSlug, threadSlug);
      // Keep bookmarks visible without replaying their pre-reset content.
      session.messages = session.messages
        .filter((m) => m.pinned)
        .map((m) => ({ ...m, excludeFromContext: true }));
      const sessions = await this.listSessions(workspaceSlug, threadSlug);
      const idx = sessions.findIndex((s) => s.id === session.id);
      if (idx >= 0) {
        sessions[idx] = session;
        await this.saveSessions(workspaceSlug, threadSlug, sessions);
      }
    });
  }

  /**
   * Get the most recent N messages eligible for local context.
   * Excludes system messages and only returns those with content.
   */
  async getMultiTurnContext(
    workspaceSlug: string,
    n: number = MAX_CONTEXT_MESSAGES,
    threadSlug = 'default'
  ): Promise<ChatMessage[]> {
    const session = await this.getOrCreateSession(workspaceSlug, threadSlug);
    return session.messages
      .filter((m) => !m.excludeFromContext && m.role !== 'system' && (m.content || m.toolCalls))
      .slice(-n);
  }

  /**
   * Get full session including pinned messages.
   */
  async getSession(workspaceSlug: string, threadSlug = 'default'): Promise<ChatSession | undefined> {
    const sessions = await this.listSessions(workspaceSlug, threadSlug);
    const activeId = this.context.globalState.get<string | undefined>(this.activeKey(workspaceSlug, threadSlug));
    return sessions.find((s) => s.id === activeId);
  }

  async importServerHistoryIfMissing(workspaceSlug: string, threadSlug: string, messages: ChatMessage[]): Promise<boolean> {
    if (!messages.length) return false;
    return this.mutate(async () => {
      if ((await this.listSessions(workspaceSlug, threadSlug)).length) return false;
      const session: ChatSession = {
        id: this.generateId(),
        workspaceSlug,
        threadSlug,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        title: 'Imported server history',
        messages: messages.slice(-MAX_MESSAGES_PER_SESSION),
      };
      await this.saveSessions(workspaceSlug, threadSlug, [session]);
      await this.setActiveSession(workspaceSlug, session.id, threadSlug);
      return true;
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Export
  // ─────────────────────────────────────────────────────────────────────────────

  async exportToMarkdown(workspaceSlug: string, threadSlug = 'default'): Promise<string> {
    const session = await this.getSession(workspaceSlug, threadSlug);
    if (!session) return '_(no session)_';

    const lines: string[] = [];
    lines.push(`# AnythingLLM Chat Export`);
    lines.push('');
    lines.push(`**Workspace:** ${workspaceSlug}  `);
    if (threadSlug !== 'default') lines.push(`**Thread:** ${threadSlug}  `);
    lines.push(`**Session:** ${session.title}  `);
    lines.push(`**Created:** ${new Date(session.createdAt).toLocaleString('en-US')}  `);
    lines.push(`**Messages:** ${session.messages.length}  `);
    lines.push('');
    lines.push('---');
    lines.push('');

    for (const msg of session.messages) {
      const time = new Date(msg.timestamp).toLocaleString('en-US');
      const role = msg.role === 'user' ? '🧑 User' : msg.role === 'assistant' ? '⚡ AnythingLLM' : msg.role;
      const pin = msg.pinned ? ' 📌' : '';
      const cmd = msg.command ? `  /${msg.command}` : '';
      lines.push(`## ${role}${cmd}${pin}`);
      lines.push(`_${time}_`);
      lines.push('');
      if (msg.reasoning) {
        lines.push('<details><summary>💭 Reasoning</summary>');
        lines.push('');
        lines.push('```');
        lines.push(msg.reasoning);
        lines.push('```');
        lines.push('');
        lines.push('</details>');
        lines.push('');
      }
      lines.push(msg.content);
      if (msg.sources && msg.sources.length > 0) {
        lines.push('');
        lines.push('**📚 Sources:**');
        for (const s of msg.sources) {
          lines.push(`- ${s.title ?? s.source}`);
        }
      }
      lines.push('');
      lines.push('---');
      lines.push('');
    }

    return lines.join('\n');
  }

  async exportToJson(workspaceSlug: string, threadSlug = 'default'): Promise<string> {
    const session = await this.getSession(workspaceSlug, threadSlug);
    return JSON.stringify(session ?? {}, null, 2);
  }

  /**
   * Save export to file in workspace.
   */
  async exportToFile(
    workspaceSlug: string,
    format: 'md' | 'json',
    threadSlug = 'default'
  ): Promise<vscode.Uri | undefined> {
    const content = format === 'md'
      ? await this.exportToMarkdown(workspaceSlug, threadSlug)
      : await this.exportToJson(workspaceSlug, threadSlug);

    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const threadPart = threadSlug === 'default' ? '' : `-${threadSlug}`;
    const filename = `anythingllm-chat-${workspaceSlug}${threadPart}-${ts}.${format}`;
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(filename),
      filters: { [format === 'md' ? 'Markdown' : 'JSON']: [format] },
    });
    if (!uri) return undefined;

    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf-8'));
    Logger.info(`Chat exported to ${uri.fsPath}`);
    return uri;
  }

  private generateId(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

/**
 * Generate a new unique message ID.
 */
export function newMessageId(): string {
  return `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
