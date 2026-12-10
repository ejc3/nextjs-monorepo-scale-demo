#!/usr/bin/env node
// Assemble a record of gym sweeps taken on another Next.js release than v16.4.0 (setup.mjs
// --tag), where record.mjs does not apply: its checks name v16.4.0's bindings. Run it on the
// box that measured, since it reads every run.json and each binding's store entry.
//
//   node scripts/turbopack-gym/canary-record.mjs --out bench/<name>.json [--tags a,b]
//     [--task-counts <tag>] [--profile <name>=<profile json>]... [--next <text>]
//
// --tags:        drift.mjs sweep tags; the newest sweep of each. Cells are medians with
//                [min, max] over the reps, and each cell lists its builds' compile times.
// --task-counts: a sweep run with GYM_TASK_STATS=1: per build, how often the graph task and
//                the per-route functions started executing.
// --ab:          the tag of a paired A/B in ab.mjs's log (ab.jsonl); the newest with that tag.
//                Both sides' builds become cells; the A/B's app may differ from the sweeps'.
// --profile:     the JSON printed by warm-profile.mjs or profile.mjs for one build, whose
//                run directory holds perf-attrib.py's attrib.json.
// The patches inside each binding are read from bench/turbopack-gym/canary-bindings.json,
// with the source diff hash they were measured as; a binding that is not listed there, or
// whose runs loaded another source, is refused.
//
// Like drift.mjs record, it counts the attempt that finished each point of a resumed sweep.
// It refuses: a sweep that did not complete; builds of one binding name from more than one
// source (head and diff hash, as each run saved them); a build on other CPUs than the plan's
// or without TURBO_ENGINE_IGNORE_DIRTY; page-data workers other than the plan's, or two
// settings of them in one record; task counters in a --tags sweep or their absence in
// the --task-counts one; more than one machine boot over attempts, seeds and builds; and an
// app tree that is no longer the sweep's pristine one.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { appTreeHash } from "./bench.mjs";
import { countedRuns } from "./drift.mjs";
import { APPS, RESULTS, RUNS, localApp, pageWorkersEnv, parseArgs } from "./lib.mjs";

const a = parseArgs(process.argv.slice(2), {
  out: 1,
  tags: 1,
  "task-counts": 1,
  ab: "list",
  profile: "list",
  next: 1,
});
if (!a.out || !(a.tags || a["task-counts"] || a.ab))
  throw new Error("usage: canary-record.mjs --out <file> [--tags a,b] [--task-counts c]");
const MAP = JSON.parse(
  readFileSync(new URL("../../bench/turbopack-gym/canary-bindings.json", import.meta.url), "utf8"),
);

const lines = (f) =>
  existsSync(f)
    ? readFileSync(f, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
// every run a record reads (sweeps, A/Bs, profiles) is of a generated app: a registered
// app's run carries localApp, and its name is refused too
const run = (id) => {
  const r = JSON.parse(readFileSync(join(RUNS, id, "run.json"), "utf8"));
  if (r.localApp || (r.app && (localApp(r.app) || localApp(join(APPS, r.app)))))
    throw new Error(`run ${id} built a registered app (${r.app}): records name generated apps`);
  return r;
};
const r3 = (x) => +x.toFixed(3);
const stat = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((x, y) => x - y);
  const n = s.length;
  return {
    median: r3(n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2),
    min: r3(s[0]),
    max: r3(s[n - 1]),
  };
};

// What each binding name was built from, taken from the runs themselves (bench.mjs saves the
// source head and diff hash of the binding a build loaded), never from the binding store as
// it is now: a name rebuilt since the sweep must not relabel the sweep's builds.
const bindings = {};
function bind(r) {
  const ship = r.binding.endsWith("-ship");
  const plain = r.binding.replace(/-(fp|ship)$/, "");
  if (!(plain in MAP.bindings))
    throw new Error(`binding ${r.binding} is not in bench/turbopack-gym/canary-bindings.json`);
  const entry = MAP.bindings[plain];
  const src = { head: r.bindingSource?.head ?? null, diffSha256: r.bindingSource?.diffSha256 };
  // The patch list is credited only to the source it was written down for: a name rebuilt
  // with other edits has another diff. setup.mjs's base-fp records no head.
  if (src.diffSha256 !== entry.diffSha256 || (src.head !== null && src.head !== MAP.head))
    throw new Error(
      `run ${r.id}: binding ${r.binding} (head ${src.head}, diff ${src.diffSha256}) is not the source canary-bindings.json lists for it (${entry.diffSha256})`,
    );
  if ((r.bindingSource?.profile === "ship") !== ship)
    throw new Error(
      `run ${r.id}: binding ${r.binding} was built with the ${r.bindingSource?.profile || "gym"} profile`,
    );
  const had = bindings[r.binding];
  if (had && (had.head !== src.head || had.diffSha256 !== src.diffSha256))
    throw new Error(`run ${r.id}: binding ${r.binding} was built from another source than before`);
  bindings[r.binding] = {
    patches: entry.patches,
    ...src,
    framePointers: /-fp$/.test(r.binding),
    ...(ship ? { profile: "ship" } : {}),
  };
}

