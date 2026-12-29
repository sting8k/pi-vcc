import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const mib = 1024 * 1024;
const baseline = process.env.BASE ?? "44b8f05007974d6ca25698caecbb7332317c536c";
const heap = Number(process.env.HEAP ?? 256);
const rounds = Number(process.env.ROUNDS ?? 5);
const workloads = {
  hit: { kind: "search", query: "tailneedle" },
  multi: { kind: "search", query: "sharedkey tailneedle" },
  regex: { kind: "search", query: "tailn.edle" },
  native: { kind: "search", query: "siblingonly.*" },
  miss: { kind: "search", query: "notfoundanywhere" },
  many: { kind: "search", query: "sharedkey" },
  fallback: { kind: "search", query: "siblingonly" },
  expand: { kind: "expand", indices: [0] },
  range: { kind: "range", range: [0, 19] },
};

function generate(file, size, shape) {
  const fd = openSync(file, "w");
  const line = (value) => writeSync(fd, JSON.stringify(value) + "\n");
  const block = "event: id=46, key=12. item=35; ok | data bytes=170, status=200. ".repeat(32);
  const chunk = block.repeat(512);
  const count = shape === "many" ? size * 64 : 1;
  const payload = size * mib / count;
  const entry = (i, role, content) => ({ type: "message", id: `m${i}`, parentId: i ? `m${i-1}` : null, message: { role, content } });
  try {
    for (let i = 0; i < count; i++) {
      const [head, tail] = JSON.stringify(entry(i, "assistant", [{type: "text", text: "@"}])).split("@");
      writeSync(fd, head + "sharedkey ");
      const step = shape === "blocks" ? 64 * 1024 : chunk.length;
      for (let left = payload; left > 0; left -= step) {
        if (shape === "blocks" && left < payload) writeSync(fd, '"},{"type":"text","text":"');
        writeSync(fd, chunk.slice(0, Math.min(left, step)));
      }
      writeSync(fd, (i === count - 1 ? "tailneedle" : "") + tail + "\n");
    }
    line({ ...entry(count, "assistant", "siblingonly"), id: "side" });
    line(entry(count, "user", "current question"));
    line(entry(count + 1, "assistant", "current call"));
  } finally { closeSync(fd); }
  return count;
}

function verify(name, text, count, bytes) {
  switch (name) {
    case "regex":
    case "hit": assert(text.includes(`#${count-1} [assistant]`) && text.endsWith("tailneedle")); break;
    case "multi":
      // Only the last payload matches both terms and survives the relative floor.
      assert(text.startsWith("1 matches") && text.includes(`#${count-1} [assistant] sharedkey`));
      break;
    case "miss": assert.equal(text, 'No matches for "notfoundanywhere" in session history.'); break;
    case "many": assert(text.includes(count > 50 ? `of ${count} matches` : "1 matches") && text.includes("sharedkey")); break;
    case "native":
    case "fallback":
      assert(text.includes("edited or retried") && text.includes(`#${count} [assistant] siblingonly`));
      if (name === "native" && count === 1 && bytes > constants.MAX_STRING_LENGTH) {
        assert(text.includes("exceed the JavaScript string limit"));
      }
      break;
    case "expand": assert(text.includes("#0 [assistant] sharedkey") && (count > 1 || text.includes("clipped at 50 KB"))); break;
    case "range": assert(text.startsWith("Range #0..") && text.includes("#0 [assistant] sharedkey")); break;
  }
}

async function child(bundle, file, count, name, repeats) {
  const { openRecallView, runRecall } = await import(pathToFileURL(bundle));
  const branch = Array.from({length: count + 2}, (_, i) => ({id: `m${i}`}));
  const manager = { getBranch: () => branch };
  const hints = { skipCurrentTurn: true, nextPage: () => "", outOfRange: () => "" };
  const request = { action: { ...workloads[name], page: 1 }, scope: "lineage" };
  const bytes = statSync(file).size;
  global.gc();
  const initial = process.memoryUsage().heapUsed;
  for (let i = 0; i <= repeats; i++) {
    const start = performance.now();
    const text = runRecall(request, openRecallView(file, request.scope, manager), hints);
    const ms = performance.now() - start;
    const used = process.memoryUsage().heapUsed;
    const rss = process.resourceUsage().maxRSS / 1024;
    verify(name, text, count, bytes);
    const hash = createHash("sha256").update(text).digest("hex");
    writeSync(1, `\nCALL ${JSON.stringify({ms, used, rss, hash})}\n`);
  }
  global.gc();
  writeSync(1, `\nRETAINED ${process.memoryUsage().heapUsed - initial}\n`);
}

