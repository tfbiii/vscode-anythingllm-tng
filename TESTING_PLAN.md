# 0.1.2 smoke-testing plan

## Preparation

- [ ] Record the tested VS Code version, extension version, OS, date, and test results. Use VS Code 1.95 or newer for native LM tools; the Chat Panel also supports 1.90-1.94.
- [ ] Use a disposable VS Code profile, test workspace, test documents, and test API keys. Back up any data before migration or clear-chat tests; do not include secrets or private transcript contents in evidence.
- [ ] While WOPR is busy, use a separate non-benchmarking AnythingLLM instance. Do not change settings or delete data on shared production workspaces; restore test workspace settings after testing.
- [ ] Mark unavailable tests blocked rather than passed, including unavailable server permissions, notification support, older VS Code versions, or legacy migration fixtures.

## 1. Isolation & UI Chrome

- [ ] Install TNG alongside upstream in the test profile; verify `nbs-computers.anythingllm-tng` activates independently, with TNG Activity Bar and Chat Panel icons, labels, and settings.
- [ ] Confirm TNG commands, settings, view IDs, and state use their isolated namespaces and do not alter upstream configuration.
- [ ] Open and reload the panel; check workspace/thread selectors, normal chat rendering, and English labels.

## 2. Secrets & Config

- [ ] Configure the test base URL and API key through TNG commands; verify connectivity and persistence after reload. Confirm the key is not stored in plain settings or exposed in output.
- [ ] Confirm upstream settings and the upstream API key are not read or migrated; TNG requires its own configuration.

## 3. `globalStorageUri` History & Migration

- [ ] Create distinct test conversations and drafts across workspaces and threads; switch between them to verify isolation, then reload and verify saved history and pins.
- [ ] In the disposable profile, confirm transcripts are under `globalStorageUri/history/` and, after an agent run, audit records are under `globalStorageUri/agent-runs/`; transcripts and agent steps must not be stored in `globalState`.
- [ ] Using a disposable legacy-history fixture, verify migration preserves messages and pins, verifies the file before clearing legacy keys, and retains legacy data on failed or conflicting migration.

## 4. Server `openAiHistory` & `403` handling

- [ ] On the test workspace, read and change Workspace Chat History; verify the server value, including the `0` and `6` presets. Restore the original value afterward.
- [ ] With a test key lacking workspace update scope, attempt an update and verify the `403` scope guidance is shown without claiming success.
- [ ] Verify stream requests do not rely on client-sent history; server memory is controlled by `openAiHistory`.

## 5. Header Thread Selector & opt-in `hydrateThreadHistory`

- [ ] Create and select a custom thread, switch between the header and sidebar, and verify both stay synchronized with the active host thread and its scoped history and draft.
- [ ] With hydration disabled, select a thread with server history and no local session; confirm no server-history import occurs.
- [ ] Enable `anythingllmTng.hydrateThreadHistory`; select a custom thread with server history and no local session and verify import. Verify existing and cleared local sessions are not overwritten or resurrected, and failed/empty responses leave local history unchanged.
- [ ] Verify default and custom thread chats use their respective stream-chat routes; use server logs or safe request inspection without capturing keys.

## 6. Agent routing, output & notifications

- [ ] Enter `/agent <goal>` directly and verify agent routing and tags; use **Continue** after an agent result and confirm it remains in agent mode. Verify an ask follow-up remains in ask mode.
- [ ] In an isolated test workspace, permit a harmless `terminal_exec` that emits ANSI/VT sequences; confirm displayed output contains no control sequences. Do not approve unreviewed commands.
- [ ] With VS Code focused and then unfocused, exercise a permission request and agent completion, stop, or error; verify notifications only when unfocused and that the permission prompt remains available.

## 7. LM tools & repository validation