const PHASES = ["turbopack", "graph", "entrypoints", "emit", "persistence", "compaction"];
const cpuS = (r) => r.turbopack.s * r.turbopack.cores;
function cellOf(rs) {
  const c = {
    reps: rs.length,
    wall: stat(rs.map((r) => r.wall)),
    cores: stat(rs.map((r) => r.turbopack.cores)),
    memPeakGiB: stat(rs.map((r) => r.memPeakGiB)),
  };
  for (const p of PHASES) c[p] = stat(rs.filter((r) => r[p]).map((r) => r[p].s));
  c.turbopackCpuS = stat(rs.map(cpuS));
  c.turbopackRuns = rs.map((r) => r.turbopack.s);
  c.outputs = [...new Set(rs.map((r) => r.output.sha))];
  return c;
}

const plans = lines(join(RESULTS, "drift-plans.jsonl"));
const done = lines(join(RESULTS, "drift-sweeps.jsonl"));
const log = lines(join(RESULTS, "drift.jsonl"));
const boots = new Set();
const pristine = new Set();
const workers = new Set();
let machine = null;
function sweepOf(tag, taskStats) {
  const plan = plans.filter((p) => p.tag === tag).at(-1);
  if (!plan) throw new Error(`no sweep tagged ${tag}`);
  const fin = done.find((s) => s.sweep === plan.sweep);
  if (!fin) throw new Error(`sweep ${tag} did not complete`);
  pristine.add(fin.pristine);
  const attempts = log.filter((l) => l.sweep === plan.sweep && l.mode === "attempt");
  if (!attempts.length) throw new Error(`sweep ${tag} has no attempt line in drift.jsonl`);
  for (const l of attempts) boots.add(l.machine.boot);
  machine ||= attempts[0]?.machine;
  // seeds and builds of the attempt that finished each point
  const counted = countedRuns(log, plan.sweep);
  // the page-data worker pool changes timing and the output: one setting for the whole record
  workers.add(plan.pageWorkers || "default");
  const workersEnv = pageWorkersEnv(plan.pageWorkers || "default", plan.cpus);
  for (const l of counted) {
    l.run = run(l.id);
    const r = l.run;
    boots.add(r.machine.boot);
    if (l.binding !== r.binding) throw new Error(`run ${r.id}: the log names another binding`);
    if (r.cpus !== plan.cpus) throw new Error(`run ${r.id} ran on ${r.cpus}, not ${plan.cpus}`);
    if (r.env?.TURBO_ENGINE_IGNORE_DIRTY !== "1")
      throw new Error(`run ${r.id} ran without TURBO_ENGINE_IGNORE_DIRTY`);
    if (r.env?.CIRCLE_NODE_TOTAL !== workersEnv.CIRCLE_NODE_TOTAL)
      throw new Error(
        `run ${r.id}: page-data workers are not the plan's ${plan.pageWorkers || "default"}`,
      );
    if (!!r.taskStats !== taskStats)
      throw new Error(
        `run ${r.id}: task counters are ${r.taskStats ? "on" : "off"}; a timing sweep has them off, the --task-counts sweep on`,
      );
    bind(r);
  }
  const builds = counted.filter((l) => ["warm", "cold", "off"].includes(l.mode));
  return { plan, fin, attempts: attempts.length, builds };
}

