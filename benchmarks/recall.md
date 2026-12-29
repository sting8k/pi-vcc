# Benchmark file-backed recall

Run the [benchmark](recall.mjs) at the repository root on Linux with Node 22
or later, Bun, Git, `tar`, GNU `time` and `timeout`. The default baseline is
`44b8f05007974d6ca25698caecbb7332317c536c`. Git must have that commit locally.
The other side uses the current source tree. Neither side reads Pi sessions.

```sh
bun install --frozen-lockfile --ignore-scripts
bun scripts/compare-recall.ts
mkdir -p benchmarks/out
ulimit -c 0
node benchmarks/recall.mjs > benchmarks/out/runs.jsonl
node benchmarks/report-recall.mjs benchmarks/out/runs.jsonl > benchmarks/out/recall.tsv
```

The [differential check](../scripts/compare-recall.ts) compares complete
ranked hits and registered tool responses. The timing run bundles each
version of `src/core/recall-run.ts` for Node. It times `openRecallView` and
`runRecall` with the tool's current-turn exclusion and a branch of entry IDs.
It excludes fixture creation, module loading, Pi startup, the host's own
session storage and output checks. Cold means the first request in a fresh
process. The OS page cache is not cleared.

## Select inputs

The script generates a temporary JSONL file for each size and shape. Allow
at least 2 GiB of free temporary disk and several GiB of free RAM. The old
reader allocates large buffers outside the V8 heap. To check a small case
first, run the following command.

```sh
SIZES=10 SHAPES=many OPS=hit,range ROUNDS=1 WARM=1 node benchmarks/recall.mjs
```

- `SIZES=10,100,500,1024` sets the payload sizes in MiB. Each row reports
  the exact file size including JSON framing in `bytes`.
- `SHAPES=many,one` selects 16 KiB payloads or one large searchable string.
  Both shapes include a sibling branch and an active user and assistant turn.
  `SHAPES=blocks` puts the payload into 64 KiB text parts in a single record.
- `OPS=hit,miss,many,fallback,expand,range` selects the workloads. The only
  `hit` is at the end of the last payload. `many` matches every payload, so
  it tests the result cap only for `SHAPES=many`. `fallback` matches only the
  sibling. `expand` reads the first entry. `range` requests entries 0 to 19.
  `OPS=multi` searches for `sharedkey tailneedle`. Both terms share one
  time budget. Only the last payload contains both terms, so the check
  expects it to be the only result above the relative floor.
  `OPS=regex` matches the same tail with `tailn.edle`. `OPS=native` uses
  `siblingonly.*` to check that an entry beyond the regex engine's string
  limit does not hide a match in another entry.
- `HEAP=256` passes the same `--max-old-space-size` in MiB to both versions.
  `BASE` selects a different baseline commit. `SIDES=before,after` alternates
  the two versions. Set one side to run it alone.
- `ROUNDS=5` starts five fresh processes per side and case. `WARM=3` adds
  three more requests in each `hit` and `range` process. A process has a
  120-second timeout. Failures on the current tree set a nonzero exit code.

Run the multi-term search, oversized regex cases and longer series of
repeated calls separately from the default matrix.

```sh
SIZES=1024 OPS=multi node benchmarks/recall.mjs > benchmarks/out/multi.jsonl
SIZES=1024 SHAPES=one OPS=regex,native node benchmarks/recall.mjs > benchmarks/out/regex.jsonl
SIZES=1024 SHAPES=blocks OPS=hit WARM=0 node benchmarks/recall.mjs > benchmarks/out/blocks.jsonl
SIZES=10,100 SIDES=after OPS=hit WARM=20 node benchmarks/recall.mjs > benchmarks/out/warm.jsonl
node benchmarks/report-recall.mjs benchmarks/out/warm.jsonl
```

## Read the results

The [report](report-recall.mjs) accepts multiple non-overlapping JSONL logs.
It checks file lengths and successful output hashes across versions, rounds
and repeats. The runner records the Node version and SHA-256 of each bundle.
Each response must pass the workload checks before the runner records a
latency.

A negative search alone cannot prove that a reader indexed the entire file.
The report marks a miss as `invalid-control` when the matching tail hit
returned the wrong answer. Include `hit` in the same report as `miss`.

The TSV shows nearest-rank p50 and p95, minimum and maximum latencies in ms,
completed calls and failures. With five cold processes, p95 is the slowest
sample. Warm samples within a process are correlated. A failure before the
first response counts against cold. A later failure counts against warm.
`budget` means the search guard aborted the request. The baseline checks a
three-second deadline after loading the session. Streaming recall counts
time spent matching keywords or regexes across chunks, excluding file reads
and document preparation. Snippet rendering also falls outside the budget.
Reported latency includes all of that work.
`wrong-output` means the response failed validation. No time is imputed for
failed requests.

Memory columns are maxima in MiB. Cold peaks cover startup through the first
response. Warm peaks are cumulative process high-water marks. RSS comes from
`process.resourceUsage()` and GNU `time`. V8 heap is the largest observed
pre-GC size in `--trace-gc` or `heapUsed` at a response boundary. This is a
sampled peak, not a bound on transient allocations. Old space is not a cap on
RSS or on an individual allocation. `maxRetainedMiB` compares heap use after
forced GC before and after the series. No GC is forced between calls.