function measure(bundle, file, count, name, repeats) {
  const args = [`--max-old-space-size=${heap}`, "--expose-gc", "--trace-gc", process.argv[1], "child", bundle, file, count, name, repeats];
  const result = spawnSync("/usr/bin/time", ["-f", "PEAK_RSS %M", "timeout", "120", process.execPath, ...args], {
    encoding: "utf8", maxBuffer: 32 * mib,
  });
  if (result.error) throw result.error;
  const calls = [];
  let peakHeap = 0;
  for (const line of result.stdout.split("\n")) {
    // Synchronous recall blocks JS timers. Sample used heap before each GC
    // and at return; GNU time reports the kernel RSS high water even on OOM.
    const gc = line.match(/ (\d+(?:\.\d+)?) \([\d.]+\) -> /);
    if (gc) peakHeap = Math.max(peakHeap, Number(gc[1]));
    if (line.startsWith("CALL ")) {
      const call = JSON.parse(line.slice(5));
      peakHeap = Math.max(peakHeap, call.used / mib);
      calls.push({ ms: call.ms, rss: call.rss, peakHeap, hash: call.hash });
    }
  }
  const rss = Number(result.stderr.match(/PEAK_RSS (\d+)/)?.[1]) / 1024;
  const retained = Number(result.stdout.match(/RETAINED (-?\d+)/)?.[1]) / mib;
  const status = result.status === 0 && calls.length === repeats + 1 ? "ok" :
    /heap out of memory|Allocation failed/i.test(result.stderr) ? "OOM" :
    result.status === 124 ? "timeout" : /Search aborted/.test(result.stderr) ? "budget" :
    /AssertionError/.test(result.stderr) ? "wrong-output" : "error";
  if (status === "error") console.error(result.stderr.slice(-1000));
  assert(Number.isFinite(rss) && peakHeap > 0, "missing RSS or heap measurements");
  return { status, rss, peakHeap, retained, calls };
}

function main() {
  const dir = mkdtempSync(join(tmpdir(), "vcc-bench-"));
  const file = join(dir, "session.jsonl");
  try {
    const archive = execFileSync("git", ["archive", baseline, "src"]);
    execFileSync("tar", ["-xf", "-", "-C", dir], { input: archive });
    const sides = (process.env.SIDES ?? "before,after").split(",");
    const bundles = new Map();
    for (const side of sides) {
      assert(["before", "after"].includes(side));
      const root = side === "before" ? dir : process.cwd();
      const bundle = join(dir, `${side}.mjs`);
      execFileSync("bun", ["build", join(root, "src/core/recall-run.ts"), "--target=node", `--outfile=${bundle}`]);
      bundles.set(side, createHash("sha256").update(readFileSync(bundle)).digest("hex"));
    }
    for (const size of (process.env.SIZES ?? "10,100,500,1024").split(",").map(Number)) {
      for (const shape of (process.env.SHAPES ?? "many,one").split(",")) {
        assert(["one", "many", "blocks"].includes(shape) && Number.isInteger(size) && size > 0);
        const count = generate(file, size, shape);
        const bytes = statSync(file).size;
        for (const name of (process.env.OPS ?? "hit,miss,many,fallback,expand,range").split(",")) {
          assert(Object.hasOwn(workloads, name));
          const repeats = name === "hit" || name === "range" ? Number(process.env.WARM ?? 3) : 0;
          let hash;
          for (let round = 1; round <= rounds; round++) {
            for (const side of sides) {
              const row = measure(`${dir}/${side}.mjs`, file, count, name, repeats);
              for (const call of row.calls) {
                hash ??= call.hash;
                assert.equal(call.hash, hash, `output changed: ${side} ${shape} ${size} ${name}`);
              }
              console.log(JSON.stringify({size, shape, bytes, count, name, round, side, heap,
                node: process.version, bundle: bundles.get(side), ...row}));
              if (side === "after" && row.status !== "ok") process.exitCode = 1;
            }
          }
        }
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (process.argv[2] === "child") {
  const [, , , bundle, file, count, name, repeats] = process.argv;
  await child(bundle, file, Number(count), name, Number(repeats));
} else main();
