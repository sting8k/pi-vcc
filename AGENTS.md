# AGENTS.md

pi-vcc is a Pi extension: algorithmic compaction (no LLM call) plus `vcc_recall` over the raw session history. User-facing docs are in `README.md`; keep it short and put contributor notes here.

## Checks

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun test
```

`bun.lock` pins a recent Pi host (1.8.0). CI also runs the suite on the oldest Pi in the peer range (the `matrix.pi` version in `.github/workflows/ci.yml`); to do the same locally, install that version of every Pi package:

```sh
V=1.0.0
npm install --no-save --ignore-scripts --no-audit --no-fund $(for p in pi-coding-agent pi-codemode pi-ai pi-agent-core pi-tui pi-mcp pi-telemetry chord; do echo "@earendil-works/$p@$V"; done)
bun test
```

Pi depends on its own packages with carets, so pinning only `pi-coding-agent` pulls newer siblings that an older Pi cannot load. `bun install --frozen-lockfile` puts the locked host back.

## Layout

- `index.ts`: registers everything below.
- `src/hooks/before-compact.ts`: the compaction hook: which messages are live, where to cut, smart keep-tail.
- `src/core/`: summary pipeline (`normalize` → `filter-noise` → `build-sections` → `brief`/`rank` → `format`, driven by `summarize.ts`), recall (`recall-request.ts` parses the call, `recall-run.ts` runs it, `search-entries.ts` ranks), settings.
- `src/core/nested-calls.ts`: the calls a tool made itself (a codemode script's `tools.*` calls), read from Pi's `nestedCalls` record on its result. Summary sections and recall treat them like direct calls; read tool calls through this module so they are not missed.
- `src/core/global-indices.ts`: the one counting rule for `#N`. A message an extension added (`custom_message`) is not counted; recall and summaries reach it through the `#N` of the entry it came after, found by its `parentId` chain. One with no shown entry before it (a handoff note that opens a session) takes the first shown entry after it.
- `src/extract/`: one module per summary section (user messages, files, commits, tracked commands).
- `src/commands/`, `src/tools/recall.ts`: `/pi-vcc`, `/pi-vcc-recall` and the `vcc_recall` tool.

## Rules

- Support the whole peer range (`>=1.0.0 <2.0.0`). Use a host API newer than 1.0.0 only behind a check that keeps older hosts on the old path.
- `#N` refs in summaries are session-wide entry indices that `vcc_recall` resolves. Any change to which entries are indexed must keep them stable.
- Agents act on recall and summary text (headers, hint lines, `Ignored:` notes). Treat it as an interface: change it on purpose, and update the tests that pin it.
- The smart keep-tail limit (25k) is pi-vcc's own and does not follow Pi's `compaction.keepRecentTokens`.
- Tests that read settings set `PI_VCC_CONFIG_PATH` to a temp file, never the user's config. `tests/real-sessions.test.ts` runs only when `~/.pi/agent/sessions` exists.
- `research/` is git-ignored local data (real sessions, replays). Never commit it or quote session content in commits or PRs.
- Note user-facing changes in `CHANGELOG.md` under `[Unreleased]`.
