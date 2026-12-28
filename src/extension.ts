import * as vscode from 'vscode';
import { AnythingLLMClient } from './anythingllmClient';
import { createLanguageModelTools } from './languageModelTools';
import { ChatPanelProvider } from './chatPanel';
import { Logger } from './logger';
import { registerCommands } from './commands';
import { SecretStore } from './secretStore';
import { StateManager } from './state';
import { StatusBar } from './statusBar';
import { resetPermissions } from './agentPermissions';
import {
  WorkspaceTreeDataProvider,
  ThreadTreeDataProvider,
} from './treeViews';
import { Config } from './config';
import { HistoryStore } from './historyStore';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  Logger.init(context);
  Logger.info(`Activating AnythingLLM extension v${context.extension.packageJSON?.version}`);

  const historyStore = new HistoryStore(context);
  try {
    await historyStore.initialize();
  } catch (err) {
    Logger.error('Failed to migrate chat history', err);
    const message = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`AnythingLLM could not migrate chat history: ${message}. Legacy data was retained.`);
    throw err;
  }

  // ─── Init core services ────────────────────────────────────────────────
  const secrets = new SecretStore(context);
  const client = new AnythingLLMClient(async () => secrets.requireApiKey());

  // ─── Tree views ────────────────────────────────────────────────────────
  const workspaceTreeProvider = new WorkspaceTreeDataProvider(client);
  const threadTreeProvider = new ThreadTreeDataProvider(client);

  const workspaceView = vscode.window.createTreeView('anythingllmTng.workspaces', {
    treeDataProvider: workspaceTreeProvider,
    showCollapseAll: false,
  });
  context.subscriptions.push(workspaceView);

  const threadView = vscode.window.createTreeView('anythingllmTng.threads', {
    treeDataProvider: threadTreeProvider,
    showCollapseAll: false,
  });
  context.subscriptions.push(threadView);

  if (vscode.lm?.registerTool) {
    for (const { name, tool } of createLanguageModelTools(client)) {
      context.subscriptions.push(vscode.lm.registerTool(name, tool));
    }
  } else {
    Logger.warn('VS Code 1.95 or newer is required for AnythingLLM language model tools.');
  }

  const chatPanel = ChatPanelProvider.getInstance(context, client, secrets, historyStore);

  // ─── Commands ──────────────────────────────────────────────────────────
  registerCommands(
    context,
    client,
    secrets,
    workspaceTreeProvider,
    threadTreeProvider,
    chatPanel
  );

  // ─── Chat Panel (Webview) ──────────────────────────────────────────────
  let revealingThread = false;
  let selectionSync: Promise<void> = Promise.resolve();
  const syncThreadSelection = () => {
    selectionSync = selectionSync.then(async () => {
      if (!threadView.visible) return;
      const workspaceSlug = StateManager.instance.activeWorkspaceSlug;
      const threadSlug = StateManager.instance.getActiveThreadSlug(workspaceSlug);
      if (!workspaceSlug || threadView.selection.some((item) => item.workspaceSlug === workspaceSlug && item.slug === threadSlug)) return;
      const items = await threadTreeProvider.getChildren();
      if (!threadView.visible || workspaceSlug !== StateManager.instance.activeWorkspaceSlug ||
          threadSlug !== StateManager.instance.getActiveThreadSlug(workspaceSlug)) return;
      const item = items.find((candidate) => candidate.slug === threadSlug);
      if (!item) return;
      revealingThread = true;
      try {
        await threadView.reveal(item, { select: true, focus: false });
      } finally {
        revealingThread = false;
      }
    }).catch((err: unknown) => Logger.warn('Failed to synchronize thread selection', err));
  };
  context.subscriptions.push(
    threadView.onDidChangeSelection(({ selection }) => {
      const thread = selection[0];
      if (thread && !revealingThread &&
          thread.workspaceSlug === StateManager.instance.activeWorkspaceSlug &&
          thread.slug !== StateManager.instance.getActiveThreadSlug(thread.workspaceSlug)) {
        void chatPanel.activateThread(thread.workspaceSlug, thread.slug).then((activated) => {
          if (!activated) syncThreadSelection();
        }).catch((err: unknown) => Logger.warn('Failed to activate thread', err));
      }
    })
  );
  context.subscriptions.push(threadView.onDidChangeVisibility(({ visible }) => {
    if (visible) syncThreadSelection();
  }));
  syncThreadSelection();
  context.subscriptions.push(
    vscode.commands.registerCommand('anythingllmTng.openChatPanel', () => {
      chatPanel.show();
    })
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('anythingllmTng.clearChat', () => {
      chatPanel.show();
    })
  );

  // ─── Tier 3 Agent commands ────────────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('anythingllmTng.runAgent', async () => {
      chatPanel.show();
      const goal = await vscode.window.showInputBox({
        prompt: 'Goal for the Agent',
        placeHolder: 'e.g. Find documents about the leave policy and summarize the key points',
        ignoreFocusOut: true,
      });
      if (!goal) return;
      vscode.window.showInformationMessage(
        `🤖 Agent: type the following goal in the Chat Panel and press Enter:\n"${goal}"`
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('anythingllmTng.toggleAgentMode', () => {
      const current = vscode.workspace
        .getConfiguration('anythingllmTng')
        .get<boolean>('agentMode', false);
      vscode.workspace
        .getConfiguration('anythingllmTng')
        .update('agentMode', !current, vscode.ConfigurationTarget.Global);
      vscode.window.showInformationMessage(
        `🤖 Agent mode: ${!current ? 'ON' : 'OFF'}`
      );
      chatPanel.show();
    })
  );

  // ─── v0.3.0 new commands ───────────────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('anythingllmTng.exportChat', () => {
      chatPanel.show();
      // User uses the export button in chat panel
      vscode.window.showInformationMessage('Click the 💾 button in the Chat Panel header to export.');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('anythingllmTng.showHistory', () => {
      chatPanel.show();
      vscode.window.showInformationMessage('Click the 📜 button in the Chat Panel header to view history.');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('anythingllmTng.workspaceDocuments', () => {
      chatPanel.show();
      vscode.window.showInformationMessage('Click the 🗂️ button in the Chat Panel header to manage documents.');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('anythingllmTng.showAgentRuns', async () => {
      // Use AgentRunHistory's picker directly via chatPanel (we don't have direct ref, so use command)
      // Actually we need to expose this — for now, just open chat panel and hint
      chatPanel.show();
      vscode.window.showInformationMessage('Open Settings → "Agent & MCP" tab to view agent run history.');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('anythingllmTng.resetPermissions', () => {
      resetPermissions();
      vscode.window.showInformationMessage('🤖 Agent tool permissions have been reset.');
    })
  );

  // ─── Status bar ────────────────────────────────────────────────────────
  const showStatusBar = Config.section.get<boolean>('showStatusBar', true);
  if (showStatusBar) {
    const statusBar = new StatusBar();
    context.subscriptions.push(statusBar);

    // Wire up token tracker updates
    const tokenTracker = chatPanel.getTokenTracker();
    const updateStatusBar = () => {
      const stats = tokenTracker.getStats();
      statusBar.setTodayTokens(stats.todayTokens);
    };
    setInterval(updateStatusBar, 30_000); // refresh every 30s

    // Wire up agent mode + streaming state to status bar
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('anythingllmTng.agentMode')) {
          statusBar.setAgentMode(Config.section.get<boolean>('agentMode', false));
        }
      })
    );
    statusBar.setAgentMode(Config.section.get<boolean>('agentMode', false));
  }

  // ─── Auto-start MCP servers ───────────────────────────────────────────
  const autoStartMcp = Config.section.get<boolean>('autoStartMcp', true);
  if (autoStartMcp) {
    const mcpClient = chatPanel.getMcpClient();
    mcpClient.startAll().catch((err) => {
      Logger.warn('Failed to auto-start MCP servers', err);
    });
    context.subscriptions.push({ dispose: () => mcpClient.stopAll() });
  }

  // ─── Welcome message on first activation ───────────────────────────────
  context.subscriptions.push(
    StateManager.instance.onDidChangeWorkspace((slug) => {
      Logger.info(`Active workspace changed: ${slug}`);
      threadTreeProvider.refresh();
      syncThreadSelection();
    })
  );
  context.subscriptions.push(
    StateManager.instance.onDidChangeThread(() => {
      threadTreeProvider.refresh();
      syncThreadSelection();
    })
  );

  // ─── Auto-load workspace list if API key already present ───────────────
  secrets.hasApiKey().then((has) => {
    if (has) {
      workspaceTreeProvider.refresh();
      Logger.info('API key detected, auto-loading workspaces');
    } else {
      Logger.info('No API key configured yet. User must set via command.');
      // Show walkthrough on first launch
      vscode.window
        .showInformationMessage(
          'AnythingLLM TNG: Welcome! Set your API key to start using the extension.',
          'Set API Key',
          'Take Tour'
        )
        .then((a) => {
          if (a === 'Set API Key') {
            vscode.commands.executeCommand('anythingllmTng.setApiKey');
          } else if (a === 'Take Tour') {
            vscode.commands.executeCommand(
              'workbench.action.openWalkthrough',
              'nbs-computers.anythingllm-tng#anythingllmTng.welcome'
            );
          }
        });
    }
  });

  Logger.info('AnythingLLM extension activated (v0.3.0)');
}

export function deactivate(): void {
  Logger.info('AnythingLLM extension deactivated');
}
