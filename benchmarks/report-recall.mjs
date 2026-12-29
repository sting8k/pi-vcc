// node benchmarks/report-recall.mjs benchmarks/out/*.jsonl
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const runs = process.argv.slice(2).flatMap(file =>
  readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)),
);
assert(runs.length, "Supply the JSONL files from recall.mjs");
// A miss is indistinguishable from a skipped record. Invalidate that timing
// if the positive control on the same input returned the wrong answer.
const control = r => [r.heap, r.size, r.shape, r.bytes, r.side].join("/");
const skipped = new Set(runs.filter(r => r.name === "hit" && r.status === "wrong-output").map(control));
for (const row of runs) {
  if (row.name === "miss" && row.status === "ok" && skipped.has(control(row))) {
    row.status = "invalid-control";
    row.calls = [];
  }
}
const byInput = Map.groupBy(runs, row => [row.heap, row.size, row.shape, row.name].join("\t"));
const round = x => Number.isFinite(x) ? x.toFixed(1) : "-";
const max = values => round(Math.max(...values));
const fields = ["heapLimit", "MiB", "shape", "op", "side", "phase", "processes", "calls", "failures",
  "p50ms", "p95ms", "minMs", "maxMs", "peakRssMiB", "peakHeapMiB", "maxRetainedMiB"];
console.log(fields.join("\t"));
for (const [key, group] of byInput) {
  assert.equal(new Set(group.map(r => r.bytes)).size, 1, `Different inputs for ${key}`);
  const hashes = new Set(group.flatMap(r => r.calls.map(c => c.hash)));
  assert(hashes.size < 2, `Output changed for ${key}`);
  for (const [side, rows] of Map.groupBy(group, r => r.side)) {
    assert.equal(new Set(rows.map(r => r.round)).size, rows.length, `Duplicate round for ${key} ${side}`);
    for (const phase of ["cold", "warm"]) {
      const cold = phase === "cold";
      const calls = rows.flatMap(r => cold ? r.calls.slice(0, 1) : r.calls.slice(1));
      const failures = rows.filter(r => r.status !== "ok" && cold === !r.calls.length);
      if (!calls.length && !failures.length) continue;
      const errors = [...Map.groupBy(failures, r => r.status)].map(([status, list]) => `${status}=${list.length}`);
      const times = calls.map(c => c.ms).sort((a, b) => a - b);
      const percentile = p => round(times[Math.ceil(times.length * p) - 1]);
      const rss = rows.map(r => cold ? (r.calls[0]?.rss ?? r.rss) : r.rss);
      const heap = rows.map(r => cold ? (r.calls[0]?.peakHeap ?? r.peakHeap) : r.peakHeap);
      const retained = rows.map(r => r.retained).filter(Number.isFinite);
      console.log([key, side, phase, rows.length, calls.length, errors.join(",") || "-", percentile(.5), percentile(.95),
        round(times[0]), round(times.at(-1)), max(rss), max(heap), cold ? "-" : max(retained)].join("\t"));
    }
  }
}
