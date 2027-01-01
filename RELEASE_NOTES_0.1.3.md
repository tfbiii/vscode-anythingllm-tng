# AnythingLLM TNG v0.1.3 (Beta)

> **DRAFT.** Not yet released. Use as the GitHub release body once the stop/go gate in `TESTING_PLAN.md` passes, the `LICENSE` alignment (#20) is reviewed, and the VSIX checksum is recorded.

This release hardens the agent. It tightens when the agent must ask before acting, what a repository you open can configure, and what the agent's network, search, and file tools can reach. Upgrading is recommended for everyone on 0.1.0 to 0.1.2.

## Upgrade notes (read first)

1. **MCP servers must live in User settings.** `anythingllmTng.mcpServers` is now machine-scoped. Entries in a workspace's `.vscode/settings.json` are ignored, and servers never start in an untrusted (Restricted Mode) workspace. If you configured MCP servers per workspace, move them to User settings. (#22)
2. **`anythingllmTng.baseUrl` must live in User settings.** It is now machine-scoped too, so a repository cannot redirect your API key to another host. Set it in User settings or with **AnythingLLM TNG: Set Base URL**. (#29)
3. **`web_fetch` now asks for approval and only reaches public sites.** Localhost, private-network, and cloud-metadata addresses are blocked, so fetching local or intranet pages no longer works. (#25)
4. **`terminal_exec` must run inside the workspace.** The `cwd` argument has to be an existing directory within the first workspace folder. (#31)
5. **Each shell command needs its own approval.** "Always allow this session" is no longer offered for `terminal_exec`. (#23)

## Security

- **Permission prompts are enforced centrally (#21).** `mcp_call` was flagged as requiring approval but never actually prompted. Every tool that needs approval now goes through one gate, and `mcp_call` shows the server, tool, and arguments.
- **"Always allow" is narrower (#23).** None for `terminal_exec`. For `mcp_call` it covers one `server/tool` pair. None for writes under `.vscode/` or `.git/`.
- **Prompts no longer hide content (#24).** Long previews say how many characters are hidden, and **View full details** opens the complete command, URL, MCP arguments, or diff before you decide.
- **MCP servers cannot be injected by a workspace (#22).** Machine-scoped setting, declared untrusted-workspace support, and a trust check before any server starts.
- **API key destination is user-controlled (#29).** `baseUrl` is machine-scoped and restricted in untrusted workspaces.
- **`web_fetch` is guarded against SSRF (#25).** Public `http(s)` only, no embedded credentials, private and reserved ranges blocked (including IPv4-mapped IPv6 and numeric/hex IP forms) for literal IPs and DNS results, redirects re-checked at each hop (max 5), response body capped at 1 MB. DNS rebinding between the check and the connection remains a residual risk, which is why approval is also required.
- **`grep_search` option injection fixed (#26).** A search pattern can no longer be interpreted as a ripgrep option.
- **Bounded file reads (#27).** `file_read` reads at most 1,000,000 bytes from disk regardless of what the model asks for, instead of loading the whole file.
- **Workspace confinement for `terminal_exec` and `git_diff` (#31).** Both reject paths outside the workspace or through symbolic links. Git commands also run with `core.fsmonitor` disabled, and diffs without external diff drivers or textconv, so a repository's own config cannot make them run programs.

## Fixed

- **MCP client lifecycle (#30).** Request timers are cleared when a request finishes. Calls to a server that exits fail immediately instead of hanging for 30 seconds. Servers are stopped the MCP way (close stdin, then `SIGTERM`, then `SIGKILL`) and awaited. Failed starts and restarts no longer leave stale entries or orphaned processes. The reported client version is the real extension version. Image and other non-text results show an explicit placeholder. `mcp_call` rejects an unknown server or tool before prompting.
- **`grep_search` `caseSensitive`** now works (#26); previously it had no effect.

## Dependencies

- Five open Dependabot alerts (`glob`, `minimatch`) were reviewed and dismissed: they are dev-only transitive dependencies of the test runner, are not bundled in the VSIX, and have no upstream fix available (#28). The extension has no runtime dependencies.

## Quality

- 103 automated tests (up from 73), including new suites for the security fixes and the MCP client, which runs against a fake stdio MCP server.
- New manual verification steps for every change are in `TESTING_PLAN.md` section 8.

## Notes

- Terminal commands still run with your privileges and are not sandboxed. Only their starting directory is confined. Read every prompt, and confirm with your team lead or Security before using the agent against production systems, customer data, or regulated workloads.
- Treat content the agent reads (web pages, documents, files, MCP output) as untrusted; it can try to steer the model into running tools.

## VSIX SHA-256
`TBD - record after packaging`
