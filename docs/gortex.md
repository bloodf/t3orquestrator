# Gortex with T3

Use [Gortex](https://gortex.dev/) through its ordinary CLI in T3 command tools, or its native MCP server when the provider exposes it. Do not replace T3, fork its harness, add a credential proxy or run a separate backend for a worker. Gortex installation alone does not prove T3 loaded its tools. Verify the actual tool list and one bounded checkout read in a tooling thread before using it for product work.

One daemon serves each host/user. Track a repository's primary Git checkout once and use linked-worktree views. Admit roots serially after checking available memory and disk. Do not track every stopped project in advance: the next daemon start would warm them all. Never index dependencies, build outputs or caches as project source.

## Native CLI

The installed executable is `~/.local/bin/gortex`, linked to the verified version. Use `gortex query symbol <name> --index /absolute/primary --limit 5 --format json` or `gortex call read_file --json '{"path":"/absolute/file","limit":20,"max_bytes":6000}'`. Both use the existing daemon. Do not write a wrapper or start a private index. A configured MCP server that is absent from T3 tools does not block this standard CLI route.

## Native registration

The rollout pins `v0.64.12` from the [official releases](https://github.com/zzet/gortex/releases/tag/v0.64.12). Verify release checksums/signatures and provenance before installation. Use the absolute verified binary path for the host. Preserve existing provider settings, MCP entries and RTK hooks.

Codex supports native stdio registration with `codex mcp add gortex --env KEY=VALUE -- /absolute/gortex mcp --proxy --no-semantic --config /absolute/operator.yaml`. Register once per physical configuration file actually used by T3's provider account. Shared/shadow homes can resolve to the same config. A running provider session may need its supported configuration reload or restart; a fresh task on an existing provider process is not proof of reload.

MiniMax Code ACP documents loading the main workspace's `.mcp.json`. Merge a `gortex` entry into its existing `mcpServers` map with `type: "stdio"`, the verified absolute `command`, the same `args` and `env` as Codex. Preserve other entries. Do not assume a user-level path or collision precedence without checking the installed provider's documentation. Check the actual ACP session before claiming ingestion.

Use this initial server environment:

```text
GORTEX_TOOLS=search_symbols,find_files,read_file,get_symbol_source,get_callers,get_dependencies
GORTEX_TOOLS_MODE=hide
GORTEX_LSP_DISABLE=all
DO_NOT_TRACK=1
```

The read-only profile-inspection and tool-discovery helpers can also be advertised. Verify `tool_profile` reports inference/edit/admin tools disabled. Do not use `compact` as an allowlist: it includes inference tools and ignores allow/deny deltas. Do not install Gortex hooks, embedding models, LSP servers, automatic services or remote endpoints during initial setup.

## Resource policy

Global `~/.gortex/config.yaml` and operator `.gortex.yaml` have different schemas. The global config disables `agents.auto_refresh`, `mcp.allow_embedded` and embeddings, excludes `node_modules`, `.git`, build/dist/coverage and framework outputs, and sets a measured/reviewed daemon heap target. The operator config disables semantic enrichment, embeddings and reranking, uses one indexing worker, and bounds file size and bytes in flight. Pass its absolute path explicitly. A Go heap target is a soft limit, not an OS memory ceiling.

Start the shared daemon with the navigation-only `GORTEX_TOOLS`, `GORTEX_TOOLS_MODE`, `GORTEX_LSP_DISABLE` and `DO_NOT_TRACK` environment above, and the explicit operator config: `gortex --config /absolute/operator.yaml daemon start --detach`. Inspect it with `gortex daemon status`. Use `gortex repos --json` for tracked roots. Plain `gortex status` may start a one-shot index; `daemon status --exact` scans the corpus. Use neither for routine health checks. `mcp --proxy` refuses a missing daemon instead of silently creating a private index.

Keep queries narrow, normally five results and a bounded read window. Check truncation, graph freshness and checkout identity. If native Gortex tools are unavailable or incomplete, report that fact and use the existing CodeGraph or bounded text search. Do not start duplicate persistent indexers or stop project work solely because navigation is unavailable. No token reduction is claimed until it is measured against an equivalent workflow.