const sweeps = {};
for (const tag of (a.tags || "").split(",").filter(Boolean)) {
  const { plan, fin, attempts, builds } = sweepOf(tag, false);
  const groups = new Map();
  for (const l of builds) {
    const k = `${l.n}\t${l.mode}\t${l.binding}`;
    groups.set(k, [...(groups.get(k) || []), l.run]);
  }
  const cells = [...groups].map(([k, rs]) => {
    const [n, mode, binding] = k.split("\t");
    return { n: +n, mode, binding, ...cellOf(rs) };
  });
  cells.sort(
    (x, y) => x.n - y.n || x.mode.localeCompare(y.mode) || x.binding.localeCompare(y.binding),
  );
  sweeps[tag] = {
    sweep: plan.sweep,
    edit: plan.edit,
    app: plan.app,
    cpus: plan.cpus,
    points: plan.points,
    modes: plan.modes,
    reps: plan.reps,
    mismatches: fin.mismatches.length,
    attempts,
    cells,
  };
}

// Function names as Turbopack's task statistics spell them.
const STAT_FNS = {
  graphNewWithEntries: "turbopack_core::module_graph::SingleModuleGraph::new_with_entries",
  clientReferencesForEndpoint:
    "next_api::module_graph::ClientReferencesGraph::get_client_references_for_endpoint",
  nextDynamicImportsForEndpoint:
    "next_api::module_graph::NextDynamicGraph::get_next_dynamic_imports_for_endpoint",
  serverActionsForEndpoint:
    "next_api::module_graph::ServerActionsGraph::get_server_actions_for_endpoint",
  appEntryChunks: "next_api::app::AppEndpoint::app_entry_chunks",
  appClientReferencesChunks:
    "next_core::next_app::app_client_references_chunks::get_app_client_references_chunks",
  appEndpointOutput: "next_api::app::AppEndpoint::output",
  moduleGraphLayerNew: "turbopack_core::module_graph::ModuleGraphLayer::new",
  moduleGraphLayerNewInner: "turbopack_core::module_graph::ModuleGraphLayer::new_inner",
  bindingUsageInfo: "turbopack_core::module_graph::binding_usage_info::compute_binding_usage_info",
  moduleBatchGroupNew: "turbopack_core::module_graph::module_batch::ModuleBatchGroup::new",
  makeChunks: "turbopack_core::chunk::chunking::make_chunks",
};
let taskCounts;
if (a["task-counts"]) {
  const { plan, fin, builds } = sweepOf(a["task-counts"], true);
  taskCounts = {
    sweep: plan.sweep,
    note: "GYM_TASK_STATS=1: Turbopack's task counters are on, which costs time; compare these builds only with each other",
    edit: plan.edit,
    app: plan.app,
    cpus: plan.cpus,
    points: plan.points,
    modes: plan.modes,
    reps: plan.reps,
    mismatches: fin.mismatches.length,
    functions: STAT_FNS,
    builds: builds.map((l) => {
      const f = join(RUNS, l.id, "task-stats.json");
      if (!l.run.taskStats || !existsSync(f)) throw new Error(`run ${l.id} has no task counts`);
      const st = JSON.parse(readFileSync(f, "utf8"));
      // a function that never ran in a build is absent from its statistics
      const executions = Object.fromEntries(
        Object.entries(STAT_FNS).map(([k, name]) => [k, st[name]?.executions ?? 0]),
      );
      return {
        n: l.n,
        mode: l.mode,
        binding: l.binding,
        rep: l.rep,
        turbopack: l.run.turbopack.s,
        turbopackCpuS: +cpuS(l.run).toFixed(1),
        executionsTotal: Object.values(st).reduce((x, v) => x + v.executions, 0),
        executions,
        output: l.run.output.sha,
      };
    }),
  };
}

const ab = [];
for (const tag of a.ab || []) {
  const line = lines(join(RESULTS, "ab.jsonl"))
    .filter((l) => l.tag === tag)
    .at(-1);
  if (!line) throw new Error(`no A/B tagged ${tag}`);
  const side = (i) =>
    line.runs.map((pair) => {
      const r = run(pair[i]);
      boots.add(r.machine.boot);
      machine ||= r.machine;
      if (r.taskStats) throw new Error(`run ${r.id}: task counters are on in an A/B`);
      // lanes swap every rep
      if (!line.lanes.includes(r.cpus)) throw new Error(`run ${r.id} ran on ${r.cpus}`);
      bind(r);
      return r;
    });
  const A = side(0);
  const B = side(1);
  const apps = new Set([...A, ...B].map((r) => r.appHash));
  if (apps.size !== 1) throw new Error(`A/B ${tag} built ${apps.size} app trees`);
  const { runs: _runs, machine: _machine, host: _host, when: _when, ...rest } = line;
  ab.push({
    ...rest,
    appHash: [...apps][0],
    a: { ...line.a, ...cellOf(A) },
    b: { ...line.b, ...cellOf(B) },
  });
}