- [ ] On VS Code 1.95+, enable and exercise `anythingllm_tng_list_workspaces`, `anythingllm_tng_vector_search`, `anythingllm_tng_query_workspace`, and `anythingllm_tng_upload_document` against test data. Review confirmations before sending content; upload stores a document but does not embed it.
- [ ] Verify the Chat Panel remains available on VS Code 1.90-1.94, where native LM tools are unavailable.
- [ ] Run `npm run check-types`, `npm run compile`, `node --check .\media\chat-ui.js`, and `npm test`; record results and passing count (at least 103).

## 8. Agent security hardening (manual)

Automated coverage is in `src/test/security.test.ts`; confirm the user-facing behaviour in a disposable profile and workspace. Do not approve prompts you have not read.

- [ ] **Central gate:** with a configured MCP server, have the agent call `mcp_call`; verify a prompt appears showing `server/tool` and the arguments, and **Deny** prevents the call. Approve with **Always allow**, then call a different tool on the same server and verify a new prompt appears.
- [ ] **terminal_exec:** verify the prompt has no **Always allow** option and every command prompts again.
- [ ] **Full details:** request a command longer than 200 characters or with multiple lines; verify the inline preview states how many characters are hidden and **View full details** opens the complete text, then returns to the prompt.
- [ ] **Sensitive writes:** have the agent write `.vscode/tasks.json`; verify the prompt carries the warning and no **Always allow** option. Verify a normal file still offers it.
- [ ] **MCP trust:** put an `mcpServers` entry in a test workspace's `.vscode/settings.json` and open it; verify VS Code flags the setting as not applicable and no process starts. In an untrusted (Restricted Mode) workspace with the same entry in User settings, verify servers do not start; trust the workspace and verify they do.
- [ ] **terminal_exec / git_diff confinement:** in a workspace with a sibling directory outside it, ask the agent to run a harmless `terminal_exec` with `cwd` set to that sibling and to `..`; verify both are refused with no prompt. Run one with `cwd` set to a workspace subfolder and verify the prompt shows that folder and the command runs there. Ask for `git_diff` on a file outside the workspace and verify it is refused; verify a normal `git_diff` on a modified workspace file still works.
- [ ] **MCP lifecycle:** with a real MCP server configured in User settings, verify its tools list in the MCP tab and a call works; kill the server process from the OS and verify the next call fails immediately with an "exited" error (not after 30 s); change MCP settings and verify the old process is gone (Task Manager / `ps`) with no orphan; verify a tool returning an image shows an "omitted" placeholder; ask the agent to call a nonexistent MCP tool and verify no permission prompt appears.
- [ ] **baseUrl scope:** put `anythingllmTng.baseUrl` pointing at a test listener in a workspace's `.vscode/settings.json`; verify VS Code flags it as not applicable, the extension keeps using the User-settings URL, and the listener receives no request or Authorization header. Verify **Set Base URL** still works and persists in User settings.
- [ ] **web_fetch:** verify a public URL prompts with the full URL and returns text; verify `http://localhost`, `http://169.254.169.254/`, `file:///`, and a URL with credentials are rejected without a prompt; verify a public URL that redirects to a private address is blocked.
- [ ] **grep_search:** search for the literal pattern `--version` and verify it matches text rather than printing ripgrep's version; verify `caseSensitive: true` changes results on mixed-case text.
- [ ] **file_read:** request `maxBytes` of 999999999 on a file larger than 1 MB and verify at most 1,000,000 bytes are read.

## 0.1.3 stop/go gate & dependency alerts

- [ ] **Stop** if a required phase fails or is blocked, the test count is below 103, license alignment or upstream notice preservation is unverified, or a release-blocking dependency alert remains unresolved. Record failures, owners, and evidence without secrets.
- [ ] Review GitHub dependency alerts for affected dependencies, severity, applicability, and available fixes. Record an issue or documented risk decision for each applicable alert; do not silently dismiss alerts or assume an upgrade is safe.
- [ ] **Go** only after required checks pass, the planned NBS Computers MIT `LICENSE` alignment is reviewed and the upstream notice remains intact, and applicable dependency risks have an explicit release decision.
- [ ] Preserve the existing `v0.1.0`, `v0.1.1`, and `v0.1.2` tags and releases; prepare `0.1.3` separately only after the gate.
