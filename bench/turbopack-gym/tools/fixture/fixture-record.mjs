#!/usr/bin/env node
// Assemble bench/turbopack-canary-fixture.json from fixture-bench.mjs's log and the comparison files.
//   node fixture-record.mjs <fixture.jsonl> <logs dir> <out.json> [<key>=<tag>]...
// Each pair puts fixture-bench.mjs's sweep <tag> under <key> of the record (default: fixture=fixture
// monolith=edits). A sweep of large-app-router gets the fixture's source and shape, any other the monolith's.
// Builds with task counters (GYM_TASK_STATS=1) get their execution counts, read from the run directories.
// Refuses builds of more than one machine boot, a binding whose source is not the one canary-bindings.json lists,
// a sweep whose builds are not exactly its plan's (a build repeated by a retry under the tag, a state or rep
// missing), a planned sweep without its completion line, and a sweep where only some builds have task counters.
// A log written before fixture-bench.mjs logged plans has its plan inferred from the builds, and the record
// says so (`completion`). Output mismatches are counted, not hidden.
// A binding named <name>-ship is <name>'s source built with next.js's own release profile (build.mjs); the
// record refuses one whose build does not say so, and a plain name whose build does.
// A sweep's options (--preread, --fresh-inodes, --chain-reverse, --reuse-seeds) are its plan's. A sweep that
// reused snapshots names the key of the sweep whose cold builds they are; the record must hold that sweep,
// so its builds are under the same checks (one boot, the listed sources).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNS } from "../../../../scripts/turbopack-gym/lib.mjs";
const [LOG, LOGS, OUT, ...PAIRS] = process.argv.slice(2);
const KEYS = (PAIRS.length ? PAIRS : ["fixture=fixture", "monolith=edits"]).map((x) => x.split("="));
// the functions canary-record.mjs counts
const STAT_FNS = {
  singleModuleGraphNewInner: "turbopack_core::module_graph::SingleModuleGraph::new_inner",
  moduleGraphLayerNew: "turbopack_core::module_graph::ModuleGraphLayer::new",
  moduleGraphLayerNewInner: "turbopack_core::module_graph::ModuleGraphLayer::new_inner",
  bindingUsageInfo: "turbopack_core::module_graph::binding_usage_info::compute_binding_usage_info",
  appClientReferencesChunks:
    "next_core::next_app::app_client_references_chunks::get_app_client_references_chunks",
  appEndpointOutput: "next_api::app::AppEndpoint::output",
};
const MAP = JSON.parse(
  readFileSync(new URL("../../canary-bindings.json", import.meta.url), "utf8"),
);
const logged = readFileSync(LOG, "utf8")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l))
  .filter((l) => KEYS.some(([, t]) => l.tag === t));
