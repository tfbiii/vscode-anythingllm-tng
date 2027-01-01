# AnythingLLM TNG by NBS

AnythingLLM TNG by NBS is a standalone Visual Studio Code extension for AI Chat & AI Agent, tightly integrated with your own [AnythingLLM](https://github.com/Mintplex-Labs/anything-llm) instance. Run RAG (Retrieval-Augmented Generation) over your private documents, upload files straight from the editor, and chat with AnythingLLM workspaces — all without leaving VS Code.

## ✨ Features

### 💬 Chat Panel v2 (Webview UI)
A custom webview-based chat with a **WhatsApp-style** layout — user messages on the right, AI on the left:
- **Bubble layout**: user messages on the right (accent bubble), AI answers on the left (subtle bubble)
- Workspace and thread selector dropdowns
- Slash command palette: Ask / Summarize / Explain / Search / Upload / **Agent**
- Streaming responses with a typing cursor animation
- Collapsible citations with source documents
- Per-code-block actions: **Copy**, **Insert at Cursor**, **Apply as Diff**
- Follow-up suggestion buttons
- Progress indicator while a request is in-flight
- Cancel button to abort streaming
- Full Markdown rendering (headings, tables, code, blockquotes, lists, links)

### 💭 Collapsible `<think>` Blocks
When the underlying model emits a reasoning trace (e.g. `<think>...</think>` tags or any chain-of-thought output), the panel renders it as a **collapsible section**:
- Collapsed by default (configurable via `anythingllmTng.thinkBlocksCollapsed`)
- Click the **💭 Thinking process** header to expand and inspect the model's reasoning
- The reasoning stream is captured live, so you can expand mid-response and watch it grow

### ⚙️ Comprehensive Settings Modal
Click the ⚙️ button in the panel header to open settings with **7 tabs**:
- **General** — default workspace, chat mode (chat/query), show citations, agent mode
- **API** — base URL, API key (SecretStorage), test connection, timeout, retries
- **Theme** — auto / dark / light + accent color (blue / purple / green / orange / pink) with live preview
- **Agent & MCP** — planner strategy, max iterations, workspace chat history, tool permissions, agent run history, MCP server management
- **Tokens** — token & cost stats, budget warning, reset
- **Advanced** — telemetry toggle, `<think>` collapse, status bar, danger zone (clear API key)
- **About** — extension version, license attribution, and project links

### 🤖 Tier 3 — Agentic Mode
An autonomous AI Agent for complex goals. Instead of chatting directly, the agent will:
1. **Build a plan** based on the configured planner strategy
2. **Execute tool calls** in a ReAct (Reason → Act → Observe) loop
3. **Synthesize a final answer** when the goal is satisfied or the iteration budget is reached

**Planner strategies** (configurable via `anythingllmTng.agentPlanner`):
- `react` — ReAct loop, the most flexible (default)
- `heuristic` — fast pattern-match intent detection
- `llm` — ask the LLM to produce a JSON plan
- `native` — send tool definitions with stream-chat and process returned tool calls

**Built-in tools (13)**:
| Tool | Description |
|---|---|
| `vector_search` | Semantic search over AnythingLLM workspace documents |
| `file_read` | Read a file from the VS Code workspace |
| `file_write` | Create or overwrite a file (requires approval) |
| `grep_search` | Regex search using ripgrep (patterns are never parsed as ripgrep options) |
| `find_references` | Find symbol references in the active project |
| `terminal_exec` | Run a shell command in the workspace root or a workspace subdirectory (requires approval for every command) |
| `web_fetch` | Fetch a public http(s) URL and return text content (requires approval; private addresses blocked) |
| `run_diagnostics` | Pull VS Code diagnostics (errors / warnings) |
| `git_status` | Show working tree status |
| `git_diff` | Show unstaged or staged diff |
| `open_file` | Open a file in the editor |
| `list_directory` | List entries in a directory |
| `mcp_call` | Invoke a tool from an external MCP server (requires approval) |

**Tool permission gate**: `file_write`, `terminal_exec`, `mcp_call`, and `web_fetch` require explicit user confirmation. The gate is enforced centrally for every tool flagged `requiresPermission`, so an individual tool cannot skip it. Users can **Allow once**, **Always allow this session**, or **Deny**; run `AnythingLLM TNG: Reset Agent Tool Permissions` to clear approvals.

- **Always allow is deliberately narrow.** `terminal_exec` never offers it: each shell command needs its own approval. `mcp_call` approvals cover one `server/tool` pair, not every MCP tool. `file_write` to `.vscode/` or `.git/` (which can change editor or git behaviour) never offers it either.
- **Nothing is hidden in the prompt.** The prompt shows an inline preview that states how many characters are hidden. Choose **View full details** to open the complete command, URL, MCP arguments, or diff in an editor before deciding.
- **`web_fetch` is guarded against SSRF.** Only `http`/`https` URLs without embedded credentials are accepted. Localhost, private, link-local (including cloud metadata `169.254.169.254`), carrier-grade NAT, and other reserved addresses are blocked, for IP literals and for every address a hostname resolves to. Redirects are followed manually (max 5) and re-checked at each hop, and at most 1 MB of the response body is read. DNS rebinding between the check and the connection is a residual risk, which is why approval is also required. Fetching local or intranet pages is not supported.
- **File reads are bounded.** `file_read` reads only the requested prefix (at most 1,000,000 bytes, whatever `maxBytes` the model asks for) instead of loading the whole file.

When VS Code is unfocused, permission requests and agent completion, stopping, or failure generate VS Code notifications. Permission prompts still appear regardless of focus.

Workspace file tools accept relative paths or absolute paths inside the first workspace folder, including case-insensitive Windows paths. Paths outside that folder and paths traversing symbolic links are rejected. This applies to `terminal_exec` `cwd` (which must be an existing workspace directory) and `git_diff` `file` as well. Git commands run with `core.fsmonitor` disabled, and diffs without external diff drivers or textconv, so a repository's own config cannot make them run programs.

**Loop protection**:
- Successful read-only repeats (`list_directory`, `file_read`, `grep_search`) are observed but skipped after the first result.
- Successful identical `terminal_exec` commands are skipped until a successful `file_write` changes workspace state.
- PowerShell wrapper variants (`powershell` / `powershell.exe` / `pwsh`, profile and execution-policy switches, and equivalent `-File` path spellings) are treated as repeats of an already successful command.
- Invalid JSON tool arguments receive parser details and guidance to escape backslashes and inner quotes. Three consecutive malformed arguments or blocked calls from repeat-success, repeat-failure, or command-prefix guards terminate early with a `loop_detected` / partial-progress result. Failed read-only calls can be retried after a mutating tool executes.
- Silent terminal commands are explicit: success shows `STDOUT: (empty)\nExit code: 0`; silent failures show `STDOUT: (empty)\nSTDERR: (empty)\nExit code: <code>`.
- Terminal output has ANSI/VT control sequences removed; when only `STDERR` has content, repeat-command guidance points to it instead of claiming there was no output.
- `anythingllmTng.agentMaxIterations` supports 1–20 iterations (default: 5).

**Usage**:
- Toggle the 🤖 button in the Chat Panel header, or
- Pick "Agent" from the slash command palette, or
- Type `/agent <goal>` directly in the chat input, or
- `Ctrl+K Ctrl+Shift+G` (macOS: `Cmd+K Cmd+Shift+G`) for a global toggle

The **Continue** follow-up retains the originating agent mode; ask follow-ups remain in ask mode.

**Example agent goals**:
- "Find documents about the leave policy and summarize the key points"
- "Upload the active file to the workspace and explain its contents"
- "Based on the code in the editor, find related docs and explain how to use them"

### 🧠 VS Code Language Model Tools
Native tools are available to VS Code Chat agents on VS Code 1.95 or newer:

- `anythingllm_tng_list_workspaces` (`#anythingllmTngListWorkspaces`) — list workspaces and their slugs.
- `anythingllm_tng_vector_search` (`#anythingllmTngVectorSearch`) — search a workspace's embedded documents.
- `anythingllm_tng_query_workspace` (`#anythingllmTngQueryWorkspace`) — send a message to a workspace or a specific thread; the server may save it in chat history.
- `anythingllm_tng_upload_document` (`#anythingllmTngUploadDocument`) — upload explicitly supplied text to document storage. Uploading does not embed it into a workspace.

Enable the tools in VS Code Chat's tool picker or reference them with `#`. Search, chat, and upload provide confirmation details before sending content to the configured server. The TNG Chat Panel and its slash commands remain available independently.

### 🗂️ Sidebar
- **Workspaces** — browse and select AnythingLLM workspaces
- **Threads** — view conversation threads in the active workspace

### 🧵 Thread Synchronization
- Select threads in the panel header or the sidebar; the Extension Host keeps both views synchronized. New Thread and refresh update the selector. Finish or stop an active response before switching conversations.
- Creating or selecting a thread activates it for both `/ask` chat and `/agent` runs. Non-default threads use AnythingLLM's thread-specific `POST /v1/workspace/{workspaceSlug}/thread/{threadSlug}/stream-chat` route; the slug is part of the URL rather than an ignored workspace-level request field.
- Chat history and drafts are scoped independently by workspace and thread.
- To optionally import a thread's server chat history, enable `anythingllmTng.hydrateThreadHistory` in VS Code settings (off by default). On selection, the extension reads `GET /v1/workspace/{slug}/thread/{threadSlug}/chats` only when that custom thread has no local session; empty or failed reads leave local history unchanged. Existing sessions, including cleared sessions and pins, are never overwritten or resurrected.
- Local chat sessions (including pinned messages and embedded agent steps) are stored as JSON under `globalStorageUri/history/<hashed-key>.json`; agent run audit records are stored under `globalStorageUri/agent-runs/`. On activation, legacy `globalState` histories are migrated and verified before their old keys are removed (#3). If migration fails or conflicts with an existing file, the legacy data is retained and an error is shown.
- In **Settings > Agent & MCP**, **Workspace Chat History (`openAiHistory`)** reads the active workspace's server-side memory setting and updates it with an integer from 0 to 50. Presets provide `0` for Agent Mode and `6` for Ask Mode; they do not switch automatically. The setting affects all chats in that AnythingLLM workspace. Updating requires an API key with `workspace` scope; HTTP 403 displays a scope notice (#4).
- AnythingLLM ignores client-sent `history` on `/stream-chat`; the deprecated `anythingllmTng.multiTurnContext` setting has no effect (#4).
- Thread listings come from workspace details; older responses without threads fall back to workspace chat history.
- **Clear Chat** uses the Extension Host's active thread and the Developer API's `reset: true` chat request to reset server-side LLM context for either the default or a custom thread. It clears local chat while retaining pinned messages for display, without resending those retained messages as multi-turn context. Historical messages remain visible in the AnythingLLM web UI; the API reset does not delete them. The Output channel logs the POST URL, thread slug, and response summary. Server failures and aborts are shown in the panel and local history is preserved.

### 🌐 Localization
- User-facing messages, including chat export confirmations, are in English.
- Dates, times, and localized numeric counts use explicit `en-US` formatting for consistent display across machines.

### 📎 Editor Integration
- Upload the active file to AnythingLLM via the editor context menu (Right-click → AnythingLLM)
- Auto-embed documents into the active workspace after upload

### 🧰 Additional Capabilities
- Manage workspace documents and retry embedding uploaded documents.
- Use slash-command autocomplete, copy or insert code blocks, and apply code as a diff.
- Auto-start configured MCP servers (user settings only; never in untrusted workspaces) and invoke their tools from agent runs, with approval.
- Export chat to Markdown or JSON, and pin messages so they survive Clear Chat.
- See the active workspace, agent mode, and token count in the status bar; track estimated cost against a daily budget.
- Use the welcome walkthrough and attach images by drag-and-drop or paste for multimodal models.

### 🔒 Production-Ready
- ✅ **Streaming responses** via SSE (Server-Sent Events)
- ✅ **Secure API key storage** via VS Code SecretStorage (never written to `settings.json`)
- ✅ **Auto-retry with exponential backoff** for 5xx & rate-limit responses
- ✅ **Timeout & cancellation** support
- ✅ **Granular error handling** (auth, not-found, rate-limit, network)
- ✅ **Local telemetry** (request count, latency, error rate, token usage) — no third-party calls
- ✅ **Editor context awareness** (active file + selection)
- ✅ **Citations** for source traceability
- ✅ **Follow-up suggestions** for smoother UX
- ✅ **Theme customization** (auto / dark / light + 5 accent colors)

## 📦 Prerequisites

- VS Code 1.90.0 or newer for the Chat Panel; 1.95.0 or newer for native Language Model Tools
- A reachable AnythingLLM instance (self-hosted or cloud)
- An AnythingLLM API key (generate at AnythingLLM → Settings → API Keys)

## 🚀 Quick Start

### 1. Build & Run in development mode

```bash
# Clone or navigate to the extension folder
cd vscode-anythingllm-tng

# Install dependencies
npm install

# Compile (TypeScript check + lint + esbuild bundle)
npm run compile
```

To test in VS Code:
1. Open the extension folder in VS Code
2. Press **F5** (pick the "Run Extension" launch config)
3. VS Code opens a new Extension Development Host window with the extension active

### 2. Configure

#### Set Base URL (if not the default)
```
Command Palette (Ctrl/Cmd+Shift+P) → "AnythingLLM TNG: Set Base URL"
```
Default: `http://localhost:3001/api` — change this if your instance lives elsewhere.

#### Set API Key
```
Command Palette → "AnythingLLM TNG: Set API Key"
```
The API key is stored securely in VS Code SecretStorage (OS keychain), never in plain config.

**Closes #10:** TNG now uses independent `anythingllmTng.*` settings and its own API-key secret so it can run alongside upstream. Existing testers must re-enter their API key once and configure any customized settings under the new namespace; old settings and the old secret are not read or migrated. Existing TNG-owned file-backed chat history is retained.

#### Pick a Workspace
Open the AnythingLLM TNG sidebar in the Activity Bar, click any workspace → "Set as Active".
Or via Command Palette:
```
"AnythingLLM TNG: Select Workspace"
```

### 3. Start Chatting

Open the Chat Panel with `Ctrl+K Ctrl+Shift+A` (macOS: `Cmd+K Cmd+Shift+A`) for the workspace selector, slash commands, agent toggle, settings, export, history, and document manager.

Alternatively, open VS Code Chat (`Ctrl/Cmd+L`) in agent mode, enable the AnythingLLM tools, and ask it to list workspaces or search a workspace.

## ⚙️ Settings

Access via `File → Preferences → Settings` → search "AnythingLLM":

| Setting | Default | Description |
|---|---|---|
| `anythingllmTng.baseUrl` | `http://localhost:3001/api` | Base URL of your AnythingLLM API instance (no trailing slash). **Machine-scoped:** honoured only from User settings, never from a workspace's `.vscode/settings.json`, so a repository cannot redirect your API key |
| `anythingllmTng.defaultWorkspace` | `""` | Default workspace slug used when the user hasn't picked one |
| `anythingllmTng.hydrateThreadHistory` | `false` | Import server history when selecting a custom thread without a local session |
| `anythingllmTng.chatMode` | `chat` | `chat` (LLM + RAG) or `query` (retrieval only, no LLM) |
| `anythingllmTng.requestTimeoutMs` | `120000` | Request timeout in milliseconds |
| `anythingllmTng.maxRetries` | `3` | Max retries for 5xx / network errors |
| `anythingllmTng.showCitations` | `true` | Show source document citations under chat responses |
| `anythingllmTng.enableTelemetry` | `true` | Log local telemetry (request count, errors, latency). No third-party calls |
| `anythingllmTng.agentMode` | `false` | Enable Tier 3 Agent mode by default |
| `anythingllmTng.uiTheme` | `auto` | Chat Panel theme: `auto` (follow VS Code), `dark`, or `light` |
| `anythingllmTng.uiAccent` | `blue` | Accent color for buttons, badges, citations, agent plan: `blue` / `purple` / `green` / `orange` / `pink` |
| `anythingllmTng.agentPlanner` | `react` | Planner strategy: `react` / `heuristic` / `llm` / `native` (streamed tool calls) |
| `anythingllmTng.agentMaxIterations` | `5` | Max ReAct iterations before the agent must synthesize a final answer (1–20) |
| `anythingllmTng.multiTurnContext` | `true` | Deprecated; no effect. Use Workspace Chat History in the Chat Panel settings |
| `anythingllmTng.thinkBlocksCollapsed` | `true` | Auto-collapse AI reasoning (`<think>` / chain-of-thought). Click to expand |
| `anythingllmTng.showStatusBar` | `true` | Show a status bar item (active workspace + agent mode + token count) |
| `anythingllmTng.costBudgetUsd` | `1.0` | Daily cost budget in USD. A warning appears when the estimate exceeds this |
| `anythingllmTng.autoStartMcp` | `true` | Auto-start all enabled MCP servers when the extension activates. Skipped in untrusted workspaces |
| `anythingllmTng.mcpServers` | `[]` | MCP server configurations (id, name, command, args, env, enabled). **Machine-scoped:** honoured only from User settings, never from a workspace's `.vscode/settings.json`. Servers run as local processes with your privileges and do not start in untrusted workspaces |

## 🔐 Security Notes

- **Agent actions are gated.** See the *Tool permission gate* above. Treat any text the agent reads (web pages, documents, files, MCP output) as untrusted: it may try to steer the model into running tools. Read each prompt, and use **View full details** for anything long.
- **MCP servers are local code execution.** Configure them in User settings only, from sources you trust. They are never started from workspace settings or in untrusted workspaces. Servers are stopped by closing their stdin, then `SIGTERM`, then `SIGKILL`, and a server that exits mid-call fails the call immediately.
- **Regulated or customer data.** Confirm with your team lead or Security before pointing the agent at production systems, customer data, or regulated workloads, and before approving `web_fetch` or `mcp_call` actions that could send workspace content elsewhere.
- **API key destination.** `anythingllmTng.baseUrl` is machine-scoped, so only your User settings decide where the API key is sent. A workspace setting for it is ignored.
- **Known limitations.** `terminal_exec` runs with your privileges and is not sandboxed. Its working directory is confined to the workspace, but the command itself can still read and write anywhere your user can, so read every prompt.

## 🏗️ Architecture

```
vscode-anythingllm-tng/
├── src/
│   ├── extension.ts            # Entry point & activation
│   ├── languageModelTools.ts    # Native VS Code language model tools
│   ├── chatPanel.ts            # Webview Chat Panel provider
│   ├── anythingllmClient.ts    # HTTP client with retry, timeout, SSE parser
│   ├── agent.ts                # Tier 3 Agent orchestrator (ReAct / planner)
│   ├── agentTools.ts           # 13 built-in agent tools
│   ├── agentPermissions.ts     # Tool permission / confirmation gate
│   ├── netGuard.ts             # SSRF guard for web_fetch (public http(s) only)
│   ├── agentRunHistory.ts      # Agent run audit log on disk
│   ├── mcpClient.ts            # MCP (Model Context Protocol) client
│   ├── historyStore.ts         # Per-workspace/thread chat history on disk
│   ├── tokenTracker.ts         # Token & cost estimation
│   ├── statusBar.ts            # Status bar item
│   ├── config.ts               # Settings.json wrapper
│   ├── secretStore.ts          # API key storage via SecretStorage
│   ├── state.ts                # State manager (active workspace, cache)
│   ├── treeViews.ts            # Sidebar Workspaces & Threads
│   ├── commands.ts             # All command registrations
│   ├── logger.ts               # OutputChannel logger
│   ├── telemetry.ts            # Local telemetry
│   └── types.ts                # Type definitions
├── media/                      # Icons, SVG assets, chat-ui.js, chat-ui.css
├── .vscode/                    # launch.json & tasks.json for debugging
├── package.json                # Extension manifest (tools, views, commands, config, walkthroughs)
├── tsconfig.json
├── esbuild.js                  # Bundler config
└── README.md
```

## 🔌 AnythingLLM API Endpoints Used

Paths are relative to the configured API base URL.

| Endpoint | Method | Purpose |
|---|---|---|
| `/v1/auth` | GET | Verify API key |
| `/v1/workspaces` | GET | List workspaces |
| `/v1/workspace/{slug}` | GET | Workspace details, threads, `openAiHistory`, and workspace documents |
| `/v1/workspace/{slug}/update` | POST | Update workspace `openAiHistory` (requires workspace scope) |
| `/v1/workspace/{slug}/stream-chat` | POST | Stream chat (SSE) |
| `/v1/workspace/{slug}/thread/{threadSlug}/stream-chat` | POST | Stream chat for a specific thread (SSE) |
| `/v1/workspace/{slug}/vector-search` | POST | Vector search |
| `/v1/workspace/{slug}/update-embeddings` | POST | Add or remove documents from workspace embeddings |
| `/v1/workspace/{slug}/thread/new` | POST | Create a new thread |
| `/v1/workspace/{slug}/chat` | POST | Query the default thread or reset its LLM context |
| `/v1/workspace/{slug}/thread/{threadSlug}/chat` | POST | Query a custom thread or reset its LLM context |
| `/v1/workspace/{slug}/chats` | GET | Fall back to workspace chat history when thread details are absent or empty |
| `/v1/workspace/{slug}/thread/{threadSlug}/chats` | GET | Optionally hydrate a custom thread's local history |
| `/v1/documents` | GET | List system documents for the embed-document command |
| `/v1/document/upload` | POST | Upload files, images, or tool-supplied text |

The client also defines helpers for `POST /v1/workspace/{slug}/function-call` and `DELETE /v1/document/{docName}`, but current extension flows do not call them. The native planner instead sends tools to `/stream-chat`; removing a document in the panel updates workspace embeddings without deleting the system document. The workspace-document helper reads `/v1/workspace/{slug}`, not `/v1/workspace/{slug}/documents`.

## 🛠️ Development

### Watch mode (auto-rebuild on save)
```bash
npm run watch
```

### Type check only
```bash
npm run check-types
```

### Lint
```bash
npm run lint
```

### Tests
```bash
npm test
```
The VS Code test runner uses a 10-second Mocha timeout for real-shell tests on Windows (#5).

### Production build (minified)
```bash
npm run package
```

### Package as .vsix (for distribution)
```bash
npx @vscode/vsce package --no-dependencies -o .\anythingllm-tng.vsix
```

Install the .vsix:
```bash
code --install-extension anythingllm-tng.vsix
```

## 🐛 Debugging

### View logs
```
Command Palette → "AnythingLLM TNG: Show Output Log"
```
Or open the **Output** panel (`Ctrl/Cmd+Shift+U`) → select the "AnythingLLM TNG" channel.

### View telemetry
After "Show Output Log", the tail of the log shows a summary:
```
Stats: X requests, Y errors, avg Zms, N tokens
```

### Verify API key & connectivity
```
Command Palette → "AnythingLLM TNG: Refresh Workspaces"
```

If it fails, check:
1. The API key is valid (AnythingLLM → Settings → API Keys)
2. The Base URL is correct and reachable
3. Network / firewall isn't blocking the request

## 📝 Usage Tips

- Slash commands are more accurate than free-form prompts for specific tasks
- For large documents, use `/upload` first and then ask via `/ask` — don't paste huge content into the chat box
- `/search` is great for quick exploration without spending LLM tokens
- Set `"anythingllmTng.chatMode": "query"` when you only need retrieval (saves tokens)
- Toggle `🤖` Agent mode for multi-step research or code-modification tasks
- Pin important answers with 📌 so they survive "Clear Chat"
- Export the conversation with 💾 before clearing if you want to keep a transcript

## 🗺️ Roadmap

Ideas for future releases:

- [ ] Long-term cross-session memory (persistent user preferences)
- [ ] Auto-summarization when context window grows too large
- [ ] Self-correction loop driven by VS Code diagnostics
- [ ] Inline diff preview before applying agent-proposed edits
- [ ] Multi-model routing (pick a model per task type)
- [x] Workspace-aware chat threads in the panel UI

## 📄 License

MIT. AnythingLLM TNG by NBS is a standalone fork of [riphputra/vscode-anythingllm-chat](https://github.com/riphputra/vscode-anythingllm-chat) at `v1.1.3`; see the upstream repository for pre-fork history and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for the preserved MIT license notice.

Explicit NBS Computers MIT copyright/header alignment in [LICENSE](./LICENSE) is scheduled for `0.1.3`; the upstream notice will remain preserved in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

## 🔗 Links

- AnythingLLM TNG by NBS: <https://github.com/tfbiii/vscode-anythingllm-tng>
- AnythingLLM: <https://github.com/Mintplex-Labs/anything-llm>
- VS Code Language Model Tool API: <https://code.visualstudio.com/api/extension-guides/ai/tools>
- AnythingLLM API Docs: <https://docs.anythingllm.com/>
- Model Context Protocol: <https://modelcontextprotocol.io/>
