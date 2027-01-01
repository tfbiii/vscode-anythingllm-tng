# CHANGELOG

## Upstream Lineage

AnythingLLM TNG was forked from [riphputra/vscode-anythingllm-chat](https://github.com/riphputra/vscode-anythingllm-chat) at `v1.1.3`. See the upstream repository for pre-fork history and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for MIT attribution. TNG uses `0.x.y` beta versioning until its public `1.0.0` release.

## [Unreleased]

Nothing yet.

## [0.1.3] - TBD (release pending)

Security hardening of the agent, permission, and MCP code paths, found in a code review of the tool layer. Every item below has a GitHub issue. See [RELEASE_NOTES_0.1.3.md](./RELEASE_NOTES_0.1.3.md) for the user-facing summary and upgrade notes.

### Security
- **#21:** Central permission enforcement. `executeTool` now prompts for every tool flagged `requiresPermission` via a per-tool `permission()` plan, instead of each executor prompting (or forgetting to). Previously `mcp_call` was flagged but never prompted, so a prompt-injected model could call any MCP tool silently. `file_write` and `terminal_exec` no longer prompt inside their executors; behaviour and denial messages are unchanged.
- **#22:** MCP servers can no longer be injected by a workspace. `anythingllmTng.mcpServers` is now `"scope": "machine"` (User settings only), the manifest declares `capabilities.untrustedWorkspaces` as `limited` with `mcpServers`/`autoStartMcp` restricted, and `McpClient` refuses to start servers when `vscode.workspace.isTrusted` is false. Previously a cloned repository's `.vscode/settings.json` could define a server that auto-started on activation and ran arbitrary commands. **Upgrade note:** MCP servers previously stored in workspace settings are no longer read; move them to User settings.
- **#23:** Narrower "Always allow". `terminal_exec` no longer offers it (every shell command needs approval), and a forged `always_allow` answer is downgraded to a single allow. `mcp_call` approvals are keyed per `server/tool`. `file_write` to `.vscode/` or `.git/` does not offer it. `PermissionRequest` gained optional `key` and `allowAlways` fields.
- **#24:** Full visibility in the permission prompt. Inline previews state how many characters are hidden, and a **View full details** action opens the complete command, URL, MCP arguments, or diff before the user decides. Previously long commands were silently cut at 200 characters and the `detail` text was never shown.
- **#25:** `web_fetch` hardening. Now requires approval and shows the full URL. New `src/netGuard.ts` allows only public `http`/`https` URLs without credentials and blocks localhost, private, link-local (cloud metadata), CGNAT, multicast, and reserved IPv4/IPv6 ranges (including IPv4-mapped IPv6 and numeric/hex IP forms) for literals and DNS results. Redirects are followed manually (max 5) with re-validation per hop, and the body read is capped at 1 MB. Fetching localhost or intranet pages is no longer possible. DNS rebinding between check and connect remains a residual risk.
- **#26:** `grep_search` option injection fixed. The pattern is passed with `-e` and the search path after `--`, so a model-supplied pattern such as `--pre=<program>` cannot be parsed as a ripgrep option (which would execute a program, with no approval). `caseSensitive` now works (the old code always passed `-i` and then `-S`, which is smart-case). `maxResults` is clamped to 1-500 and pattern/glob length is capped.
- **#27:** Bounded file reads. `readFileContent` reads local files through a file handle and only the requested prefix; `maxBytes` is clamped to 1-1,000,000 regardless of what the model requests. Non-file schemes refuse files over 20 MB. Previously the whole file was loaded into memory before slicing. This also applies to the `file_write` pre-read used for the diff preview.
- **#29:** `anythingllmTng.baseUrl` is now `"scope": "machine"` and listed in `capabilities.untrustedWorkspaces.restrictedConfigurations`. Previously a repository's `.vscode/settings.json` could set it and receive the API key sent with every request. **Upgrade note:** a `baseUrl` stored in workspace settings is no longer read; set it in User settings or with **AnythingLLM TNG: Set Base URL**.

### Fixed
- **#30:** MCP client lifecycle (`src/mcpClient.ts`).
  - Request timers are cleared as soon as a request settles; previously every request left a 30 s timer running.
  - In-flight requests are rejected immediately when a server exits, fails to spawn, or is stopped, instead of hanging until the timeout.
  - Servers are stopped the way MCP stdio specifies: close stdin, then `SIGTERM`, then `SIGKILL`, each after a grace period, and `stopServer`/`stopAll` now wait for the process to exit. The old code sent a non-standard `shutdown` notification and an unconditional `SIGTERM`. (MCP has no `shutdown` request; that is a Language Server Protocol concept.)
  - A failed or interrupted start no longer leaves a half-started process or a stale registry entry, and an old process exiting can no longer remove a newer instance registered under the same server id (restart race).
  - A write error on a dead server's stdin is handled instead of surfacing as an unhandled error event.
  - `clientInfo.version` now reports the installed extension version instead of a hard-coded `0.3.0`.
  - Non-text tool results are rendered as an explicit `[image image/png content omitted...]` placeholder instead of being silently dropped.
  - `mcp_call` now rejects an unknown or stopped server, or an unlisted tool name, before showing a permission prompt (new `McpClient.hasServer`/`hasTool`, `ToolContext.mcpHasTool`).

- **#31:** Workspace confinement for `terminal_exec` and `git_diff`.
  - `terminal_exec` `cwd` must now be an existing directory inside the first workspace folder, using the same containment and symbolic-link rules as the file tools. Invalid directories are rejected before any prompt, the prompt shows the resolved directory, and the path is re-resolved at execution time. Previously any directory could be used. With no `cwd`, behaviour is unchanged (workspace root).
  - `git_diff` `file` is resolved through the same workspace check before being passed to git after `--`; paths outside the workspace are rejected.
  - Hardening beyond the issue: `git status` and `git diff` now run with `core.fsmonitor` disabled, and `git diff` with `--no-ext-diff --no-textconv`, because a repository's own config can otherwise make these commands run programs.
  - **Behaviour change:** `terminal_exec` can no longer run in directories outside the workspace; use absolute or relative paths inside it.

### Tests
- Added `src/test/security.test.ts` (21 tests) covering the central gate, narrowed always-allow, full-detail prompts, machine-scoped MCP manifest settings, the SSRF guard, ripgrep argument construction, and bounded reads. `src/test/mcp.test.ts` (9 tests) runs a fake stdio MCP server to cover the lifecycle fixes above. Total is now 103 passing.

### Dependencies
- **#28:** Dismissed five open Dependabot alerts (glob #38, #37, #27; minimatch #30, #25) as dev-only and not shipped. They are transitive dependencies of `@vscode/test-cli`, `mocha` and `c8`; the extension has no runtime dependencies, bundles with esbuild, and excludes `node_modules` from the VSIX. No upstream fix is available. Revisit when `@vscode/test-cli` or `mocha` updates its glob/minimatch ranges.

### Pending before release
- **#20:** Align the `LICENSE` MIT copyright/header with NBS Computers while preserving the upstream notice in `THIRD_PARTY_NOTICES.md`.
- Bump `package.json` to `0.1.3`, complete the [TESTING_PLAN.md](./TESTING_PLAN.md) stop/go gate, and record the VSIX SHA-256 in the GitHub release.

## [0.1.2] - 2026-12-27

### Changed
- **#18:** Restore neutral upstream fork attribution and the preserved MIT notice reference in the README.

## [0.1.1] - 2026-12-27

### Changed
- **Closes #16:** Reconcile README capabilities, settings, API routes, and project links with the TNG beta implementation.
- **Closes #14:** Use the extension's custom icon for the Chat Panel tab.
- **Closes #15:** Use the dedicated SVG icon for the Activity Bar container while retaining the PNG extension icon.

## [0.1.0] - 2026-12-27

### Release
- **Closes #13:** Start pre-1.0 beta versioning at `0.1.0` and separate TNG release notes from inherited upstream changelog history.

### Fixed
- **Closes #11:** Remove upstream donation buttons, commands, links, and styling; update the About tab with TNG branding and the installed extension version; point project links and package metadata to the TNG repository.
- **Closes #10:** Isolate TNG commands, settings, views, language model tools, state, secrets, and output channel from upstream. Existing testers must re-enter their API key and configure customized `anythingllmTng.*` settings once; the old secret and settings are not read. Existing TNG-owned chat history is preserved. Default shortcuts now use `Ctrl+K Ctrl+Shift+A/G` (macOS: `Cmd+K Cmd+Shift+A/G`).
- **Closes #8:** Route typed `/agent <goal>` to the agent, preserve the originating mode for follow-ups, strip ANSI/VT terminal output, and distinguish empty stdout from stderr output. Notify about pending tool permissions and agent outcomes only when VS Code is unfocused.
- **Closes #7:** Add a thread selector synchronized with the sidebar and host state, with workspace/thread-scoped history and drafts. Optional server-history import is disabled by default and never overwrites an existing or cleared local session.
- **Closes #6:** Replace the deprecated `@anythingllm` participant with native VS Code language model tools for listing workspaces, vector search, workspace/thread chat, and text upload. The TNG Chat Panel remains available; tools require VS Code 1.95 or newer.
- **#3:** Migrate legacy `globalState` chat transcripts to verified JSON files under `globalStorageUri/history/` before clearing old keys. Agent run audit logs remain under `globalStorageUri/agent-runs/`.
- **#4:** Replace the ineffective Multi-turn Context toggle with active-workspace `openAiHistory` controls and scope-aware HTTP 403 errors. Stream requests no longer send ignored client history; the legacy setting remains deprecated for compatibility.
- **#5:** Increase the VS Code test runner's Mocha timeout to 10 seconds for real-shell tests.
- Invalid JSON tool arguments now include parser details and escaping guidance; three consecutive malformed tool calls or other blocked attempts stop early with `loop_detected` and partial-progress synthesis.
- Thread lists now use `GET /v1/workspace/{slug}` and handle array/object workspace responses and blank thread names, with a chat-history fallback for older responses.
- Workspace file tools now resolve absolute and relative paths inside the workspace correctly, including Windows drive-letter casing, and reject paths outside the workspace or through symbolic links.
- Failed read-only calls are now guarded against identical retries, and all repeat-failure and command-prefix blocks count toward the three-strike `loop_detected` stop.
- `/ask` and `/agent` now route non-default threads through `POST /v1/workspace/{workspaceSlug}/thread/{threadSlug}/stream-chat`; AnythingLLM ignores a `threadSlug` placed in the workspace-level stream-chat body. Default-thread requests continue to use `POST /v1/workspace/{workspaceSlug}/stream-chat`.
- New thread slugs are extracted from either top-level or nested API responses, trimmed without changing their case, and saved as the active thread before Chat Panel thread/history refreshes.
- Thread-scoped local history and drafts no longer collide across workspaces or threads.
- Clear Chat now uses the Developer API's `reset: true` chat request to reset LLM context for the default or active custom thread, then clears local chat except pinned messages. Prior messages remain visible in the AnythingLLM web UI. Server errors are logged with method, status, and full URL and surfaced without clearing local history.
- Clear Chat uses the Extension Host's active thread and logs the reset URL, thread slug, and response summary. Abort responses are treated as failures; pinned messages retained after clearing are excluded from later multi-turn context.
- Remaining mixed-language settings descriptions and chat/status text have been normalized to English across the Settings tabs and Chat Panel.
- Fixed the chat export confirmation's remaining Indonesian text and made token-count number formatting explicitly `en-US`; date and time display already uses the same locale.

### Added
- ReAct loop guards detect repeated successful read-only calls and repeated successful `terminal_exec` commands, including PowerShell executable, wrapper-switch, and `-File` path variants. Successful `file_write` calls invalidate the command caches, and three consecutive blocked repeats stop with partial progress.
- Silent `terminal_exec` results now include `STDOUT: (empty)` and, for failures, `STDERR: (empty)` markers.
- The `anythingllmTng.agentMaxIterations` configuration ceiling is now 20.
- Regression coverage verifies `/ask` sends a newly created thread slug and that new-thread notices remain in English.