const marks = logged.filter((l) => l.sweep); // fixture-bench.mjs's plan and completion lines
const lines = logged.filter((l) => !l.sweep);
// the builds fixture-bench.mjs makes for a plan: "state\tbinding" -> reps
function planned({ bindings, reps, edits, chain, keep, reuseSeeds }) {
  const all = Array.from({ length: reps }, (_, i) => i);
  const want = new Map();
  for (const b of bindings) {
    // rep 0's cold build is the seed, which a sweep on reused snapshots does not build
    const cold = (chain ? [0] : all).slice(reuseSeeds ? 1 : 0);
    if (cold.length) want.set(`cold\t${b}`, cold);
    if (!chain) for (const s of ["warm", ...edits.map((e) => `warm:${e}`)]) want.set(`${s}\t${b}`, all);
    for (let i = 1; i <= chain; i++) want.set(`chain:${i}\t${b}`, all);
  }
  if (chain) want.set(`cold:chain:${chain}\t${bindings[0]}`, [0]);
  else if (keep) for (const e of edits) want.set(`cold:${e}\t${bindings[0]}`, [0]);
  return want;
}
// the plan of a sweep logged without one, from its builds
function inferPlan(tag, groups) {
  const states = [...new Set([...groups.keys()].map((k) => k.split("\t")[0]))];
  const chain = Math.max(0, ...states.map((s) => Number(s.match(/^chain:(\d+)$/)?.[1] || 0)));
  const main = groups.get([...groups.keys()].find((k) => /^(warm|chain:1)\t/.test(k)));
  if (!main) throw new Error(`sweep ${tag}: no warm or chain builds`);
  const edits = states.filter((s) => /^warm:/.test(s)).map((s) => s.slice(5));
  const extra = [...groups.keys()].find((k) => /^cold:/.test(k));
  const first = extra?.split("\t")[1];
  const bindings = [...new Set([...groups.keys()].map((k) => k.split("\t")[1]))];
  return {
    bindings: first ? [first, ...bindings.filter((b) => b !== first)] : bindings,
    reps: Math.max(...main.map((l) => l.rep)) + 1,
    edits,
    chain,
    keep: !chain && !!extra,
  };
}
for (const [, t] of KEYS)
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
  const ship = l.binding.endsWith("-ship");
  const e = MAP.bindings[l.binding.replace(/-ship$/, "")];
  const src = l.bindingSource;
  if (!e || src.diffSha256 !== e.diffSha256 || src.head !== MAP.head)
    throw new Error(
      `run ${l.id}: binding ${l.binding} (${src.head}, ${src.diffSha256}) is not the listed source`,
    );
  if ((src.profile === "ship") !== ship)
    throw new Error(
      `run ${l.id}: binding ${l.binding} was built with the ${src.profile || "gym"} profile`,
    );
  bindings[l.binding] = {
    patches: e.patches,
    head: src.head,
    diffSha256: src.diffSha256,
    ...(ship ? { profile: "ship" } : {}),
  };
}
// per build, how often each counted function started executing and how many tasks the build created; a sweep has
// counters for every build or for none
const hasCounters = (l) => existsSync(join(RUNS, l.id, "task-stats.json"));
function taskCounts(ls) {
  const fs = ls.map((l) => join(RUNS, l.id, "task-stats.json"));
  if (!ls.some(hasCounters)) return {};
  const sts = fs.map((f) => JSON.parse(readFileSync(f, "utf8")));
  return {
    executionsTotalRuns: sts.map((st) => Object.values(st).reduce((x, v) => x + v.executions, 0)),
    // null when the build's counters have no cache misses at all (a binding without that counter)
    tasksCreatedTotalRuns: sts.map((st) =>
      Object.values(st).some((v) => v.cache_miss !== undefined)
        ? Object.values(st).reduce((x, v) => x + (v.cache_miss ?? 0), 0)
        : null,
    ),
    executionsRuns: Object.fromEntries(
      Object.keys(STAT_FNS).map((k) => [k, sts.map((st) => st[STAT_FNS[k]]?.executions ?? 0)]),
    ),
  };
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
  // the builds are exactly the plan's: a sweep interrupted, or run again under its tag (which appends), is not
  const plans = marks.filter((l) => l.tag === tag && l.sweep === "plan");
  const done = marks.filter((l) => l.tag === tag && l.sweep === "done");
  if (plans.length > 1) throw new Error(`sweep ${tag}: run ${plans.length} times under its tag`);
  if (plans.length && done.length !== 1) throw new Error(`sweep ${tag} did not finish`);
  const want = planned(plans[0] || inferPlan(tag, groups));
  for (const k of new Set([...want.keys(), ...groups.keys()])) {
    const [state, binding] = k.split("\t");
    const reps = (groups.get(k) || []).map((l) => l.rep).sort((x, y) => x - y);
    if (new Set(reps).size !== reps.length)
      throw new Error(`sweep ${tag}: ${state} ${binding} has a rep built more than once (${reps})`);
    if (reps.join() !== (want.get(k) || []).join())
      throw new Error(
        `sweep ${tag}: builds of ${state} ${binding} are reps [${reps}], the plan has [${want.get(k) || []}]`,
      );
  }
  const counted = mine.filter(hasCounters).length;
  if (counted && counted !== mine.length)
    throw new Error(`sweep ${tag}: ${counted} of ${mine.length} builds have task counters`);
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
      ...(ls.every((l) => l.cacheGiB != null)
        ? { cacheGiBRuns: ls.map((l) => l.cacheGiB) }
        : {}),
      ...taskCounts(ls),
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
    // a chain's cold build of its last tree (cold:chain:K) is not an edit
    const m = l.state.match(/^(?:cold|warm):(?!chain:)(.+)$/);
    if (!m) continue;
    edits[m[1]] ||= {
      what: l.what,
      changedFilesAgainstPristine: json(`changed-${app}-${m[1]}.json`),
    };
  }
  // the sweep whose cold builds the warm state is: its own, or with --reuse-seeds an earlier one
  const { preread, freshInodes, chainReverse, reuseSeeds } = plans[0] || {};
  const seedTags = [...new Set(mine.filter((l) => l.seed).map((l) => l.seed.tag))];
  if (reuseSeeds && (seedTags.length !== 1 || seedTags[0] === tag))
    throw new Error(`sweep ${tag}: reused snapshots of sweeps [${seedTags}]`);
  if (!reuseSeeds && seedTags.some((t) => t !== tag))
    throw new Error(`sweep ${tag}: builds on snapshots of sweeps [${seedTags}] without --reuse-seeds`);
  const seedKey = KEYS.find(([, t]) => t === seedTags[0])?.[0];
  if (reuseSeeds && !seedKey)
    throw new Error(
      `sweep ${tag}: its snapshots are of sweep ${seedTags[0]}, which is not in this record`,
    );
  for (const l of reuseSeeds ? mine.filter((l) => l.seed) : [])
    if (
      !lines.some(
        (s) =>
          s.tag === l.seed.tag &&
          s.id === l.seed.id &&
          s.state === "cold" &&
          s.binding === l.binding,
      )
    )
      throw new Error(
        `run ${l.id}: its snapshot ${l.seed.id} is not a cold build of ${l.binding} in sweep ${l.seed.tag}`,
      );
  const options = {
    ...(preread ? { preread: true } : {}),
    ...(freshInodes ? { freshInodes: true } : {}),
    ...(chainReverse ? { chainReverse: true } : {}),
    ...(reuseSeeds ? { seedsOfSweep: seedKey } : {}),
  };
  apps[tag] = {
    app,
    completion: plans.length ? "the bench's completion line" : "inferred from the builds",
    ...(Object.keys(options).length ? { options } : {}),
    cpus: mine[0].cpus,
    buildIdPinned: mine[0].output.buildIdPinned,
    outputsPerTree: Object.fromEntries([...byTree].map(([t, s]) => [t, s.size])),
    twoColdBuildsOfTheUneditedTree: json(`changed-${app}-pristine-again.json`),
    edits,
    ...(cells.some((c) => c.executionsRuns) ? { executionsCounted: true } : {}),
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
    "next build --experimental-build-mode=compile, one build at a time on the CPUs given; run-turbopack from trace-build. cold: no .next. warm: the binding's .next of the unedited tree restored first. warm:<edit>: the same after the edit. Output fingerprints as bench.mjs's with the build id replaced. A sweep's options: preread, a restored snapshot's cache files are read once before the build (a reflink copy has new inodes, so none of its pages are in the page cache); freshInodes, before each chain step after the first .next is replaced by a reflink copy of itself; chainReverse, the chain's pages are edited in reverse order; seedsOfSweep, the snapshots are those of that sweep's cold builds",
  bindings,
  ...(Object.values(apps).some((x) => x.executionsCounted)
    ? {
        taskCounters: {
          note: "GYM_TASK_STATS=1: Turbopack's task counters are on, which costs time; compare these builds only with each other. executions: how often a task started executing; tasksCreated: Turbopack's own cache_miss counter, the calls for which no task existed yet",
          functions: STAT_FNS,
        },
      }
    : {}),
  ...Object.fromEntries(
    KEYS.map(([key, tag]) => [
      key,
      apps[tag].app === "large-app-router"
        ? {
            source: `vercel/next.js bench/large-app-router at ${(readFileSync(join(LOGS, "fixture-source-commit.txt"), "utf8") || "").trim()}, generated with its defaults`,
            standaloneChange:
              "package.json only: next from workspace:* to the release, react and react-dom added at the gym app's versions, and that app's devDependencies (typescript, @types/react, @types/node); the workspace provides these upstream",
            shape: json("fixture-shape.json"),
            ...apps[tag],
          }
        : { shape: (({ out: _o, ...m }) => m)(json("monolith.json")), ...apps[tag] },
    ]),
  ),
};
const s = JSON.stringify(rec, null, 1);
if (/\/home\/|\/mnt\/|ip-\d|i-0[0-9a-f]{8}/.test(s))
  throw new Error("a private path or id in the record");
writeFileSync(OUT, s + "\n");
console.log(`wrote ${OUT}`);
