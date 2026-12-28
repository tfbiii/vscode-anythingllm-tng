# CHANGELOG

## Upstream Lineage

AnythingLLM TNG was forked from [riphputra/vscode-anythingllm-chat](https://github.com/riphputra/vscode-anythingllm-chat) at `v1.1.3`. See the upstream repository for pre-fork history and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for MIT attribution. TNG uses `0.x.y` beta versioning until its public `1.0.0` release.

## [Unreleased]

### Planned
- **#20:** For `0.1.3`, align the `LICENSE` MIT copyright/header with NBS Computers while preserving the upstream notice in `THIRD_PARTY_NOTICES.md`.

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