const profiles = {};
for (const spec of a.profile || []) {
  const [name, file] = spec.split(/=(.*)/s);
  const w = JSON.parse(readFileSync(file, "utf8"));
  const at = JSON.parse(readFileSync(join(w.outDir, "attrib.json"), "utf8"));
  // profile.mjs prints its build's run id; warm-profile.mjs the build's fields themselves
  const r = w.run ? run(w.run) : null;
  const built = r ?? { id: name, binding: w.binding, bindingSource: w.bindingSource };
  if (r) boots.add(r.machine.boot);
  if (r) bind(r);
  else if (!(built.binding.replace(/-(fp|ship)$/, "") in MAP.bindings))
    throw new Error(`binding ${built.binding} is not in bench/turbopack-gym/canary-bindings.json`);
  profiles[name] = {
    binding: built.binding,
    cpus: r?.cpus ?? w.cpus,
    build: w.edit ? `warm, ${w.edit} edit of ${w.n} module(s)` : "cold",
    wall: r?.wall ?? w.wall,
    turbopack: r?.turbopack ?? w.turbopack,
    cpuS: at.cpuS,
    coresBusy: at.coresBusy,
    phases: at.phases,
    groups: at.groups,
    byTaskFunction: at.byTaskFunction.slice(0, 20),
    byLeaf: at.byLeaf.slice(0, 20),
    serial: at.serial,
    serialTotalS: at.serialTotalS,
    timelineBucketS: at.timelineBucketS ?? 0.05,
    timeline: at.timeline,
  };
}

if (boots.size !== 1) throw new Error(`the sweeps span ${boots.size} machine boots`);
if (workers.size !== 1)
  throw new Error(`the sweeps mix page-data worker settings (${[...workers].join(", ")})`);
if (pristine.size !== 1) throw new Error(`the sweeps started from ${pristine.size} app trees`);
const apps = [...Object.values(sweeps), ...(taskCounts ? [taskCounts] : [])].map((x) => x.app);
if (!apps.length) throw new Error("a record needs a sweep (--tags or --task-counts)");
if (apps.some((x) => localApp(x) || localApp(join(APPS, x))))
  throw new Error("a sweep built a registered app: records name generated apps");
const appDir = join(APPS, apps[0]);
if (apps.some((x) => join(APPS, x) !== appDir))
  throw new Error("the sweeps built more than one app");
// monolith.json describes the tree as it is now: it must still be the tree the sweeps built
if (appTreeHash(appDir) !== [...pristine][0])
  throw new Error(`${appDir} is not the sweeps' pristine tree any more`);
const app = JSON.parse(readFileSync(join(appDir, "monolith.json"), "utf8"));
const { boot: _boot, buildNode: _buildNode, ...machinePub } = machine;
const rec = {
  generator:
    "scripts/turbopack-gym/canary-record.mjs over drift.mjs sweeps of one machine boot; medians with [min, max] over the reps",
  next: a.next || app.next,
  bindingBuild: MAP.bindingBuild,
  machine: machinePub,
  app: {
    generator: "scripts/monolith-gen.mjs defaults",
    next: app.next,
    react: app.react,
    routes: app.routes,
    pages: app.pages,
    handlers: app.handlers,
    tsFiles: app.tsFiles,
    seed: app.seed,
    treeHash: [...pristine][0],
  },
  env: { TURBO_ENGINE_IGNORE_DIRTY: "1" },
  pageWorkers: [...workers][0],
  bindings,
  sweeps,
  ...(taskCounts ? { taskCounts } : {}),
  ...(ab.length ? { ab } : {}),
  ...(Object.keys(profiles).length ? { profiles } : {}),
};
writeFileSync(a.out, JSON.stringify(rec, null, 1) + "\n");
console.log(`wrote ${a.out}: ${Object.keys(sweeps).join(", ")}`);
