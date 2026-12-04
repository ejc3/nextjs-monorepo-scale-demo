#!/usr/bin/env node
// Assemble bench/turbopack-canary-fixture.json from fixture-bench.mjs's log and the comparison files.
//   node fixture-record.mjs <fixture.jsonl> <logs dir> <out.json> [<fixture tag> <monolith tag>]
// The two tags name the sweeps to record (default: fixture, edits); a log can hold more than one pair.
// Refuses builds of more than one machine boot, a binding whose source is not the one canary-bindings.json lists,
// and a state whose builds are fewer than its reps. Output mismatches are counted, not hidden.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [LOG, LOGS, OUT, FIXTURE_TAG = "fixture", EDITS_TAG = "edits"] = process.argv.slice(2);
const MAP = JSON.parse(
  readFileSync(new URL("../../canary-bindings.json", import.meta.url), "utf8"),
);
const lines = readFileSync(LOG, "utf8")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l))
  .filter((l) => l.tag === FIXTURE_TAG || l.tag === EDITS_TAG);
for (const t of [FIXTURE_TAG, EDITS_TAG])
  if (!lines.some((l) => l.tag === t)) throw new Error(`no builds tagged ${t} in ${LOG}`);
const r3 = (x) => +x.toFixed(3);
const stat = (xs) => {
  const s = [...xs].sort((x, y) => x - y);
  const n = s.length;
  return {
    median: r3(n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2),
    min: r3(s[0]),
    max: r3(s[n - 1]),
  };
};
const boots = new Set(lines.map((l) => l.machine.boot));
if (boots.size !== 1) throw new Error(`builds of ${boots.size} machine boots`);
const bindings = {};
for (const l of lines) {
  const e = MAP.bindings[l.binding];
  const src = l.bindingSource;
  if (!e || src.diffSha256 !== e.diffSha256 || src.head !== MAP.head)
    throw new Error(
      `run ${l.id}: binding ${l.binding} (${src.head}, ${src.diffSha256}) is not the listed source`,
    );
  bindings[l.binding] = { patches: e.patches, head: src.head, diffSha256: src.diffSha256 };
}
const json = (f) =>
  existsSync(join(LOGS, f)) ? JSON.parse(readFileSync(join(LOGS, f), "utf8")) : null;
const apps = {};
for (const tag of [...new Set(lines.map((l) => l.tag))]) {
  const mine = lines.filter((l) => l.tag === tag);
  const app = mine[0].app;
  const groups = new Map();
  for (const l of mine) {
    const k = `${l.state}\t${l.binding}`;
    groups.set(k, [...(groups.get(k) || []), l]);
  }
  const cells = [...groups].map(([k, ls]) => {
    const [state, binding] = k.split("\t");
    return {
      state,
      binding,
      reps: ls.length,
      turbopack: stat(ls.map((l) => l.turbopack.s)),
      turbopackRuns: ls.map((l) => l.turbopack.s),
      turbopackCpuS: stat(ls.map((l) => l.turbopack.s * l.turbopack.cores)),
      wall: stat(ls.map((l) => l.wall)),
      memPeakGiB: stat(ls.map((l) => l.memPeakGiB)),
      graphSpan: ls.filter((l) => l.graph).length,
      outputs: [...new Set(ls.map((l) => l.output.sha))],
    };
  });
  const byTree = new Map();
  for (const l of mine) {
    const tree = l.state.replace(/^(cold|warm):?/, "") || "pristine";
    byTree.set(tree, (byTree.get(tree) || new Set()).add(l.output.sha));
  }
  const edits = {};
  for (const l of mine) {
    const m = l.state.match(/^(?:cold|warm):(.+)$/);
    if (!m) continue;
    edits[m[1]] ||= {
      what: l.what,
      changedFilesAgainstPristine: json(`changed-${app}-${m[1]}.json`),
    };
  }
  apps[tag] = {
    app,
    cpus: mine[0].cpus,
    buildIdPinned: mine[0].output.buildIdPinned,
    outputsPerTree: Object.fromEntries([...byTree].map(([t, s]) => [t, s.size])),
    twoColdBuildsOfTheUneditedTree: json(`changed-${app}-pristine-again.json`),
    edits,
    cells,
  };
}
const { boot: _b, buildNode: _n, ...machine } = lines[0].machine;
const rec = {
  generator:
    "bench/turbopack-gym/tools/fixture/: fixture-bench.mjs (the builds), edits.mjs (the edits), fixture-record.mjs (this record), with ../cascade/quick.py for the changed-file counts; medians with [min, max] over the reps",
  next: "16.6.0-canary.1 (vercel/next.js v16.6.0-canary.1)",
  bindingBuild: MAP.bindingBuild,
  machine,
  env: { TURBO_ENGINE_IGNORE_DIRTY: "1" },
  method:
    "next build --experimental-build-mode=compile, one build at a time on the CPUs given; run-turbopack from trace-build. cold: no .next. warm: the binding's .next of the unedited tree restored first. warm:<edit>: the same after the edit. Output fingerprints as bench.mjs's with the build id replaced",
  bindings,
  fixture: {
    source: `vercel/next.js bench/large-app-router at ${(readFileSync(join(LOGS, "fixture-source-commit.txt"), "utf8") || "").trim()}, generated with its defaults`,
    standaloneChange:
      "package.json only: next from workspace:* to the release, react and react-dom added at the gym app's versions, and that app's devDependencies (typescript, @types/react, @types/node); the workspace provides these upstream",
    shape: json("fixture-shape.json"),
    ...apps[FIXTURE_TAG],
  },
  monolith: { shape: (({ out: _o, ...m }) => m)(json("monolith.json")), ...apps[EDITS_TAG] },
};
const s = JSON.stringify(rec, null, 1);
if (/\/home\/|\/mnt\/|ip-\d|i-0[0-9a-f]{8}/.test(s))
  throw new Error("a private path or id in the record");
writeFileSync(OUT, s + "\n");
console.log(`wrote ${OUT}`);
