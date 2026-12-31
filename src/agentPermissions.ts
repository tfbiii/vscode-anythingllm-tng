import * as vscode from 'vscode';
import { Logger } from './logger';

/**
 * Permission gate for destructive agent tools.
 *
 * Enforced centrally by `executeTool` (agentTools.ts) for every tool flagged
 * `requiresPermission`: file_write, terminal_exec, mcp_call, web_fetch.
 *
 * The user can: Allow once / Always allow in this session / Deny.
 */

export type PermissionDecision = 'allow' | 'always_allow' | 'deny';

export interface PermissionRequest {
  tool: string;
  summary: string;
  detail?: string;
  risk: 'low' | 'medium' | 'high';
  /** Diff preview (or the exact command/URL/arguments) shown to the user before approval */
  diffPreview?: string;
  /**
   * Key used for "Always allow this session". Defaults to `tool`. Use a narrower key
   * (for example `mcp_call:server/tool`) so one approval does not cover unrelated actions.
   */
  key?: string;
  /** When false, "Always allow" is not offered and any cached approval is ignored. Default: true. */
  allowAlways?: boolean;
}

export interface PermissionResult {
  decision: PermissionDecision;
  tool: string;
}

const ALWAYS_ALLOW = new Set<string>();

/** Characters of the preview shown inline in the QuickPick; the full text is always viewable. */
const INLINE_PREVIEW_LIMIT = 200;

function permissionKey(req: PermissionRequest): string {
  return req.key ?? req.tool;
}

/**
 * Check whether a permission key has already been permanently allowed for this session.
 */
export function isAlwaysAllowed(key: string): boolean {
  return ALWAYS_ALLOW.has(key);
}

/**
 * Reset the permission cache (e.g. when the user clicks "Reset permissions" in settings).
 */
export function resetPermissions(): void {
  ALWAYS_ALLOW.clear();
  Logger.info('Agent permissions reset.');
}

/** The complete, untruncated text of a request, for the "View full details" action. */
export function describePermissionRequest(req: PermissionRequest): string {
  return [
    `Tool: ${req.tool}`,
    `Risk: ${req.risk}`,
    `Summary: ${req.summary}`,
    req.detail ? `Details:\n${req.detail}` : '',
    req.diffPreview ? `Full content:\n${req.diffPreview}` : '',
  ].filter(Boolean).join('\n\n');
}

/** One-line inline preview that says explicitly when content is hidden. */
export function inlinePermissionPreview(preview: string): string {
  const flat = preview.replace(/\s*\n\s*/g, ' \u23CE ');
  if (flat.length <= INLINE_PREVIEW_LIMIT) return flat;
  return `${flat.slice(0, INLINE_PREVIEW_LIMIT)} \u2026 [${flat.length - INLINE_PREVIEW_LIMIT} more characters hidden - choose "View full details"]`;
}

async function showFullDetails(req: PermissionRequest): Promise<void> {
  const doc = await vscode.workspace.openTextDocument({ content: describePermissionRequest(req), language: 'plaintext' });
  await vscode.window.showTextDocument(doc, { preview: true });
}

/**
 * Ask the user for permission via a VS Code QuickPick.
 * Called from the extension host (not the webview).
 */
export async function requestPermission(
  req: PermissionRequest
): Promise<PermissionResult> {
  const key = permissionKey(req);
  const allowAlways = req.allowAlways !== false;

  // Fast path: already allowed
  if (allowAlways && isAlwaysAllowed(key)) {
    return { decision: 'allow', tool: req.tool };
  }

  const riskIcon = req.risk === 'high' ? '🔴' : req.risk === 'medium' ? '🟡' : '🟢';
  const items: Array<vscode.QuickPickItem & { decision: PermissionDecision | 'view' }> = [
    {
      label: `${riskIcon} Allow once`,
      description: 'Run only this one time',
      decision: 'allow',
    },
  ];
  if (allowAlways) {
    items.push({
      label: `✓ Always allow ${key} this session`,
      description: 'Do not ask again for this session',
      decision: 'always_allow',
    });
  }
  items.push({
    label: `✗ Deny`,
    description: 'Cancel this tool execution',
    decision: 'deny',
  });

  // Show an inline preview, but never let it hide content silently.
  const preview = req.diffPreview ?? '';
  if (preview) {
    items[0].detail = inlinePermissionPreview(preview);
  }
  if (req.detail || preview.length > INLINE_PREVIEW_LIMIT || preview.includes('\n')) {
    items.splice(items.length - 1, 0, {
      label: '$(eye) View full details',
      description: 'Open the complete request in an editor, then choose again',
      decision: 'view',
    });
  }

  if (!vscode.window.state.focused) {
    void vscode.window.showWarningMessage(`AnythingLLM Agent is waiting for permission to use ${req.tool}.`);
  }

  let decision: PermissionDecision = 'deny';
  for (;;) {
    const picked = await vscode.window.showQuickPick(items, {
      title: `🤖 Agent Permission: ${req.tool}`,
      placeHolder: req.summary,
      ignoreFocusOut: true,
    });
    if (picked?.decision === 'view') {
      await showFullDetails(req);
      continue;
    }
    decision = (picked?.decision as PermissionDecision | undefined) ?? 'deny';
    break;
  }

  // Never honour "always allow" for requests that did not offer it.
  if (decision === 'always_allow' && !allowAlways) {
    decision = 'allow';
  }

  if (decision === 'always_allow') {
    ALWAYS_ALLOW.add(key);
    Logger.info(`Permission: ${key} set to always-allow for session.`);
  }

  return { decision, tool: req.tool };
}
