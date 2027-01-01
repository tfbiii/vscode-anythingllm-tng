# Project guidance

## Layout and commands

- `src/` contains the extension's TypeScript code.
- `media/chat-ui.js` contains the chat webview UI.
- `src/test/agent.test.ts`, `src/test/security.test.ts`, and `src/test/mcp.test.ts` contain the extension's tests.
- Run `npm run check-types`, `npm run compile`, and `npm test` to validate changes.
- Run `npm run vscode:prepublish` for the production build.
- Package with `npx @vscode/vsce package --no-dependencies -o .\anythingllm-tng.vsix`.
- Follow `TESTING_PLAN.md` for the `0.1.2` smoke checklist and `0.1.3` stop/go gate.
- While WOPR is busy, target a non-benchmarking AnythingLLM instance for live smoke tests.

## Release and license

- Treat the `v0.1.0`, `v0.1.1`, and `v0.1.2` tags and GitHub releases as immutable; do not move or modify them.
- NBS Computers MIT copyright/header alignment in `LICENSE` is scoped to `0.1.3`; preserve the upstream MIT notice in `THIRD_PARTY_NOTICES.md`.

## AnythingLLM Developer API v1

The following paths are relative to the configured API base URL:

- List threads with `GET /v1/workspace/{slug}` and read `workspace[0].threads` or `workspace.threads`. Never use `/v1/workspace/{slug}/threads`.
- Closes #7: optional thread history hydration uses `GET /v1/workspace/{slug}/thread/{threadSlug}/chats`; keep it opt-in and never overwrite an existing or cleared local session.
- Stream chat with `POST /v1/workspace/{slug}/thread/{threadSlug}/stream-chat`, or `POST /v1/workspace/{slug}/stream-chat` for the `default` thread.
- Reset LLM context with `POST .../chat` and `{ "message": "", "mode": "chat", "reset": true }`; there is no `DELETE .../chats` endpoint.
- AnythingLLM v1 ignores client-sent `history` on `/stream-chat`. Server-side memory is controlled by workspace `openAiHistory`, updated with `POST /v1/workspace/{slug}/update`.
- `GET /v1/openai/models` lists AnythingLLM workspaces, not underlying LLMs.

## Conventions

- Keep the UI English-only and use explicit `en-US` formatting.
- Use native VS Code dialogs, not webview `prompt()` or `confirm()`.
- Closes #8: direct `/agent <goal>` and agent follow-ups must retain agent routing and tags; strip ANSI/VT codes from terminal output and gate permission/outcome notifications on VS Code being unfocused.
- Preserve strict Windows/POSIX workspace path containment in `src/agentTools.ts`.
- Agent security rules:
  - Permission prompts are enforced centrally in `executeTool` for any tool with `requiresPermission`; give the tool a `permission()` plan and never prompt inside `execute`. Any new tool that writes, executes, or reaches the network must set `requiresPermission`.
  - Keep "Always allow" narrow: none for `terminal_exec`, per `server/tool` for `mcp_call`, none for `.vscode/` and `.git/` writes. Never hide request content in a prompt; keep **View full details** working.
  - `web_fetch` must go through `src/netGuard.ts` (public http(s) only, per-hop redirect checks, capped body). Do not add a localhost/private-network bypass without Security review.
  - Pass model-controlled strings to child processes as data: use `execFile` with `-e`/`--` style separators (see `buildRgArgs`), not interpolated option positions.
  - MCP stdio servers are stopped by closing stdin, then SIGTERM, then SIGKILL (there is no `shutdown` request); always clear request timers on settle and reject pending requests on exit. Only remove a server from the registry if it is still the registered instance.
  - Every model-supplied path (file tools, `terminal_exec` `cwd`, `git_diff` `file`) goes through `resolveWorkspacePath`/`resolveWorkingDirectory`; never pass one to a process unresolved. Keep git run with `GIT_SAFE_CONFIG` and `--no-ext-diff --no-textconv` (see `buildGitDiffArgs`).
  - Bound reads of model-controlled size (`readFileContent` clamps to 1,000,000 bytes).
  - `anythingllmTng.baseUrl` and `anythingllmTng.mcpServers` stay `"scope": "machine"` (the API key is sent to `baseUrl`), and both stay in `restrictedConfigurations`. `McpClient` must not start servers when `vscode.workspace.isTrusted` is false.
- Closes #10: keep TNG commands, settings, views, and state keys under `anythingllmTng.*`; use `anythingllm_tng_*` for language model tools. Do not read upstream settings or migrate the old API key.
- Store chat transcripts under `globalStorageUri/history/` and agent run audit records under `globalStorageUri/agent-runs/`; do not put transcripts or agent steps in `globalState`. Migrate legacy histories only after verifying their files.
- Keep the panel's thread dropdown and sidebar selection synchronized with Extension Host state; scope drafts and local histories by workspace and thread.
- Closes #6: use `contributes.languageModelTools` and `vscode.lm.registerTool` for VS Code Chat integration, not the deprecated `@anythingllm` participant. Preserve the webview on VS Code 1.90-1.94; native tools require 1.95 or newer.

## Issue & Change Documentation Policy
- Every code or configuration change in `tfbiii/vscode-anythingllm-tng` must map to a GitHub issue in this repository.
- Reference the issue number(s) in commit messages (e.g., `Closes #3, Closes #4`) and update `CHANGELOG.md` for user-visible changes.
- Before implementing a new feature or fix without an existing issue, create or request the GitHub issue first.
