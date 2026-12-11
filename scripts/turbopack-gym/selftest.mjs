#!/usr/bin/env node
// Self-tests for the gym's own correctness; exits non-zero on a failure.
//
//   node scripts/turbopack-gym/selftest.mjs            # CPU locks (no builds; seconds)
//   node scripts/turbopack-gym/selftest.mjs --builds   # + output fingerprint on the quick app
//
// locks:   24 processes x 3 rounds contend for overlapping CPU sets; no two holds of a
//          shared CPU may overlap in time and every hold must complete. CPUs held by a
//          live process stay taken; a holder killed with SIGKILL frees them.
// record:  record.mjs publishes a consistent synthetic A/B and refuses a tampered
//          verdict, a run of other binding code, and a run of another app tree.
// drift:   drift.mjs's edits land in N distinct modules, an interrupted sweep's journal
//          restores the tree (bytes and timestamps), and an edited tree is refused;
//          drift.mjs record refuses a run whose log line does not fit it or its plan.
// fingerprint: a symlink counts by its target path; hashed on worker processes, an output
//          gives the serial result, and a failing worker stops the others.
// builds:  8 builds of the quick app with the base binding (4 lanes x 2 rounds, under
//          CPU locks) have one normalized fingerprint; a copy of the app with one
//          numeric constant changed (same length) does not. route-stats.mjs on a kept
//          build: candidate 60 writes the build's own stats file, and a patch that
//          changes the stats is refused. A run sent SIGTERM mid-build stops its build
//          scope, exits non-zero and frees its CPUs.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { APPS, parseArgs } from "./lib.mjs";

const a = parseArgs(process.argv.slice(2), { builds: "bool", child: 1, out: 1 });
const LIB = new URL("./lib.mjs", import.meta.url).pathname;

// worker mode: hold CPU sets and log [cpus, t0, t1]
if (a.child) {
  const lib = await import(LIB);
  const { appendFileSync } = await import("node:fs");
  const choices = [["0-1:2-3"], ["2-3:4-5"], ["4-5:6-7"], ["0-3:4-7"], ["1-1:6-6"]];
  for (let i = 0; i < 6; i++) {
    const c = choices[(process.pid + i) % choices.length];
    await lib.withCpus(c, async (got) => {
      const t0 = performance.timeOrigin + performance.now();
      await new Promise((r) => setTimeout(r, 10 + Math.random() * 30));
      const t1 = performance.timeOrigin + performance.now();
      appendFileSync(a.out, JSON.stringify({ cpus: lib.expandCpus(got), t0, t1 }) + "\n");
    });
  }
  process.exit(0);
}

let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};

// The tests of Next.js's JavaScript patches (next-ab.mjs, route-stats.mjs) compile the
// vendored v16.4.0 sources over the quick app's installed next. On a gym set up for another
// release (setup.mjs --tag) they do not apply; each prints why instead of running.
const quickNext = (() => {
  try {
    return JSON.parse(
      readFileSync(join(APPS, "quick", "node_modules", "next", "package.json"), "utf8"),
    ).version;
  } catch {
    return null;
  }
})();
const VENDORED_NEXT = (await import("./next-ab.mjs")).SOURCES_NEXT;
const vendored = quickNext === null || quickNext === VENDORED_NEXT;
const notApplicable = (what) =>
  console.log(
    `n/a  ${what} (the quick app has next ${quickNext}; the vendored sources are ${VENDORED_NEXT})`,
  );

// --- locks ------------------------------------------------------------------------
const scratch = mkdtempSync(join(tmpdir(), "gym-selftest-"));
const env = { ...process.env, GYM_LOCKS: join(scratch, "locks") };
const log = join(scratch, "holds.jsonl");
for (let round = 0; round < 3; round++) {
  await Promise.all(
    Array.from(
      { length: 24 },
      () =>
        new Promise((res, rej) =>
          spawn("node", [new URL(import.meta.url).pathname, "--child", "1", "--out", log], {
            env,
            stdio: ["ignore", "ignore", "inherit"],
          }).on("close", (code) =>
            code === 0 ? res() : rej(new Error(`lock worker exited ${code}`)),
          ),
        ),
    ),
  );
}
const holds = readFileSync(log, "utf8")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l));
let overlaps = 0;
for (let i = 0; i < holds.length; i++)
  for (let j = i + 1; j < holds.length; j++) {
    const [x, y] = [holds[i], holds[j]];
    if (x.cpus.some((c) => y.cpus.includes(c)) && x.t0 < y.t1 && y.t0 < x.t1) overlaps++;
  }
check(holds.length === 3 * 24 * 6, `all ${3 * 24 * 6} lock holds completed (${holds.length})`);
check(overlaps === 0, `no overlapping holds of a shared CPU (${overlaps})`);

process.env.GYM_LOCKS = env.GYM_LOCKS;
const lib = await import(`${LIB}?selftest`);
// a holder process keeps CPUs 5-6; while it lives they stay taken, once it is killed
// (SIGKILL: no cleanup runs) the kernel drops its locks
const holder = spawn(
  "node",
  [
    "--input-type=module",
    "-e",
    `const l = await import(${JSON.stringify(LIB)}); await l.withCpus("5-6", async () => { console.log("HELD"); await new Promise(() => {}); });`,
  ],
  { env, stdio: ["ignore", "pipe", "inherit"] },
);
await new Promise((r) => holder.stdout.on("data", (d) => String(d).includes("HELD") && r()));
let stole = false;
await Promise.race([
  lib.withCpus("6-6", async () => (stole = true)),
  new Promise((r) => setTimeout(r, 3000)),
]);
check(!stole, "a CPU held by a live process is not taken");
holder.kill("SIGKILL");
await new Promise((r) => holder.on("close", r));
let reclaimed = false;
await Promise.race([
  lib.withCpus("5-6", async () => (reclaimed = true)),
  new Promise((r) => setTimeout(r, 5000)),
]);
check(reclaimed, "a killed holder's CPUs are free again");
rmSync(scratch, { recursive: true, force: true });

// --- record verification ------------------------------------------------------------
// record.mjs on synthetic runs: a consistent A/B publishes; a log whose verdict
// disagrees with its reps, a repeated run, a rep on the wrong lane, a run of other
// binding code, and a run of another app tree are each refused.
{
  const { appTreeHash } = await import("./bench.mjs");
  const root = mkdtempSync(join(tmpdir(), "gym-selftest-record-"));
  const appDir = join(root, "apps", "quick");
  // (a monolith app too: the record names both)
  mkdirSync(join(root, "apps", "monolith"), { recursive: true });
  writeFileSync(
    join(root, "apps", "monolith", "monolith.json"),
    JSON.stringify({ out: "x", files: 1 }),
  );
  mkdirSync(join(appDir, "app"), { recursive: true });
  writeFileSync(join(appDir, "monolith.json"), JSON.stringify({ out: "x", files: 1 }));
  writeFileSync(join(appDir, "app", "page.tsx"), "export default () => null;\n");
  const appHash = appTreeHash(appDir);
  const machine = {
    arch: "arm64",
    cpuModel: "test",
    cores: 2,
    numaNodes: 1,
    memGiB: 1,
    instanceType: null,
    node: "v0",
    sharedBox: false,
    buildNode: "v0",
    boot: "b",
  };
  const baseHead = JSON.parse(
    readFileSync(new URL("../../bench/turbopack-gym/bindings.json", import.meta.url), "utf8"),
  ).base.head;
  const phase = (s) => ({ s, at: 0, cores: 1, sysShare: 0 });
  const run = (id, graph, over = {}) => ({
    id,
    label: "",
    binding: "base",
    cpus: "0-0",
    ncpu: 1,
    env: {},
    app: "quick",
    appHash,
    when: new Date().toISOString(),
    wall: 30,
    cores: 1,
    memPeakGiB: 1,
    graph: phase(graph),
    entrypoints: phase(15),
    emit: phase(5),
    turbopack: phase(20),
    persistence: null,
    output: { files: 1, sha: "s", exactSha: "e" },
    machine,
    bindingSource: { head: baseHead, diffSha256: "e3b0c44298fc1c14", nodeSha256: "n" },
    ...over,
  });
  const attempt = (logOver, runOver = {}) => {
    rmSync(join(root, "runs"), { recursive: true, force: true });
    mkdirSync(join(root, "results"), { recursive: true });
    // lanes swap every rep: rep 0 A on 0-0, B on 1-1; rep 1 the other way round
    const runs = [
      run("r1", 10),
      run("r2", 8, { cpus: "1-1", ...runOver }),
      run("r3", 10, { cpus: "1-1" }),
      run("r4", 8),
    ];
    for (const r of runs) {
      mkdirSync(join(root, "runs", r.id), { recursive: true });
      writeFileSync(join(root, "runs", r.id, "run.json"), JSON.stringify(r));
    }
    const log = {
      label: "t",
      when: new Date().toISOString(),
      a: { binding: "base", env: {} },
      b: { binding: "base", env: {} },
      app: "quick",
      lanes: ["0-0", "1-1"],
      metric: "graph",
      guardMetric: "turbopack",
      threshold: 0.04,
      guard: 0.02,
      ratio: 0.8,
      win: false,
      runs: [
        ["r1", "r2"],
        ["r3", "r4"],
      ],
      host: "local",
      ...logOver,
    };
    writeFileSync(join(root, "results", "ab.jsonl"), JSON.stringify(log) + "\n");
    const r = spawnSync(
      "node",
      [
        process.env.GYM_SELFTEST_RECORD || new URL("./record.mjs", import.meta.url).pathname,
        "ab",
        "--labels",
        "t",
        "--out",
        join(root, "out.json"),
      ],
      {
        env: { ...process.env, GYM_ROOT: root, GYM_RESULTS: join(root, "results") },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    if (process.env.GYM_SELFTEST_VERBOSE) process.stderr.write(r.stderr);
    return r.status;
  };
  // guard x1.0 < 1.02 and same output, ratio 0.8 < 0.96, swaps < 1: a win
  check(attempt({ win: true }) === 0, "record publishes a consistent A/B");
  check(
    attempt({ win: true, ratio: 0.7 }) !== 0,
    "record refuses a log whose ratio disagrees with its reps",
  );
  check(
    attempt({
      win: true,
      runs: [
        ["r1", "r2"],
        ["r1", "r2"],
      ],
    }) !== 0,
    "record refuses an A/B that repeats a run",
  );
  check(attempt({ win: true }, { cpus: "0-0" }) !== 0, "record refuses a rep on the wrong lane");
  check(
    attempt(
      { win: true },
      { bindingSource: { head: baseHead, diffSha256: "0000000000000000", nodeSha256: "n" } },
    ) !== 0,
    "record refuses a run of other binding code",
  );
  check(
    attempt({ win: true }, { appHash: "0000000000000000" }) !== 0,
    "record refuses a run of another app tree",
  );
  rmSync(root, { recursive: true, force: true });
}

// --- drift edits ------------------------------------------------------------------
// drift.mjs edits an app's source between builds: the edits land where it says, an
// interrupted sweep's journal restores the tree byte for byte (timestamps too), and an
// edited tree is refused as a starting point.
{
  const { ROOT } = await import(LIB);
  const drift = await import(new URL("./drift.mjs", import.meta.url).pathname);
  const { appTreeHash } = await import(new URL("./bench.mjs", import.meta.url).pathname);
  const base = mkdtempSync(join(ROOT, "tmp-selftest-drift-"));
  const appName = `selftest-drift-${process.pid}`;
  const app = join(base, appName);
  try {
    execFileSync(
      "node",
      [
        new URL("../monolith-gen.mjs", import.meta.url).pathname,
        "--out",
        app,
        "--routes",
        "30",
        "--features",
        "12",
        "--ui",
        "10",
        "--utils",
        "20",
      ],
      { stdio: "ignore" },
    );
    const pristine = appTreeHash(app);
    const n = 30; // more than the 12 features: the picks wrap to other module slots
    const targets = drift.editTargets(app, n);
    const mtimes = () => targets.map((t) => String(statSync(t.path, { bigint: true }).mtimeNs));
    const before = mtimes();
    check(new Set(targets.map((t) => t.path)).size === n, "drift picks N distinct modules");
    drift.applyEdits(app, appName, targets, "import");
    const texts = targets.map((t) => readFileSync(t.path, "utf8"));
    check(
      texts.every((x) => x.includes('-drift"') && x.split("_drift_fn }").length === 2),
      "each picked module gets the label mark and one new import",
    );
    check(appTreeHash(app) !== pristine, "the edits change the tree hash");
    let refused = false;
    try {
      drift.checkPristine(app);
    } catch {
      refused = true;
    }
    check(refused, "an edited tree is refused as a starting point");
    // the sweep was interrupted here: the next one restores from the journal
    check(drift.restoreJournal(appName) === n, "the journal restores every edited file");
    check(appTreeHash(app) === pristine, "the restored tree hashes as before the edits");
    check(
      JSON.stringify(mtimes()) === JSON.stringify(before),
      "restored files keep their nanosecond timestamps",
    );
    check(drift.restoreJournal(appName) === 0, "a restored journal is gone");
    drift.checkPristine(app);
    // 14 modules per feature: the pick order's stride of 7 revisits slots, so N picks over
    // the 12 features cannot all differ; drift must refuse rather than edit fewer than N
    const app14 = join(base, "m14");
    execFileSync(
      "node",
      [
        new URL("../monolith-gen.mjs", import.meta.url).pathname,
        "--out",
        app14,
        "--routes",
        "30",
        "--features",
        "12",
        "--feature-modules",
        "14",
        "--ui",
        "10",
        "--utils",
        "20",
      ],
      { stdio: "ignore" },
    );
    let short = null;
    try {
      short = drift.editTargets(app14, 12 * 14);
    } catch {}
    check(
      short === null || new Set(short.map((t) => t.path)).size === short.length,
      "drift refuses a pick order that repeats a module",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(join(ROOT, "drift", appName), { recursive: true, force: true });
  }
}

// --- drift record verification ------------------------------------------------------
// drift.mjs record on a synthetic sweep (one binding, warm/cold/off at N = 0 and 1): the
// consistent sweep publishes; a log whose mode, cache size, tree or plan position does
// not fit its run is refused. A one-patch binding whose patch is not its diff is refused.
{
  const { appTreeHash } = await import("./bench.mjs");
  const { publishedBinding } = await import(LIB);
  const root = mkdtempSync(join(tmpdir(), "gym-selftest-drift-record-"));
  const appDir = join(root, "apps", "drift-t");
  mkdirSync(join(appDir, "app"), { recursive: true });
  writeFileSync(join(appDir, "monolith.json"), JSON.stringify({ out: "x", files: 1 }));
  writeFileSync(join(appDir, "app", "page.tsx"), "export default () => null;\n");
  const pristine = appTreeHash(appDir);
  const map = JSON.parse(
    readFileSync(new URL("../../bench/turbopack-gym/bindings.json", import.meta.url), "utf8"),
  );
  // as bench.mjs saves it for a run: with the Node the build ran on
  const machine = {
    arch: "arm64",
    cpuModel: "test",
    cores: 2,
    sharedBox: false,
    buildNode: "v0",
    boot: "b",
  };
  const phase = (s, at) => ({ s, at, cores: 1 });
  const attempt = (tamper = () => {}) => {
    rmSync(join(root, "runs"), { recursive: true, force: true });
    rmSync(join(root, "results"), { recursive: true, force: true });
    mkdirSync(join(root, "results"), { recursive: true });
    const lines = [{ id: "seed", rep: -1, n: 0, mode: "seed", cacheBefore: 0, cacheAfter: 9 }];
    for (const n of [0, 1])
      for (const mode of ["warm", "cold", "off"])
        lines.push({
          id: `${mode}${n}`,
          rep: 0,
          n,
          mode,
          cacheBefore: mode === "warm" ? 9 : 0,
          cacheAfter: mode === "off" ? 0 : 9,
        });
    const runs = {};
    for (const l of lines) {
      Object.assign(l, { sweep: "drift-t", binding: "base", appHash: l.n ? "edited" : pristine });
      runs[l.id] = {
        id: l.id,
        binding: "base",
        cpus: "0-0",
        appHash: l.appHash,
        env: {
          TURBO_ENGINE_IGNORE_DIRTY: "1",
          ...(l.mode === "off" && { MONOLITH_TP_FS_CACHE: "0" }),
        },
        machine,
        bindingSource: { head: map.base.head, diffSha256: map.base.diffSha256 },
        wall: 10,
        cores: 1,
        memPeakGiB: 1,
        graph: phase(2, 3),
        entrypoints: phase(1, 5),
        emit: phase(2, 6),
        turbopack: phase(6, 2),
        persistence: null,
        compaction: null,
        timeline: [1, 1, 1, 4, 4, 4, 4, 4, 1, 1],
        output: { sha: l.n ? "o1" : "o0" },
      };
    }
    const plan = {
      sweep: "drift-t",
      tag: null,
      edit: "import",
      app: "drift-t",
      bindings: ["base"],
      modes: ["warm", "cold", "off"],
      points: [0, 1],
      reps: 1,
      cpus: "0-0",
      seeds: { base: "o0" },
      pristine,
      mismatches: [],
    };
    tamper(lines, runs, plan);
    for (const r of Object.values(runs)) {
      mkdirSync(join(root, "runs", r.id), { recursive: true });
      writeFileSync(join(root, "runs", r.id, "run.json"), JSON.stringify(r));
    }
    writeFileSync(
      join(root, "results", "drift.jsonl"),
      lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    );
    writeFileSync(join(root, "results", "drift-sweeps.jsonl"), JSON.stringify(plan) + "\n");
    const r = spawnSync(
      "node",
      [
        process.env.GYM_SELFTEST_DRIFT || new URL("./drift.mjs", import.meta.url).pathname,
        "record",
        "--out",
        join(root, "out.json"),
      ],
      {
        env: { ...process.env, GYM_ROOT: root, GYM_RESULTS: join(root, "results") },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    if (process.env.GYM_SELFTEST_VERBOSE) process.stderr.write(r.stderr);
    return r.status;
  };
  const line = (lines, id) => lines.find((l) => l.id === id);
  const published = () => JSON.parse(readFileSync(join(root, "out.json"), "utf8"));
  check(attempt() === 0, "drift record publishes a consistent sweep");
  // a resumed sweep: attempt a1 built the seed and point (0, 0), then a cold build of
  // (0, 1) before its machine went away; attempt a2 rebuilt the seed on another boot and
  // finished (0, 1). The record counts each point's finishing attempt and a1's seed only.
  // an attempt line holds machine() as drift logs it: no build Node (that is per build)
  const attemptMachine = (boot) => {
    const { buildNode: _, ...m } = machine;
    return { ...m, boot };
  };
  const resumed = (lines, runs, extra = () => {}) => {
    for (const l of lines) l.attempt = l.n === 1 ? "a2" : "a1";
    lines.push({ ...line(lines, "cold1"), id: "cold1-a1", attempt: "a1" });
    runs["cold1-a1"] = { ...runs.cold1, id: "cold1-a1" };
    lines.push({ ...line(lines, "seed"), id: "seed-a2", attempt: "a2" });
    runs["seed-a2"] = { ...runs.seed, id: "seed-a2" };
    lines.push({ sweep: "drift-t", attempt: "a1", rep: 0, n: 0, mode: "point", mismatches: [] });
    lines.push({ sweep: "drift-t", attempt: "a2", rep: 0, n: 1, mode: "point", mismatches: [] });
    for (const id of ["warm1", "cold1", "off1", "seed-a2"])
      runs[id] = { ...runs[id], machine: { ...machine, boot: "b2" } };
    extra(lines, runs);
  };
  check(
    attempt((lines, runs) => resumed(lines, runs)) === 0 && published().boots === 2,
    "drift record publishes a resumed sweep from its finishing attempts, across two boots",
  );
  check(
    attempt((lines, runs) =>
      resumed(lines, runs, () => {
        runs.warm1 = { ...runs.warm1, machine: { ...machine, boot: "b2", cores: 4 } };
      }),
    ) !== 0,
    "drift record refuses a resumed sweep whose attempts ran on different machine types",
  );
  check(
    attempt((lines, runs) =>
      resumed(lines, runs, () => {
        // a third attempt, on a third boot, built one run and was lost before finishing a point
        lines.push({ ...line(lines, "warm1"), id: "warm1-a3", attempt: "a3" });
        runs["warm1-a3"] = { ...runs.warm1, id: "warm1-a3", machine: { ...machine, boot: "b3" } };
      }),
    ) === 0 && published().boots === 3,
    "drift record counts the boot of an attempt that finished no point",
  );
  check(
    attempt((lines, runs) =>
      resumed(lines, runs, () => {
        // a third attempt logged itself, then its machine was lost during its first build
        lines.push({
          sweep: "drift-t",
          attempt: "a3",
          rep: -2,
          n: 0,
          mode: "attempt",
          machine: attemptMachine("b3"),
        });
      }),
    ) === 0 && published().boots === 3,
    "drift record counts the boot of an attempt lost during its first build",
  );
  check(
    attempt((lines, runs) =>
      resumed(lines, runs, () => {
        lines.push({
          sweep: "drift-t",
          attempt: "a3",
          rep: -2,
          n: 0,
          mode: "attempt",
          machine: { ...attemptMachine("b3"), cores: 4 },
        });
      }),
    ) !== 0,
    "drift record refuses an attempt on a different machine type",
  );
  {
    const { resumable, countedRuns } = await import(
      new URL("./drift.mjs", import.meta.url).pathname
    );
    const p = (sweep, extra = {}) => ({
      sweep,
      tag: "t",
      edit: "import",
      app: "a",
      bindings: ["x"],
      modes: ["warm"],
      points: [0, 1],
      reps: 2,
      cpus: "0-23",
      pageWorkers: "match",
      instanceType: "c8gd.48xlarge",
      ...extra,
    });
    const want = p(null);
    check(
      resumable([p("s1"), p("s2")], [], want, "c8gd.48xlarge")?.sweep === "s2" &&
        resumable([p("s1")], [{ sweep: "s1" }], want, "c8gd.48xlarge") === null &&
        resumable([p("s1", { reps: 3 })], [], want, "c8gd.48xlarge") === null &&
        resumable([p("s1")], [], want, "c9gd.48xlarge") === null,
      "drift --resume picks the newest unfinished sweep with the same plan on the same instance type",
    );
    // a1 was lost after seeding x only; a2 seeded x and y and finished the point
    const seed = (id, attempt, binding) => ({
      sweep: "s",
      id,
      attempt,
      binding,
      mode: "seed",
      rep: -1,
      n: 0,
    });
    const twoBindings = [
      seed("x1", "a1", "x"),
      seed("x2", "a2", "x"),
      seed("y2", "a2", "y"),
      { sweep: "s", id: "w", attempt: "a2", binding: "x", mode: "warm", rep: 0, n: 0 },
      { sweep: "s", attempt: "a2", mode: "point", rep: 0, n: 0, mismatches: [] },
    ];
    check(
      countedRuns(twoBindings, "s")
        .map((l) => l.id)
        .join() === "x2,y2,w",
      "drift counts the seeds of the first attempt that seeded every binding",
    );
    const legacy = [{ sweep: "s", id: "r1", mode: "warm", rep: 0, n: 0 }];
    check(
      countedRuns(legacy, "s").length === 1,
      "drift counts every run of a sweep from before point lines",
    );
  }
  check(
    published().pageWorkers === "default",
    "drift record calls a sweep without a page-workers setting default",
  );
  check(
    attempt((_, runs, plan) => {
      plan.pageWorkers = "match";
      for (const r of Object.values(runs)) r.env.CIRCLE_NODE_TOTAL = "1";
    }) === 0 && published().pageWorkers === "match",
    "drift record publishes a match sweep whose runs set the pool to its CPUs",
  );
  check(
    attempt((_, runs) => (runs.cold1.env.CIRCLE_NODE_TOTAL = "1")) !== 0,
    "drift record refuses a run whose page-data pool is not the plan's",
  );
  check(
    attempt((_, runs, plan) => {
      plan.pageWorkers = "match";
      for (const r of Object.values(runs)) if (r.id !== "warm1") r.env.CIRCLE_NODE_TOTAL = "1";
    }) !== 0,
    "drift record refuses a match sweep with a run left at the default pool",
  );
  check(
    attempt((_, runs) => delete runs.off1.env.MONOLITH_TP_FS_CACHE) !== 0,
    "drift record refuses an off run built with the cache on",
  );
  check(
    attempt((lines) => (line(lines, "warm1").cacheBefore = 0)) !== 0,
    "drift record refuses a warm run that started with no cache",
  );
  check(
    attempt((lines) => (line(lines, "cold1").cacheBefore = 9)) !== 0,
    "drift record refuses a cold run that started with a cache",
  );
  check(
    attempt((lines) => (line(lines, "cold1").appHash = "other")) !== 0,
    "drift record refuses a log line whose tree is not its run's",
  );
  check(
    attempt((lines, runs) => (line(lines, "off1").appHash = runs.off1.appHash = "edited2")) !== 0,
    "drift record refuses two trees for one N",
  );
  check(
    attempt((lines) => (line(lines, "off1").rep = 1)) !== 0,
    "drift record refuses a run outside its plan",
  );
  check(
    attempt((_, runs) => (runs.warm1.output.sha = "o2")) !== 0,
    "drift record refuses a warm output that is not the cold one",
  );
  const one = Object.entries(map).find(([, v]) => v.patches.length === 1);
  let refused = false;
  try {
    publishedBinding({ x: { ...one[1], diffSha256: "0000000000000000" } }, "x");
  } catch {
    refused = true;
  }
  check(
    refused && publishedBinding(map, one[0]).patches.length === 1,
    "a record refuses a one-patch binding whose patch is not its diff",
  );
  rmSync(root, { recursive: true, force: true });
}

// --- canary-record.mjs ---------------------------------------------------------------
// On a synthetic sweep of one binding: the record counts each point's finishing attempt only,
// and refuses runs of one binding name built from different code, a build with task counters
// in a timing sweep, an attempt on another machine boot, and an app tree that is not the
// sweep's pristine one. perf-attrib.py refuses a window without samples.
{
  const { appTreeHash } = await import("./bench.mjs");
  const root = mkdtempSync(join(tmpdir(), "gym-selftest-canary-record-"));
  const appDir = join(root, "apps", "drift-t");
  const machine = { arch: "arm64", cpuModel: "test", cores: 2, sharedBox: false, boot: "b" };
  let lastErr = "";
  let canaryArgs = ["--tags", "t"];
  let extraFiles = () => {};
  const canaryMap = JSON.parse(
    readFileSync(
      new URL("../../bench/turbopack-gym/canary-bindings.json", import.meta.url),
      "utf8",
    ),
  );
  const attempt = (tamper = () => {}) => {
    for (const d of ["runs", "results", "apps"])
      rmSync(join(root, d), { recursive: true, force: true });
    mkdirSync(join(root, "results"), { recursive: true });
    mkdirSync(join(appDir, "app"), { recursive: true });
    writeFileSync(join(appDir, "monolith.json"), JSON.stringify({ next: "0", routes: 1 }));
    writeFileSync(join(appDir, "app", "page.tsx"), "export default () => null;\n");
    const plan = {
      sweep: "drift-t",
      tag: "t",
      edit: "import",
      app: "drift-t",
      bindings: ["base"],
      modes: ["warm"],
      points: [1],
      reps: 2,
      cpus: "0-0",
      pristine: appTreeHash(appDir),
      mismatches: [],
    };
    const lines = [
      { attempt: "a1", rep: -2, n: 0, mode: "attempt", machine },
      { attempt: "a1", id: "seed", rep: -1, n: 0, mode: "seed" },
      { attempt: "a1", id: "w0", rep: 0, n: 1, mode: "warm" },
      { attempt: "a1", rep: 0, n: 1, mode: "point" },
      { attempt: "a1", id: "w1", rep: 1, n: 1, mode: "warm" },
      { attempt: "a1", rep: 1, n: 1, mode: "point" },
    ];
    const runs = {};
    for (const l of lines.filter((l) => l.id))
      runs[l.id] = {
        id: l.id,
        binding: "base",
        cpus: "0-0",
        appHash: l.n ? "edited" : plan.pristine,
        env: { TURBO_ENGINE_IGNORE_DIRTY: "1" }, // a new object per run: a case edits one
        machine: { ...machine, buildNode: "v0" },
        bindingSource: { head: canaryMap.head, diffSha256: canaryMap.bindings.base.diffSha256 },
        wall: 10,
        memPeakGiB: 1,
        turbopack: { s: 6, at: 1, cores: 2 },
        output: { sha: "o" },
      };
    tamper(lines, runs, plan);
    for (const l of lines) Object.assign(l, { sweep: plan.sweep, binding: l.id && "base" });
    for (const r of Object.values(runs)) {
      mkdirSync(join(root, "runs", r.id), { recursive: true });
      writeFileSync(join(root, "runs", r.id, "run.json"), JSON.stringify(r));
      if (r.taskStats) writeFileSync(join(root, "runs", r.id, "task-stats.json"), "{}");
    }
    const jsonl = (f, xs) =>
      writeFileSync(join(root, "results", f), xs.map((x) => JSON.stringify(x)).join("\n") + "\n");
    jsonl("drift.jsonl", lines);
    jsonl("drift-plans.jsonl", [plan]);
    jsonl("drift-sweeps.jsonl", [plan]);
    extraFiles();
    const r = spawnSync(
      "node",
      [
        new URL("./canary-record.mjs", import.meta.url).pathname,
        "--out",
        join(root, "out.json"),
        ...canaryArgs,
      ],
      {
        env: { ...process.env, GYM_ROOT: root, GYM_RESULTS: join(root, "results") },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    if (process.env.GYM_SELFTEST_VERBOSE) process.stderr.write(r.stderr);
    lastErr = String(r.stderr);
    return r.status;
  };
  const cell = () => JSON.parse(readFileSync(join(root, "out.json"), "utf8")).sweeps.t.cells[0];
  check(attempt() === 0 && cell().reps === 2, "canary record publishes a consistent sweep");
  // a lost attempt a0 built (0, 1) in 50 s and never finished the point; a1 did
  const lost = (lines, runs) => {
    lines.splice(2, 0, { attempt: "a0", id: "lost", rep: 0, n: 1, mode: "warm" });
    runs.lost = { ...runs.w0, id: "lost", turbopack: { s: 50, at: 1, cores: 2 } };
  };
  check(
    attempt(lost) === 0 && cell().reps === 2 && cell().turbopack.max === 6,
    "canary record counts the attempt that finished each point",
  );
  check(
    attempt((_, runs) => (runs.w1.bindingSource = { ...runs.w1.bindingSource, head: "other" })) !==
      0,
    "canary record refuses one binding name built from two sources",
  );
  // a binding rebuilt under its name with other edits: every run agrees, none is the map's diff
  const rebuilt = (_, runs) => {
    for (const r of Object.values(runs))
      r.bindingSource = { ...r.bindingSource, diffSha256: "0000000000000000" };
  };
  check(
    attempt(rebuilt) !== 0 && /not the source canary-bindings\.json lists/.test(lastErr),
    "canary record refuses a binding whose source is not the one its patches are listed for",
  );
  check(
    attempt((_, runs) => (runs.w1.env.CIRCLE_NODE_TOTAL = "1")) !== 0 &&
      /page-data workers/.test(lastErr),
    "canary record refuses a build whose page-data workers are not the plan's",
  );
  check(
    attempt((_, runs) => (runs.w1.taskStats = true)) !== 0,
    "canary record refuses a build with task counters in a timing sweep",
  );
  check(
    attempt((lines) => (lines[0].machine = { ...machine, boot: "other" })) !== 0,
    "canary record refuses an attempt on another machine boot",
  );
  check(
    attempt(() => writeFileSync(join(appDir, "app", "extra.tsx"), "export {};\n")) !== 0,
    "canary record refuses an app tree that is not the sweep's pristine one",
  );
  // a task-count sweep keeps each build's cache mode (and the sweep's modes): two modes of one
  // point would otherwise give entries nobody can tell apart
  const counted = (lines, runs, plan) => {
    for (const r of Object.values(runs)) r.taskStats = true;
    plan.modes = ["warm", "cold"];
    lines.splice(5, 0, { attempt: "a1", id: "c1", rep: 1, n: 1, mode: "cold" });
    runs.c1 = { ...runs.w1, id: "c1" };
  };
  canaryArgs = ["--task-counts", "t"];
  const tc = () => JSON.parse(readFileSync(join(root, "out.json"), "utf8")).taskCounts;
  check(
    attempt(counted) === 0 &&
      tc().modes?.join() === "warm,cold" &&
      tc()
        .builds.map((b) => b.mode)
        .sort()
        .join() === "cold,warm,warm",
    "canary record keeps the cache mode of each task-count build",
  );
  // a paired A/B (ab.mjs's log) joins the record: both sides' cells, checked like sweep runs
  const abLine = {
    tag: "x",
    a: { binding: "base", env: {} },
    b: { binding: "base", env: {} },
    app: "drift-t",
    lanes: ["0-0", "0-0"],
    reps: 1,
    metric: "turbopack",
    ratio: 1,
    sameOutput: true,
    runs: [["w0", "w1"]],
  };
  const withAb = () =>
    writeFileSync(join(root, "results", "ab.jsonl"), JSON.stringify(abLine) + "\n");
  canaryArgs = ["--tags", "t", "--ab", "x"];
  extraFiles = withAb;
  const recAb = () => JSON.parse(readFileSync(join(root, "out.json"), "utf8")).ab;
  check(
    attempt() === 0 && recAb()?.[0]?.a.turbopack.median === 6 && recAb()[0].sameOutput === true,
    "canary record takes a paired A/B with both sides' cells",
  );
  check(
    attempt((_, runs) => (runs.w1.bindingSource = { ...runs.w1.bindingSource, head: "other" })) !==
      0,
    "canary record refuses an A/B run of another binding source",
  );
  // a registered app's A/B, beside a generated-app sweep, never reaches the record
  extraFiles = () =>
    writeFileSync(
      join(root, "results", "ab.jsonl"),
      JSON.stringify({ ...abLine, app: "mine", runs: [["abA", "abB"]] }) + "\n",
    );
  check(
    attempt((_, runs) => {
      for (const id of ["abA", "abB"]) runs[id] = { ...runs.w0, id, app: "mine", localApp: true };
    }) !== 0 && /registered app/.test(lastErr),
    "canary record refuses an A/B or profile run of a registered app beside a generated-app sweep",
  );
  extraFiles = () => {};
  canaryArgs = ["--tags", "t"];
  check(
    attempt((lines) => lines.shift()) !== 0 && /has no attempt line/.test(lastErr),
    "canary record names a sweep that logged no attempt",
  );
  rmSync(root, { recursive: true, force: true });

  const winDir = mkdtempSync(join(tmpdir(), "gym-selftest-attrib-"));
  // as profile.mjs prints a window: "from,to"
  writeFileSync(join(winDir, "w.json"), JSON.stringify({ "run-turbopack": "10.0,11.0" }));
  const attrib = (stdin) =>
    spawnSync(
      "python3",
      [new URL("./perf-attrib.py", import.meta.url).pathname, "--windows", join(winDir, "w.json")],
      { input: stdin, encoding: "utf8" },
    );
  const noSamples = attrib("");
  check(
    noSamples.status !== 0 && /no cpu-clock sample/.test(noSamples.stderr),
    "perf-attrib.py refuses a window without samples",
  );
  const one = "tokio-rt-worker 7 [000] 10.500: cpu-clock:\n\tffff compute_module_batches\n\n";
  const got = attrib(one);
  check(
    got.status === 0 &&
      JSON.parse(got.stdout).groups.every(
        (g) => g.ownCoresInSpan === null || g.ownCoresInSpan < 1e3,
      ),
    "perf-attrib.py reports no core count for a group seen in one sample",
  );
  rmSync(winDir, { recursive: true, force: true });
  // contracts of scripts that only run on a measurement box, pinned at the source
  const src = (f) => readFileSync(new URL(f, import.meta.url), "utf8");
  check(
    /\["monolith", "quick"\]\.includes\(appName\)/.test(src("./warm-profile.mjs")),
    "warm-profile.mjs refuses the shared apps",
  );
  check(
    /perf record failed \(exit/.test(src("./warm-profile.mjs")),
    "warm-profile.mjs checks perf's exit status",
  );
  check(
    /a\.apps \? \["--apps", a\.apps\]/.test(src("./setup.mjs")),
    "setup.mjs --host passes --apps on",
  );
}

// --- outdiff.mjs --record ------------------------------------------------------------
// The record of the files a new route changes needs the control (two builds of the unedited
// tree) and the builds' binding, canary with the release profile on a dedicated machine.
{
  const root = mkdtempSync(join(tmpdir(), "gym-selftest-outdiff-"));
  const head = JSON.parse(
    readFileSync(
      new URL("../../bench/turbopack-gym/canary-bindings.json", import.meta.url),
      "utf8",
    ),
  ).head;
  const source = { head, diffSha256: "e3b0c44298fc1c14", profile: "ship", sharedBox: false };
  const edits = ["new-route", "new-route-last", "new-route-first"].map(
    (n) => `${n} ${JSON.stringify({ what: n, total: 1, notCompared: 0, kinds: {} })}`,
  );
  const control = `control ${JSON.stringify({ total: 1, differ: {}, paths: [] })}`;
  const attempt = (lines) => {
    writeFileSync(join(root, "log"), lines.join("\n") + "\n");
    rmSync(join(root, "out.json"), { force: true });
    return spawnSync(
      "node",
      [
        new URL("../../bench/turbopack-gym/tools/new-route/outdiff.mjs", import.meta.url).pathname,
        "--record",
        join(root, "log"),
        join(root, "out.json"),
      ],
      { env: { ...process.env, GYM_ROOT: root }, stdio: "ignore" },
    ).status;
  };
  const src = (o) => `source ${JSON.stringify({ ...source, ...o })}`;
  check(
    attempt([src({}), control, ...edits]) === 0 &&
      JSON.parse(readFileSync(join(root, "out.json"), "utf8")).control?.total === 1,
    "outdiff record publishes a run with its control and its binding",
  );
  check(
    attempt([src({}), ...edits]) !== 0 && !existsSync(join(root, "out.json")),
    "outdiff record refuses a run without two builds of the unedited tree",
  );
  check(attempt([control, ...edits]) !== 0, "outdiff record refuses a run without its binding");
  check(
    attempt([src({ diffSha256: "0000000000000000" }), control, ...edits]) !== 0 &&
      attempt([src({ profile: undefined }), control, ...edits]) !== 0 &&
      attempt([src({ sharedBox: true }), control, ...edits]) !== 0,
    "outdiff record refuses a patched binding, another profile and a shared machine",
  );
  check(
    attempt([src({}), control, ...edits.slice(1)]) !== 0,
    "outdiff record refuses a run without one of the three edits",
  );
  rmSync(root, { recursive: true, force: true });
}

// --- fixture-record.mjs --------------------------------------------------------------
// On a synthetic log of two bindings: the record publishes a complete sweep, and refuses a
// binding with fewer builds of a state than another, a (state, binding, rep) built twice (a
// retried sweep appended under the same tag), a cell where only some builds have task
// counters, a sweep with nothing but its cold seed, and a sweep whose plan line has no
// completion line or does not match its builds. A chain's cold build of its last tree is
// not an edit.
// A -ship binding needs builds of the ship profile and a plain one must not have them. A
// sweep on reused snapshots has no seed build and names the sweep the snapshots are from.
{
  const root = mkdtempSync(join(tmpdir(), "gym-selftest-fixture-record-"));
  const map = JSON.parse(
    readFileSync(
      new URL("../../bench/turbopack-gym/canary-bindings.json", import.meta.url),
      "utf8",
    ),
  );
  let lastErr = "";
  let stats = { f: { executions: 1 } };
  const attempt = (mutate = () => {}, pairs = ["monolith=t"]) => {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, "logs"), { recursive: true });
    writeFileSync(join(root, "logs", "monolith.json"), JSON.stringify({ routes: 3 }));
    const lines = [];
    for (const state of ["cold", "warm"])
      for (const binding of ["base", "proposed"])
        for (const rep of [0, 1, 2])
          lines.push({
            tag: "t",
            app: "drift-t",
            cpus: "0-1",
            state,
            binding,
            rep,
            id: `${state}${binding}${rep}`,
            wall: 5,
            turbopack: { s: 4 + rep, at: 1, cores: 2 },
            memPeakGiB: 1,
            output: { files: 1, sha: "out", buildIdPinned: true },
            machine: { arch: "arm64", cpuModel: "test", cores: 2, sharedBox: false, boot: "b" },
            bindingSource: { head: map.head, diffSha256: map.bindings[binding].diffSha256 },
          });
    const counted = [];
    mutate(lines, counted);
    for (const id of counted) {
      mkdirSync(join(root, "runs", id), { recursive: true });
      writeFileSync(join(root, "runs", id, "task-stats.json"), JSON.stringify(stats));
    }
    writeFileSync(join(root, "log.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const r = spawnSync(
      "node",
      [
        new URL("../../bench/turbopack-gym/tools/fixture/fixture-record.mjs", import.meta.url)
          .pathname,
        join(root, "log.jsonl"),
        join(root, "logs"),
        join(root, "out.json"),
        ...pairs,
      ],
      { env: { ...process.env, GYM_ROOT: root }, stdio: ["ignore", "ignore", "pipe"] },
    );
    if (process.env.GYM_SELFTEST_VERBOSE) process.stderr.write(r.stderr);
    lastErr = String(r.stderr);
    return r.status;
  };
  const sweep = () => JSON.parse(readFileSync(join(root, "out.json"), "utf8")).monolith;
  const out = () => sweep().cells;
  const INFERRED = "inferred from the builds";
  const ALL = ["cold", "warm"].flatMap((s) =>
    ["base", "proposed"].flatMap((b) => [0, 1, 2].map((r) => `${s}${b}${r}`)),
  );
  const plan = {
    tag: "t",
    sweep: "plan",
    bindings: ["base", "proposed"],
    reps: 3,
    edits: [],
    chain: 0,
    keep: false,
  };
  check(
    attempt() === 0 && out().length === 4 && out()[0].reps === 3 && sweep().completion === INFERRED,
    "fixture record publishes a complete sweep",
  );
  check(
    attempt((lines) => lines.splice(10, 2)) !== 0 && /builds of/.test(lastErr),
    "fixture record refuses a binding with fewer builds of a state than another",
  );
  check(
    attempt((lines) => lines.push({ ...lines[0], id: "again" })) !== 0 &&
      /built more than once/.test(lastErr),
    "fixture record refuses a build that a retried sweep repeated",
  );
  check(
    attempt((_, counted) => counted.push(...ALL)) === 0 &&
      out()[0].executionsTotalRuns.length === 3,
    "fixture record reads task counters when every build has them",
  );
  check(
    out()[0].tasksCreatedTotalRuns.every((n) => n === null),
    "fixture record gives no count of created tasks when the counters have no cache misses",
  );
  stats = { f: { executions: 3, cache_miss: 2 }, g: { executions: 1 } };
  check(
    attempt((_, counted) => counted.push(...ALL)) === 0 &&
      out()[0].tasksCreatedTotalRuns.every((n) => n === 2) &&
      out()[0].executionsTotalRuns.every((n) => n === 4),
    "fixture record sums the created tasks of a build whose counters have cache misses",
  );
  stats = { f: { executions: 1 } };
  check(
    attempt((_, counted) => counted.push("warmbase0")) !== 0 && /task counters/.test(lastErr),
    "fixture record refuses a sweep where only some builds have task counters",
  );
  check(
    attempt((lines) => lines.splice(1)) !== 0 && /no warm or chain builds/.test(lastErr),
    "fixture record refuses a sweep that stopped after its first cold seed",
  );
  check(
    attempt((lines) => (lines.unshift(plan), lines.push({ tag: "t", sweep: "done" }))) === 0 &&
      sweep().completion === "the bench's completion line" &&
      out().length === 4,
    "fixture record publishes a sweep with its plan and completion lines",
  );
  check(
    attempt((lines) => lines.unshift(plan)) !== 0 && /did not finish/.test(lastErr),
    "fixture record refuses a planned sweep without its completion line",
  );
  check(
    attempt(
      (lines) => (lines.unshift({ ...plan, reps: 4 }), lines.push({ tag: "t", sweep: "done" })),
    ) !== 0 && /builds of/.test(lastErr),
    "fixture record refuses builds that are not the plan's",
  );
  // a chain: one cold seed per binding, two steps of two reps, and a cold build of the last tree
  const chainSweep = (lines) => {
    const like = (state, binding, rep) => ({
      ...lines[0],
      state,
      binding,
      rep,
      id: `${state}${binding}${rep}`,
      bindingSource: { head: map.head, diffSha256: map.bindings[binding].diffSha256 },
    });
    const chain = ["base", "proposed"].flatMap((b) => [
      like("cold", b, 0),
      ...[1, 2].flatMap((i) => [0, 1].map((r) => like(`chain:${i}`, b, r))),
    ]);
    lines.splice(0, lines.length, ...chain, like("cold:chain:2", "base", 0));
  };
  check(
    attempt(chainSweep) === 0 && out().length === 7 && Object.keys(sweep().edits).length === 0,
    "fixture record lists no edit for a chain's cold build of its last tree",
  );
  // a -ship binding is the plain name's source, and its builds must say they are of the ship profile
  const asShip = (profile) => (lines) =>
    lines.forEach((l) => {
      if (l.binding !== "proposed") return;
      l.binding = "proposed-ship";
      l.bindingSource = { ...l.bindingSource, ...(profile ? { profile } : {}) };
    });
  check(
    attempt(asShip("ship")) === 0 &&
      JSON.parse(readFileSync(join(root, "out.json"), "utf8")).bindings["proposed-ship"].profile ===
        "ship",
    "fixture record takes a -ship binding built with the ship profile",
  );
  check(
    attempt(asShip()) !== 0 && /gym profile/.test(lastErr),
    "fixture record refuses a -ship binding whose build is not of the ship profile",
  );
  check(
    attempt((lines) => (lines[0].bindingSource.profile = "ship")) !== 0 &&
      /ship profile/.test(lastErr),
    "fixture record refuses a plain binding built with the ship profile",
  );
  // a sweep on reused snapshots builds no seed: no cold build at rep 0, and its warm builds name the cold
  // build their snapshot is of, in a sweep that the record holds too
  const reused =
    (seedTag, { keepSeed, seedId = (b) => `cold${b}0-seed` } = {}) =>
    (lines) => {
      const seedSweep = lines.map((l) => ({ ...l, tag: "other", id: `${l.id}-seed` }));
      const kept = lines.filter((l) => keepSeed || l.state !== "cold" || l.rep > 0);
      for (const l of kept)
        if (l.state === "warm") l.seed = { id: seedId(l.binding), tag: seedTag };
      lines.splice(
        0,
        lines.length,
        ...seedSweep,
        { ...plan, reuseSeeds: true, preread: true },
        ...kept,
        { tag: "t", sweep: "done" },
      );
    };
  const BOTH = ["monolith=t", "seeds=other"];
  check(
    attempt(reused("other"), BOTH) === 0 &&
      sweep().options.seedsOfSweep === "seeds" &&
      sweep().options.preread === true &&
      out().find((c) => c.state === "cold").reps === 2,
    "fixture record takes a sweep on another sweep's snapshots, naming that sweep's key, with its options",
  );
  check(
    attempt(reused("other")) !== 0 && /not in this record/.test(lastErr),
    "fixture record refuses reused snapshots of a sweep that the record does not hold",
  );
  check(
    attempt(reused("other", { seedId: (b) => `warm${b}0-seed` }), BOTH) !== 0 &&
      /not a cold build/.test(lastErr),
    "fixture record refuses a reused snapshot that is not of a cold build of the seed sweep",
  );
  check(
    attempt(reused("other", { keepSeed: true }), BOTH) !== 0 && /builds of cold/.test(lastErr),
    "fixture record refuses a seed build in a sweep on reused snapshots",
  );
  check(
    attempt(reused("t"), BOTH) !== 0 && /reused snapshots/.test(lastErr),
    "fixture record refuses a reusing sweep whose snapshots are its own",
  );
  rmSync(root, { recursive: true, force: true });
}

// --- page-data workers -------------------------------------------------------------
// "match" sizes Next's page-data pool to the build's CPUs through CIRCLE_NODE_TOTAL; the
// default leaves Next's own (every CPU of the machine) and an unknown mode is refused.
{
  const { pageWorkersEnv } = lib;
  let refused = false;
  try {
    pageWorkersEnv("all", "0-23");
  } catch {
    refused = true;
  }
  check(
    pageWorkersEnv("match", "0-23,48-55").CIRCLE_NODE_TOTAL === "32" &&
      Object.keys(pageWorkersEnv("default", "0-23")).length === 0 &&
      Object.keys(pageWorkersEnv(undefined, "0-23")).length === 0 &&
      refused,
    "page workers: match counts the build's CPUs, default sets nothing",
  );
}

// --- remote records -----------------------------------------------------------------
// record.mjs --host --out: the remote run writes the --out file's name under the host's
// gitignored bench/raw/remote/ (never over a record in the host's checkout, whatever --out
// names) and that file comes back to --out, never over the default record.
{
  const { remoteRecord } = await import("./hosts.mjs");
  const r = remoteRecord(
    ["ab", "--labels", "x", "--host", "h", "--out", "bench/turbopack-graph-52.json"],
    { repoDir: "/remote/repo" },
    "bench/turbopack-graph-52.json",
    "turbopack-graph-ab.json",
  );
  check(
    r.remote === "/remote/repo/bench/raw/remote/turbopack-graph-52.json" &&
      r.local.endsWith("/bench/turbopack-graph-52.json") &&
      JSON.stringify(r.args) === JSON.stringify(["ab", "--labels", "x", "--out", r.remote]),
    "record --host --out copies the named record back to --out",
  );
  const canon = remoteRecord(
    ["ab", "--host=h", "--out=x/turbopack-graph-scaling.json"],
    { repoDir: "/remote/repo" },
    "x/turbopack-graph-scaling.json",
    "turbopack-graph-ab.json",
  );
  check(
    canon.remote === "/remote/repo/bench/raw/remote/turbopack-graph-scaling.json" &&
      JSON.stringify(canon.args) === JSON.stringify(["ab", "--out", canon.remote]),
    "record --host --out never writes over a record in the host's checkout",
  );
}

// --- published records -------------------------------------------------------------
// No record under bench/ carries a kernel address (a perf symbol that did not resolve
// gives one; it shows this boot's kernel layout).
{
  const bench = new URL("../../bench/", import.meta.url).pathname;
  const files = [bench, join(bench, "turbopack-gym")].flatMap((d) =>
    readdirSync(d)
      .filter((f) => f.endsWith(".json") || f.endsWith(".md"))
      .map((f) => join(d, f)),
  );
  const hits = files.filter((f) => /0xffff[0-9a-f]{12}/.test(readFileSync(f, "utf8")));
  check(!hits.length, `no published record holds a kernel address (${hits.join(" ")})`);
}

// --- report keys ------------------------------------------------------------------
// report.mjs in a scratch repo holding the canonical records, a TURBOPACK-GRAPH.md with
// `keys`, and any extra files; returns the run and the rendered doc.
function reportWith(keys, extra = {}, args = []) {
  const dir = mkdtempSync(join(tmpdir(), "gym-report-"));
  try {
    const here = new URL(".", import.meta.url).pathname;
    const repo = join(here, "..", "..");
    mkdirSync(join(dir, "scripts", "turbopack-gym"), { recursive: true });
    mkdirSync(join(dir, "bench", "turbopack-gym"), { recursive: true });
    cpSync(join(here, "report.mjs"), join(dir, "scripts", "turbopack-gym", "report.mjs"));
    for (const f of ["turbopack-graph-ab.json", "turbopack-graph-scaling.json"])
      cpSync(join(repo, "bench", f), join(dir, "bench", f));
    writeFileSync(
      join(dir, "TURBOPACK-GRAPH.md"),
      "<!-- turbopack-graph:ab --><!-- /turbopack-graph:ab -->\n" +
        "<!-- turbopack-graph:scaling --><!-- /turbopack-graph:scaling -->\n" +
        keys.map((k) => `<!--v:${k}-->?<!--/v-->`).join("\n") +
        "\n",
    );
    for (const f of ["README.md", "SUMMARY.md", "bench/turbopack-gym/cache-drift.md"])
      writeFileSync(join(dir, f), "");
    for (const [f, body] of Object.entries(extra)) writeFileSync(join(dir, f), body);
    const r = spawnSync("node", [join(dir, "scripts", "turbopack-gym", "report.mjs"), ...args], {
      encoding: "utf8",
    });
    return { ...r, doc: readFileSync(join(dir, "TURBOPACK-GRAPH.md"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
// report.mjs names a missing optional record in its error (a doc key that needs it).
{
  const r = reportWith(["oc.mono-52.ratio"], {}, ["--check"]);
  check(
    r.status !== 0 && r.stderr.includes("no bench/turbopack-graph-52.json"),
    "report.mjs names a missing optional record",
  );
}
// rs.* keys: a route-stats record's medians, ratio and manifest count; an error naming a
// record that is absent.
{
  const rec = JSON.stringify({
    ratio: 0.25,
    manifests: { files: 2073, mb: 774.6 },
    median: { base: { s: 8, rssMiB: 1310 }, candidate: { s: 2, rssMiB: 113 } },
  });
  const r = reportWith(
    ["rs.c60.base.s", "rs.c60.candidate.rssMiB", "rs.c60.ratio", "rs.c60.manifests"],
    { "bench/turbopack-gym/route-stats-60.json": rec },
  );
  check(
    r.status === 0 &&
      r.doc.includes("<!--v:rs.c60.base.s-->8.00s<!--/v-->") &&
      r.doc.includes("<!--v:rs.c60.candidate.rssMiB-->113 MiB<!--/v-->") &&
      r.doc.includes("<!--v:rs.c60.ratio-->0.250<!--/v-->") &&
      r.doc.includes("<!--v:rs.c60.manifests-->2,073 files, 774.6 MB<!--/v-->"),
    "report.mjs renders rs.* keys from a route-stats record",
  );
  const missing = reportWith(["rs.c60.ratio"]);
  check(
    missing.status !== 0 && missing.stderr.includes("no route-stats record c60"),
    "report.mjs names a missing route-stats record",
  );
}
// na.* keys: a next-ab record's medians and ratio; an error naming a record that is absent
{
  const rec = JSON.stringify({
    median: {
      cold: {
        base: { wall: 80, turbopack: 45, after: 35 },
        candidate: { wall: 60, turbopack: 45, after: 15 },
        ratio: 0.75,
      },
    },
  });
  const r = reportWith(
    ["na.c62.cold.base.after", "na.c62.cold.candidate.wall", "na.c62.cold.ratio"],
    {
      "bench/turbopack-gym/next-ab-62.json": rec,
    },
  );
  check(
    r.status === 0 &&
      r.doc.includes("<!--v:na.c62.cold.base.after-->35.0s<!--/v-->") &&
      r.doc.includes("<!--v:na.c62.cold.candidate.wall-->60.0s<!--/v-->") &&
      r.doc.includes("<!--v:na.c62.cold.ratio-->0.750<!--/v-->"),
    "report.mjs renders na.* keys from a next-ab record",
  );
  const missing = reportWith(["na.c62.cold.ratio"]);
  check(
    missing.status !== 0 && missing.stderr.includes("no next-ab record c62"),
    "report.mjs names a missing next-ab record",
  );
}
// dr.*.memPeak keys: the median of a drift point's runs' memory peaks; an error for a point
// with no runs or a run without a peak, never NaN or a median of part of the runs.
{
  const rec = (runs) =>
    JSON.stringify({
      series: [{ edit: "import", points: [{ n: 0, b: { warm: { median: {}, runs } } }] }],
    });
  const f = "bench/turbopack-graph-drift-up72-24.json";
  const ok = reportWith(["dr.up72s24.import.b.0.warm.memPeak"], {
    [f]: rec([{ memPeakGiB: 4 }, { memPeakGiB: 5 }, { memPeakGiB: 4.5 }]),
  });
  check(
    ok.status === 0 &&
      ok.doc.includes("<!--v:dr.up72s24.import.b.0.warm.memPeak-->4.50 GiB<!--/v-->"),
    "report.mjs renders dr.*.memPeak as the median of the runs' peaks",
  );
  const empty = reportWith(["dr.up72s24.import.b.0.warm.memPeak"], { [f]: rec([]) });
  check(
    empty.status !== 0 && empty.stderr.includes("no b warm runs"),
    "dr.*.memPeak refuses a point with no runs",
  );
  const partial = reportWith(["dr.up72s24.import.b.0.warm.memPeak"], {
    [f]: rec([{ memPeakGiB: 4 }, {}, { memPeakGiB: 5 }]),
  });
  check(
    partial.status !== 0 && partial.stderr.includes("no memPeakGiB in every"),
    "dr.*.memPeak refuses a run without a memory peak",
  );
}
// cr.* keys: the median over a cache-read set's reps, a ratio of two medians, and an
// error naming a set the record does not have.
{
  const b = (binding, mode, turbopack) => ({ n: 0, binding, mode, wall: 20, turbopack });
  const probes = JSON.stringify({
    s: { builds: [b("base", "mmap", 10), b("base", "mmap", 14), b("x", "mmap", 4)] },
  });
  const extra = { "bench/turbopack-gym/cache-read-probes.json": probes };
  const ok = reportWith(["cr.s.base.mmap.0.turbopack", "cr.s.base.mmap.0.over.x.mmap"], extra);
  check(
    ok.status === 0 &&
      ok.doc.includes("<!--v:cr.s.base.mmap.0.turbopack-->12.0s<!--/v-->") &&
      ok.doc.includes("<!--v:cr.s.base.mmap.0.over.x.mmap-->3.0<!--/v-->"),
    "report.mjs renders cache-read medians and ratios",
  );
  const missing = reportWith(["cr.t.base.mmap.0.turbopack"], extra);
  check(
    missing.status !== 0 && missing.stderr.includes("no set t in cache-read-probes.json"),
    "report.mjs names a missing cache-read set",
  );
  // a top-level entry that is not a set of builds, and a build without the field
  const notSet = reportWith(["cr.method.base.mmap.0.turbopack"], {
    "bench/turbopack-gym/cache-read-probes.json": JSON.stringify({ method: { builds: "x" } }),
  });
  check(
    notSet.status !== 0 && notSet.stderr.includes("no set method in cache-read-probes.json"),
    "report.mjs refuses a cache-read entry that is not a set",
  );
  const noField = reportWith(["cr.s.base.mmap.0.wall"], {
    "bench/turbopack-gym/cache-read-probes.json": JSON.stringify({
      s: { builds: [{ n: 0, binding: "base", mode: "mmap", turbopack: 1 }] },
    }),
  });
  check(
    noField.status !== 0 && noField.stderr.includes("cr.s.base.mmap.0.wall: no wall"),
    "report.mjs refuses a cache-read build without the field",
  );
  // pageCache sets name the page cache (cold|hot) where other sets name the access mode
  const pc = reportWith(["cr.p.base.hot.0.turbopack"], {
    "bench/turbopack-gym/cache-read-probes.json": JSON.stringify({
      p: {
        builds: [
          { n: 0, binding: "base", mode: "mmap", pageCache: "cold", turbopack: 30 },
          { n: 0, binding: "base", mode: "mmap", pageCache: "hot", turbopack: 4 },
        ],
      },
    }),
  });
  check(
    pc.status === 0 && pc.doc.includes("<!--v:cr.p.base.hot.0.turbopack-->4.0s<!--/v-->"),
    "report.mjs reads a pageCache set by its page cache",
  );
}

// --- cpuCount counts distinct CPUs ------------------------------------------------------
{
  // the cpuset and the CPU locks take the distinct CPUs of a list; the page-data pool sized
  // to match (pageWorkersEnv) must count the same CPUs, not the length of each range
  check(
    lib.cpuCount("0-3,2-5") === 6 &&
      lib.cpuCount("0-23") === 24 &&
      lib.cpuCount("4,4") === 1 &&
      lib.pageWorkersEnv("match", "0-3,2-5").CIRCLE_NODE_TOTAL === "6",
    `cpuCount counts each CPU once (0-3,2-5 -> ${lib.cpuCount("0-3,2-5")})`,
  );
}

// --- a build's wall time ends when its scope is gone ------------------------------------
{
  // In an A/B, the build that finishes second was timed when this process got round to its
  // exit, which was after it had fingerprinted the first build's output (seconds).
  const { readSamples } = await import("./bench.mjs");
  const t = 1_700_000_000_000;
  const out = `${t} 10 1 100\n${t + 100} 20 2 300\n${t + 200} 30 3 200\nend ${t + 300}\n`;
  const r = readSamples(out, t + 4000);
  check(
    r.endMs === t + 300 && r.samples.length === 3 && r.memPeak === 300,
    `a build's wall time ends when the sampler saw its scope gone, not when this process handled its exit (end ${r.endMs - t} ms, ${r.samples.length} samples)`,
  );
  // The sampler itself, on a directory standing in for the scope's cgroup: a read that fails
  // once while the scope lives (its cpu.stat taken away, then put back) is not the end.
  const { SAMPLER } = await import("./bench.mjs");
  const cg = mkdtempSync(join(tmpdir(), "gym-selftest-sampler-"));
  const put = () => {
    writeFileSync(join(cg, "cpu.stat"), "usage_usec 1\nsystem_usec 1\n");
    writeFileSync(join(cg, "memory.peak"), "1\n");
  };
  put();
  const sp = spawn("python3", ["-c", SAMPLER, cg, "0.01"], { stdio: ["pipe", "pipe", "inherit"] });
  let got = "";
  let onLine = () => {};
  sp.stdout.on("data", (d) => {
    got += d;
    onLine();
  });
  const lines = () => got.split("\n").filter(Boolean).length;
  const nextLine = () => {
    const n = lines();
    return new Promise((r) => (onLine = () => lines() > n && r()));
  };
  await nextLine(); // the sampler has seen the scope
  rmSync(join(cg, "cpu.stat"));
  // the one timed step: long enough for a sampler polling every 10 ms to read the gap
  await new Promise((r) => setTimeout(r, 300));
  put();
  await nextLine(); // it reads the scope again
  const lastSeen = Number(got.trim().split("\n").at(-1).split(" ")[0]);
  rmSync(cg, { recursive: true, force: true });
  sp.stdin.end();
  await new Promise((r) => sp.on("close", r));
  const sampledEnd = readSamples(got, 0).endMs;
  check(
    sampledEnd >= lastSeen,
    `the sampler's end is after its last sample, not at a read that failed mid-build (${sampledEnd - lastSeen} ms)`,
  );
  // a sampler stopped before it saw the scope go leaves the caller's clock
  check(readSamples(`${t} 10 1 100\n`, t + 50).endMs === t + 50, "wall end without an end line");
}

// --- route-stats.mjs paths ---------------------------------------------------------
{
  // a relative --patch must be found although `patch -d` runs in another directory: the run
  // gets past the patch and stops at the fixture app, which has no typescript
  const { routeStats } = await import("./route-stats.mjs");
  const dir = mkdtempSync(join(tmpdir(), "gym-selftest-route-paths-"));
  try {
    mkdirSync(join(dir, "output", "diagnostics"), { recursive: true });
    writeFileSync(join(dir, "output", "diagnostics", "route-bundle-stats.json"), "[]");
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "app", "package.json"), "{}");
    const patch = relative(
      process.cwd(),
      join(lib.CANDIDATES, "60-route-stats-json-manifest.patch"),
    );
    let message = "";
    try {
      await routeStats({
        output: join(dir, "output"),
        app: join(dir, "app"),
        patch,
        reps: 1,
        cpu: "0",
      });
    } catch (e) {
      message = e.message;
    }
    check(
      !patch.startsWith("/") && /typescript/.test(message) && !/patch file/.test(message),
      `route-stats.mjs applies a patch given by a relative path (${message.split("\n")[0]})`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- climb.mjs measures native candidates only ------------------------------------------
{
  // a candidate whose patch changes only Next.js's JavaScript/TypeScript would build an
  // unchanged binding: climb must skip it (route-stats.mjs or next-ab.mjs measure those)
  const ok = typeof lib.nativeCandidate === "function";
  const rust = { patch: "bench/turbopack-gym/candidates/61-shared-manifest-entry-parts.patch" };
  const js = { patch: "bench/turbopack-gym/candidates/60-route-stats-json-manifest.patch" };
  const climbSrc = readFileSync(new URL("./climb.mjs", import.meta.url), "utf8");
  check(
    ok &&
      lib.nativeCandidate(rust) === true &&
      lib.nativeCandidate(js) === false &&
      lib.nativeCandidate({ env: { A: "1" } }) === true &&
      /nativeCandidate\(cand\)/.test(climbSrc),
    "climb.mjs skips a candidate whose patch changes no native source",
  );
  // a patch that also changes Next.js's JavaScript would be climbed with that half unrun
  const dir = mkdtempSync(join(tmpdir(), "gym-selftest-mixed-"));
  try {
    const mixed = join(dir, "mixed.patch");
    writeFileSync(
      mixed,
      "--- a/crates/x/src/lib.rs\n+++ b/crates/x/src/lib.rs\n--- a/packages/next/src/y.ts\n+++ b/packages/next/src/y.ts\n",
    );
    const deleted = join(dir, "deleted.patch");
    writeFileSync(
      deleted,
      "diff --git a/crates/x/src/lib.rs b/crates/x/src/lib.rs\n--- a/crates/x/src/lib.rs\n+++ b/crates/x/src/lib.rs\ndiff --git a/packages/next/src/y.ts b/packages/next/src/y.ts\ndeleted file mode 100644\n--- a/packages/next/src/y.ts\n+++ /dev/null\n",
    );
    const renamed = join(dir, "renamed.patch");
    writeFileSync(
      renamed,
      "diff --git a/crates/x/src/lib.rs b/crates/x/src/lib.rs\n--- a/crates/x/src/lib.rs\n+++ b/crates/x/src/lib.rs\ndiff --git a/packages/next/src/y.ts b/crates/x/src/y.rs\nsimilarity index 100%\nrename from packages/next/src/y.ts\nrename to crates/x/src/y.rs\n",
    );
    check(
      ok &&
        lib.nativeCandidate({ patch: mixed }) === false &&
        lib.nativeCandidate({ patch: deleted }) === false &&
        lib.nativeCandidate({ patch: renamed }) === false,
      "climb.mjs skips a candidate whose patch also changes, deletes or renames Next.js's JavaScript",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- route-stats.mjs samples do not block signals ---------------------------------------
{
  // each sample is an awaited child process, killed on abort, and the loop checks for an
  // abort before each sample, so SIGINT/SIGTERM stop the run instead of waiting for all
  const rs = await import("./route-stats.mjs");
  const src = readFileSync(new URL("./route-stats.mjs", import.meta.url), "utf8");
  let ticked = false;
  const timer = setTimeout(() => (ticked = true), 50);
  const r = typeof rs.runSample === "function" ? await rs.runSample("sleep", ["0.5"]) : null;
  clearTimeout(timer);
  check(
    r?.status === 0 && ticked && !/spawnSync\(/.test(src) && /checkAborted\(\)/.test(src),
    "route-stats.mjs runs each sample as an awaited child and checks for an abort between them",
  );
}

// --- next-ab.mjs and next-overlay.cjs ---------------------------------------------------
{
  const { buildOverlays, overlayEnv, patchedFiles } = await import("./next-ab.mjs");
  const throws = (f) => {
    try {
      f();
      return "";
    } catch (e) {
      return e.message;
    }
  };
  check(
    /under packages\/next\/src\//.test(
      throws(() => patchedFiles("--- a/crates/x.rs\n+++ b/crates/x.rs\n")),
    ) && /changes no file/.test(throws(() => patchedFiles("nothing\n"))),
    "next-ab.mjs takes patches to Next.js TypeScript sources only",
  );
  // the preload runs a replacement in place of a dist file, under its name, and logs the load
  const dir = mkdtempSync(join(tmpdir(), "gym-selftest-overlay-"));
  try {
    const dist = join(dir, "node_modules", "next", "dist");
    mkdirSync(join(dist, "lib"), { recursive: true });
    writeFileSync(join(dist, "lib", "dep.js"), "module.exports = 'dep';\n");
    writeFileSync(join(dist, "x.js"), "module.exports = 'stock';\n");
    writeFileSync(join(dir, "x-new.js"), "module.exports = 'replaced ' + require('./lib/dep');\n");
    const log = join(dir, "overlay.log");
    const r = spawnSync(
      process.execPath,
      ["-p", `require(${JSON.stringify(join(dist, "x.js"))})`],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          ...overlayEnv({ [join(dist, "x.js")]: join(dir, "x-new.js") }, log),
        },
      },
    );
    const logged = existsSync(log) ? readFileSync(log, "utf8") : "";
    check(
      r.stdout.trim() === "replaced dep" && logged.includes(`${r.pid} ${join(dist, "x.js")}`),
      `next-overlay.cjs loads the replacement under the dist file's name and logs it (${r.stdout.trim() || r.stderr.slice(0, 200)})`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // on the quick app (its own typescript and next): candidate 62 replaces the app's
  // dist/server/config-shared.js, base and candidate compiled from the vendored source
  const quick = join(APPS, "quick");
  if (!vendored) notApplicable("next-ab.mjs overlay of candidate 62");
  else if (existsSync(join(quick, "node_modules", "typescript"))) {
    const work = mkdtempSync(join(tmpdir(), "gym-selftest-next-ab-"));
    try {
      const { overlays, sources } = buildOverlays({
        app: quick,
        patch: join(lib.CANDIDATES, "62-available-parallelism.patch"),
        work,
      });
      const [target] = Object.keys(overlays.candidate);
      const text = (side) => readFileSync(overlays[side][target], "utf8");
      check(
        target.endsWith("/next/dist/server/config-shared.js") &&
          existsSync(target) &&
          Object.keys(overlays.base).join() === target &&
          sources["config-shared.ts"] &&
          text("candidate").includes("availableParallelism()") &&
          !text("base").includes("availableParallelism()"),
        "next-ab.mjs compiles base and candidate 62 over the app's dist/server/config-shared.js",
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  } else check(false, "the quick app has typescript (next-ab.mjs overlay test)");
}

// --- published records carry no boot id ----------------------------------------------
{
  // the boot id is for raw logs only; records written straight to bench/ take the machine
  // fields without it
  const pub = lib.publicMachine ? lib.publicMachine() : lib.machine();
  const writers = ["route-stats.mjs", "next-ab.mjs"].filter((f) =>
    /machine: machine\(\)/.test(readFileSync(new URL(`./${f}`, import.meta.url), "utf8")),
  );
  check(
    !("boot" in pub) && pub.instanceType !== undefined && writers.length === 0,
    `records written by route-stats.mjs and next-ab.mjs leave out the boot id (${writers.join(", ") || "none embed machine()"})`,
  );
}

// --- next-ab.mjs warm builds use the cache -------------------------------------------
{
  // a patched binding is built from a dirty next.js tree and, without
  // TURBO_ENGINE_IGNORE_DIRTY, writes its cache where the next build deletes it: next-ab must
  // set it like drift.mjs, and refuse a warm build that rebuilt the module graph
  const { buildEnv, checkWarm } = await import("./next-ab.mjs");
  let refused = "";
  try {
    checkWarm({ graph: { s: 4 } }, "candidate");
  } catch (e) {
    refused = e.message;
  }
  check(
    buildEnv?.({ A: "1" }).TURBO_ENGINE_IGNORE_DIRTY === "1" &&
      buildEnv({ A: "1" }).A === "1" &&
      /rebuilt the module graph/.test(refused) &&
      checkWarm({ graph: null }, "base") === undefined,
    "next-ab.mjs keeps the cache of a patched binding and refuses a warm build that did not use it",
  );
}

// --- bench.mjs --node ----------------------------------------------------------------
{
  // a build with another node binary records that binary's version and hash
  const { prepare } = await import("./bench.mjs");
  const quick = join(APPS, "quick");
  const p = prepare({ binding: "stock", app: quick, node: process.execPath });
  const plain = prepare({ binding: "stock", app: quick });
  check(
    p.node === process.execPath &&
      p.buildNode.startsWith(`${process.version} (`) &&
      /\([0-9a-f]{16}\)$/.test(p.buildNode) &&
      plain.buildNode === process.version,
    `bench.mjs records the node binary a build runs on (${p.buildNode})`,
  );
}

// --- bench.mjs --node on the command line ------------------------------------------------
{
  // the CLI takes --node and hands it to bench(): with a binary that does not exist the run
  // fails resolving that binary, not on an unknown flag
  const r = spawnSync(
    process.execPath,
    [
      new URL("./bench.mjs", import.meta.url).pathname,
      "--node",
      "/nonexistent/gym-selftest-node",
      "--binding",
      "stock",
      "--app",
      "quick",
      "--cpus",
      "0-1",
    ],
    { encoding: "utf8", env: process.env, timeout: 60000 },
  );
  check(
    r.status !== 0 && !/unknown flag/.test(r.stderr) && /gym-selftest-node|ENOENT/.test(r.stderr),
    `bench.mjs accepts --node and runs the build with it (${(r.stderr.match(/Error[^\n]*/) || [""])[0].slice(0, 100)})`,
  );
}

// --- process-start probes count successful launches only ------------------------------
{
  // a launch that failed (resource limits at a large heap) would otherwise be timed as a
  // fast start: both probes check the child's exit before keeping a sample
  const py = readFileSync(new URL("./process-start-cost.py", import.meta.url), "utf8");
  const js = readFileSync(new URL("./process-start-cost.mjs", import.meta.url), "utf8");
  check(
    /waitstatus_to_exitcode|WEXITSTATUS|status != 0/.test(py) && /\.status !== 0|\.error/.test(js),
    "process-start-cost.{py,mjs} refuse a launch that did not exit 0",
  );
}

// --- every installed binding carries its source ---------------------------------------
{
  // a store entry without candidate.diff and source.json resolves to "no head, empty diff",
  // which a record reads as unpatched canary: writeSource writes both, and each script that
  // installs a binding it built calls it
  const { writeSource } = await import("./build.mjs");
  const repo = mkdtempSync(join(tmpdir(), "gym-selftest-src-"));
  const out = mkdtempSync(join(tmpdir(), "gym-selftest-entry-"));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { encoding: "utf8" },
    );
  try {
    git("init", "-q");
    writeFileSync(join(repo, "tracked.rs"), "fn a() {}\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("branch", "gym/base");
    writeFileSync(join(repo, "tracked.rs"), "fn a() { patched(); }\n");
    writeFileSync(join(repo, "untracked.rs"), "fn b() {}\n");
    writeSource(repo, out, "x-fp", { profile: "ship" });
    const diff = readFileSync(join(out, "candidate.diff"), "utf8");
    const src = JSON.parse(readFileSync(join(out, "source.json"), "utf8"));
    check(
      /patched\(\)/.test(diff) && /untracked\.rs/.test(diff),
      "writeSource: the stored diff holds a tracked change and an untracked file",
    );
    check(
      src.name === "x-fp" &&
        src.head === git("rev-parse", "HEAD").trim() &&
        src.base === git("rev-parse", "gym/base").trim() &&
        src.profile === "ship",
      "writeSource: source.json names the head, gym/base and the profile",
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
  const installers = [
    new URL("./build.mjs", import.meta.url),
    new URL("../../bench/turbopack-gym/tools/new-route/fp-binding.mjs", import.meta.url),
  ];
  for (const u of installers) {
    const text = readFileSync(u, "utf8");
    const at = text.indexOf("installBinding(name, tmp)");
    check(
      at > 0 && text.lastIndexOf("writeSource(", at) > text.lastIndexOf("cargoBuild(", at),
      `${u.pathname.split("/").at(-1)} writes the source record of the binding it installs`,
    );
  }
}

// --- record writers check each build's binding against bindings.json ------------------
{
  // a record names a binding from bindings.json; each build's binding source must be that
  // entry's head and diff, or the record would credit results to a stack it did not measure
  const map = { x: { head: "h1", diffSha256: "d1", patches: [] } };
  const good = { id: "r1", binding: "x", bindingSource: { head: "h1", diffSha256: "d1" } };
  const stale = { id: "r2", binding: "x", bindingSource: { head: "h1", diffSha256: "d2" } };
  const unknown = { id: "r3", binding: "y", bindingSource: { head: "h1", diffSha256: "d1" } };
  const throws = (f) => {
    try {
      f();
      return false;
    } catch {
      return true;
    }
  };
  const fn = lib.checkBindingSource;
  const users = ["drift.mjs", "next-ab.mjs"].filter(
    (f) => !/checkBindingSource\(/.test(readFileSync(new URL(`./${f}`, import.meta.url), "utf8")),
  );
  check(
    typeof fn === "function" &&
      !throws(() => fn(map, good)) &&
      throws(() => fn(map, stale)) &&
      throws(() => fn(map, unknown)) &&
      users.length === 0,
    `drift.mjs and next-ab.mjs check each build's binding against bindings.json (missing: ${users.join(", ") || "none"})`,
  );
}

// --- JSONL after a lost machine ------------------------------------------------------------
{
  const { repairJsonl, readJsonl } = await import(LIB);
  const dir = mkdtempSync(join(tmpdir(), "gym-jsonl-"));
  const f = join(dir, "a.jsonl");
  writeFileSync(f, '{"a":1}\n{"b":');
  const tail = repairJsonl(f);
  check(
    tail === '{"b":' && readFileSync(f, "utf8") === '{"a":1}\n',
    "repairJsonl cuts off a partial last line",
  );
  writeFileSync(f, '{"a":1}\n{"b":2}');
  check(
    repairJsonl(f) === null && readJsonl(f).length === 2 && readFileSync(f, "utf8").endsWith("\n"),
    "repairJsonl ends a complete last record that lacks its newline",
  );
  writeFileSync(f, '{"a":1}\n{"b":\n{"c":3}\n');
  let threw = false;
  try {
    repairJsonl(f);
    readJsonl(f);
  } catch {
    threw = true;
  }
  check(threw, "a malformed complete JSONL line is still rejected");
  rmSync(dir, { recursive: true, force: true });
  // drift picks the sweep to resume, and repairs its logs, under the app's lock: a --resume
  // that waited for another must see what that one finished
  const src = readFileSync(new URL("./drift.mjs", import.meta.url), "utf8");
  const lockAt = src.indexOf("await withLock(`drift-${appName}`");
  const logsAt = src.indexOf('withLock("drift-logs"');
  check(
    lockAt > 0 &&
      logsAt > lockAt &&
      src.indexOf("resumable(readJsonl(PLANS)") > logsAt &&
      src.indexOf("repairJsonl(f)") > logsAt &&
      // the attempt is logged in that same step, before the tree is restored or hashed
      src.search(/mode: "attempt",\s+machine: machine\(\)/) > logsAt &&
      src.search(/mode: "attempt",\s+machine: machine\(\)/) <
        src.indexOf("const restored = restoreJournal"),
    "drift chooses the sweep to resume under the app lock, and repairs the shared logs under their own lock",
  );
  // the fixture bench shares an app's journal, snapshots and .next between runs: it restores the journal,
  // and does everything after, under that app's lock, which is the one drift.mjs takes
  const fsrc = readFileSync(
    new URL("../../bench/turbopack-gym/tools/fixture/fixture-bench.mjs", import.meta.url),
    "utf8",
  );
  const fLock = fsrc.indexOf("await withLock(`drift-${a.app}`");
  check(
    fLock > 0 &&
      fsrc.indexOf("withCpus(cpus") > fLock &&
      fsrc.indexOf("  restoreJournal();") > fLock,
    "the fixture bench restores and edits an app under the app's lock",
  );
  // --reuse-seeds builds no seed, so with --keep the kept pristine output is the first binding's snapshot,
  // copied once the snapshots are checked and before the plan is logged
  const fKeep = fsrc.indexOf(
    'if (opts.reuseSeeds && a.keep) copyTree(join(SNAP, bindings[0]), join(OUT, "pristine"))',
  );
  check(
    fKeep > fsrc.indexOf("--reuse-seeds: no snapshot of this tree") &&
      fKeep < fsrc.indexOf('sweep: "plan"'),
    "the fixture bench keeps the reused snapshot as the pristine output of a --reuse-seeds --keep sweep",
  );
  // --preread fails unless it read at least one byte of the restored cache: a pipeline without pipefail
  // exits 0 when find fails, and the sweep would be recorded as pre-read
  check(
    /preread\)[\s\S]{0,200}set -o pipefail; find "\$1" -type f -print0 \| xargs -0 cat \| wc -c/.test(
      fsrc,
    ) && fsrc.includes("--preread read nothing"),
    "the fixture bench's --preread fails when it reads nothing",
  );
}

// --- climb order ------------------------------------------------------------------------
{
  const { climbOrder } = await import(LIB);
  // 68 is written on u1 and 69 on 68: name order alone would try 68 and 69 first
  const order = climbOrder([
    { name: "67-x" },
    { name: "68-y", requires: ["u1-z"] },
    { name: "69-w", requires: ["68-y"] },
    { name: "u1-z" },
    { name: "70-v", requires: ["not-a-candidate"] },
  ]);
  check(
    order.join() === "67-x,u1-z,68-y,69-w,70-v",
    `climb evaluates a candidate after the ones it requires (${order.join()})`,
  );
  let threw = false;
  try {
    climbOrder([
      { name: "a", requires: ["b"] },
      { name: "b", requires: ["a"] },
    ]);
  } catch {
    threw = true;
  }
  check(threw, "climb refuses candidates that require each other");
  // the real candidates: every requirement names a candidate, and comes before it
  const dir = new URL("../../bench/turbopack-gym/candidates/", import.meta.url).pathname;
  const cands = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({ name: f.slice(0, -5), ...JSON.parse(readFileSync(dir + f, "utf8")) }));
  const real = climbOrder(cands);
  check(
    cands.every((c) =>
      (c.requires || []).every((r) => real.includes(r) && real.indexOf(r) < real.indexOf(c.name)),
    ),
    "every candidate's requirement is a candidate evaluated before it",
  );
  // climb.mjs orders by it, and leaves a candidate pending (no result) until its requirements
  // are in the incumbent
  const climbSrc = readFileSync(new URL("./climb.mjs", import.meta.url), "utf8");
  check(
    /const names = climbOrder\(/.test(climbSrc) &&
      /cand\.requires \|\| \[\]\)\.filter\(\(r\) => !inc\.accepted\.some/.test(climbSrc),
    "climb.mjs evaluates in requires order and waits for a candidate's requirements",
  );
  // u1 replaces 22's runner, so it and the candidates on it are compared with drift.mjs, not
  // climbed onto an incumbent that has 22
  check(
    /if \(cand\.climb === false\)/.test(climbSrc) &&
      ["u1-upstream-scalability", "68-sharded-heap-band", "69-heap-pick-free-shard"].every(
        (n) => cands.find((c) => c.name === n)?.climb === false,
      ),
    "climb.mjs skips candidates marked climb: false, and u1, 68 and 69 are",
  );
}

// --- registered apps: random build ids, moves across filesystems, next-ab dist dirs ----
{
  const { fingerprint } = await import("./bench.mjs");
  // two builds of one tree by an app that keeps Next.js's random build id
  const out = (name, id, page) => {
    const d = mkdtempSync(join(tmpdir(), `gym-selftest-${name}-`));
    writeFileSync(join(d, "BUILD_ID"), id);
    mkdirSync(join(d, "static", id), { recursive: true });
    writeFileSync(join(d, "static", id, "_buildManifest.js"), `self.m={buildId:"${id}"}`);
    mkdirSync(join(d, "server", "app"), { recursive: true });
    writeFileSync(join(d, "server", "app", "index.html"), `<p>${page}</p><s>${id}</s>`);
    return d;
  };
  const a = out("bid-a", "Qx7mPz2LkV9sDf3HnB8wR", "same page");
  const b = out("bid-b", "Jt4yWc6NaE1uGo5KrM0vX", "same page");
  const c = out("bid-c", "Zp8bTf2QsL7hVn4XcD1kY", "other page");
  const [fa, fb, fc] = [await fingerprint(a), await fingerprint(b), await fingerprint(c)];
  for (const d of [a, b, c]) rmSync(d, { recursive: true, force: true });
  check(
    fa.sha === fb.sha && fa.sha !== fc.sha,
    "two builds that differ only in a random build id have one fingerprint, and a changed page still differs",
  );
  const lib = await import("./lib.mjs");
  const devOf = (p) => (existsSync(p) ? statSync(p).dev : null);
  const other = ["/dev/shm", lib.ROOT].find(
    (p) => devOf(p) != null && devOf(p) !== devOf(tmpdir()),
  );
  if (!lib.moveDir)
    check(false, "lib.mjs moves an output directory across filesystems (no moveDir)");
  else if (!other) notApplicable("a move across filesystems (one filesystem here)");
  else {
    const src = mkdtempSync(join(tmpdir(), "gym-selftest-move-"));
    writeFileSync(join(src, "f.txt"), "kept");
    symlinkSync("../elsewhere", join(src, "link"));
    const dest = join(mkdtempSync(join(other, "gym-selftest-move-dest-")), "output");
    lib.moveDir(src, dest);
    check(
      !existsSync(src) &&
        readFileSync(join(dest, "f.txt"), "utf8") === "kept" &&
        readlinkSync(join(dest, "link")) === "../elsewhere",
      `lib.mjs moves an output directory across filesystems (${tmpdir()} to ${other})`,
    );
    rmSync(dirname(dest), { recursive: true, force: true });
  }
  const here = new URL(".", import.meta.url).pathname;
  const srcOf = (f) => readFileSync(join(here, f), "utf8");
  check(
    /moveDir\(r\.distDir, /.test(srcOf("ab.mjs")) &&
      /moveDir\(dist, rec\.distDir\)/.test(srcOf("drift.mjs")) &&
      !/renameSync\((r\.distDir|dist), /.test(srcOf("ab.mjs") + srcOf("drift.mjs")),
    "ab.mjs and drift.mjs keep a differing output with moveDir, which works across filesystems",
  );
  const nab = srcOf("next-ab.mjs");
  check(
    /const distName = `\$\{DIST\}-\$\{basename\(work\)/.test(nab) &&
      /distDir: distName,/.test(nab) &&
      !/distDir: DIST,/.test(nab),
    "next-ab.mjs builds into a dist directory of its own, so two comparisons of one app never share one",
  );
}

// --- output fingerprint: links and worker processes ----------------------------------
{
  // a symlink in the output (a standalone build links external packages there) counts by its
  // target path: a directory it points at is not read as a file, and what a link to a file
  // holds does not count
  const { outputFiles, outputFilesParallel } = await import(
    new URL("./bench.mjs", import.meta.url).pathname
  );
  const dir = mkdtempSync(join(tmpdir(), "gym-fp-"));
  const out = join(dir, ".next-gym-a");
  mkdirSync(join(out, "node_modules"), { recursive: true });
  mkdirSync(join(dir, "pkg"));
  writeFileSync(join(dir, "target.txt"), "one");
  writeFileSync(join(out, "a.txt"), "x");
  symlinkSync("../../pkg", join(out, "node_modules", "pkg-1"));
  symlinkSync("../../pkg", join(out, "node_modules", "pkg-2"));
  symlinkSync("../../nowhere", join(out, "node_modules", "pkg-3"));
  symlinkSync("../target.txt", join(out, "t.txt"));
  const hashOf = (p) => outputFiles(out).find(([r]) => r === p)?.[1];
  const tBefore = hashOf("t.txt");
  writeFileSync(join(dir, "target.txt"), "two");
  check(
    outputFiles(out).length === 5 &&
      hashOf("node_modules/pkg-1") === hashOf("node_modules/pkg-2") &&
      hashOf("node_modules/pkg-1") !== hashOf("node_modules/pkg-3") &&
      tBefore === hashOf("t.txt"),
    "the output fingerprint records a symlink by its target path, whatever it points at",
  );
  // hashed on worker processes (under the CPU locks of the CPUs they are pinned to), a large
  // output gives the same entries in the same order
  for (let i = 0; i < 60; i++)
    writeFileSync(join(out, `chunk-${i}.js`), `/* ${out} */ var a${i} = "${"x".repeat(i * 50)}";`);
  const tryIt = (f, ms = 60000) =>
    Promise.race([
      f().then(
        (v) => ({ v }),
        (e) => ({ e }),
      ),
      new Promise((r) =>
        setTimeout(() => r({ e: new Error(`no answer in ${ms} ms`) }), ms).unref(),
      ),
    ]);
  const fpCpus = `0-${Math.min(3, availableParallelism() - 1)}`;
  const nWorkers = Math.min(4, availableParallelism());
  if (nWorkers < 2) notApplicable("fingerprint worker processes (one CPU)");
  else {
    const parallel = await lib.withCpus(fpCpus, () =>
      tryIt(() => outputFilesParallel(out, fpCpus, 10)),
    );
    check(
      parallel.v?.length === 65 && JSON.stringify(parallel.v) === JSON.stringify(outputFiles(out)),
      `the output fingerprint hashed on ${nWorkers} worker processes equals the one hashed here${parallel.e ? ` (${parallel.e.message})` : ""}`,
    );
    // one entry per worker: one worker blocks on a FIFO, one fails on a socket (which nothing,
    // root included, can read as a file). The call rejects, and no worker outlives it.
    const out2 = join(dir, ".next-gym-b");
    mkdirSync(out2);
    const fifo = spawnSync("mkfifo", [join(out2, "blocks")]);
    const { createServer: createSocket } = await import("node:net");
    const sock = createSocket();
    await new Promise((r) => sock.listen(join(out2, "socket.js"), r));
    for (let i = 0; i < nWorkers - 2; i++) writeFileSync(join(out2, `c${i}.js`), "c");
    const failed = await lib.withCpus(fpCpus, () =>
      tryIt(() => outputFilesParallel(out2, fpCpus, 1)),
    );
    sock.close();
    const left = spawnSync("pgrep", ["-f", out2], { encoding: "utf8" }).stdout.trim();
    if (left) spawnSync("pkill", ["-KILL", "-f", out2]);
    check(
      fifo.status === 0 && /fingerprint worker/.test(failed.e?.message || "") && !left,
      `a failing fingerprint worker stops the others: the call rejects and none outlives it (mkfifo ${fifo.status}; ${failed.e?.message ?? "no error"}; left: ${left || "none"})`,
    );
  }
  rmSync(dir, { recursive: true, force: true });
}

// --- registered apps --------------------------------------------------------------------
{
  const { localApps, localApp, appDir, localAppEnv, mergeBuildEnv, gymOwnedEnv } = await import(
    LIB
  );
  const dir = mkdtempSync(join(tmpdir(), "gym-apps-"));
  const file = join(dir, "apps.local.json");
  const entry = {
    path: "/srv/example-app",
    distDirEnv: "EXAMPLE_DIST_DIR",
    env: { NODE_OPTIONS: "--max-old-space-size=4096" },
    passEnv: ["EXAMPLE_PROXY"],
  };
  const load = (apps) => {
    writeFileSync(file, JSON.stringify(apps));
    try {
      return localApps(file);
    } catch (e) {
      return e;
    }
  };
  const apps = load({ "example-app": entry });
  check(
    !(apps instanceof Error) && apps["example-app"]?.path === entry.path,
    "a valid entry loads",
  );
  check(
    JSON.stringify(localApps(join(dir, "absent.json"))) === "{}",
    "no apps.local.json is no registered apps",
  );
  for (const [what, bad] of [
    ["a relative path", { ...entry, path: "example-app" }],
    ["no dist directory variable", { ...entry, distDirEnv: undefined }],
    ["an env value that is not a string", { ...entry, env: { N: 1 } }],
    ["an env setting PATH", { ...entry, env: { PATH: "/bin" } }],
    ["a passEnv copying a MONOLITH_ variable", { ...entry, passEnv: ["MONOLITH_DIST_DIR"] }],
    ["the dist directory variable in env", { ...entry, env: { EXAMPLE_DIST_DIR: ".next" } }],
    ["a dist directory variable the gym sets", { ...entry, distDirEnv: "NEXT_TEST_NATIVE_DIR" }],
    ["exclusive that is not a boolean", { ...entry, exclusive: "yes" }],
    ["an env that is a list", { ...entry, env: ["N=1"] }],
    ["a passEnv that is not a list", { ...entry, passEnv: "EXAMPLE_PROXY" }],
    ["a passEnv entry that is not a variable name", { ...entry, passEnv: ["1PROXY"] }],
    ["the dist directory variable in passEnv", { ...entry, passEnv: ["EXAMPLE_DIST_DIR"] }],
    ["an env setting NEXT_TELEMETRY_DISABLED", { ...entry, env: { NEXT_TELEMETRY_DISABLED: "0" } }],
    ["a generated app's directory", { ...entry, path: join(APPS, "quick") }],
  ])
    check(load({ "example-app": bad }) instanceof Error, `apps.local.json refuses ${what}`);
  for (const [what, name] of [
    ["a name that is not letters, digits, - and _", "example app"],
    ["a generated app's name", "monolith"],
  ])
    check(load({ [name]: entry }) instanceof Error, `apps.local.json refuses ${what}`);
  // one registration per directory, compared by real path: two names for one folder would
  // build it with whichever entry a path lookup finds first, and its lock
  check(
    load({ "example-app": entry, other: { ...entry, exclusive: true } }) instanceof Error &&
      load({ "example-app": entry, other: { ...entry, path: "/srv/example-app/" } }) instanceof
        Error,
    "apps.local.json refuses two names for one app directory",
  );
  // every variable bench.mjs sets for a build is one an entry may not set
  const benchSrc = readFileSync(new URL("./bench.mjs", import.meta.url), "utf8");
  const childEnvBlock = benchSrc.slice(benchSrc.indexOf("const childEnv = {"));
  const setByBench = [
    ...childEnvBlock.slice(0, childEnvBlock.indexOf("};")).matchAll(/^\s+([A-Z][A-Z0-9_]+):/gm),
    ...benchSrc.matchAll(/childEnv\.([A-Z][A-Z0-9_]+) =/g),
  ].map((m) => m[1]);
  check(
    setByBench.length >= 8 && setByBench.every(gymOwnedEnv),
    `every variable bench.mjs sets for a build is gym-owned (${setByBench.filter((k) => !gymOwnedEnv(k)).join(", ") || `${setByBench.length} checked`})`,
  );
  check(
    JSON.stringify(
      mergeBuildEnv(
        { NODE_OPTIONS: "--max-old-space-size=4096", A: "1" },
        { NODE_OPTIONS: "--require=/hook.cjs", A: "2" },
      ),
    ) === JSON.stringify({ NODE_OPTIONS: "--max-old-space-size=4096 --require=/hook.cjs", A: "2" }),
    "a caller's NODE_OPTIONS adds to a registered app's instead of replacing it",
  );
  check(
    mergeBuildEnv({ NODE_OPTIONS: "--max-old-space-size=4096" }, { NODE_OPTIONS: "" })
      .NODE_OPTIONS === "--max-old-space-size=4096",
    "an empty NODE_OPTIONS from a caller does not drop the app's",
  );
  check(
    appDir("constructor", apps) === join(APPS, "constructor") &&
      localApp("constructor", apps) === null &&
      localApp("quick", { x: { ...entry, path: resolve("quick") } }) === null,
    "a name is never looked up through the object prototype, and a bare name is not a path",
  );
  check(appDir("example-app", apps) === entry.path, "a registered name resolves to its path");
  check(
    appDir("quick", apps) === join(APPS, "quick"),
    "a generated app's name resolves under APPS",
  );
  check(appDir("/srv/other/", apps) === "/srv/other", "a path resolves as given");
  check(
    localApp("/srv/example-app/", apps)?.name === "example-app" && localApp("quick", apps) === null,
    "a registered app is found by its path, and a generated one is not registered",
  );
  const env = localAppEnv({ name: "example-app", ...entry }, ".next-gym-x", {
    EXAMPLE_PROXY: "http://proxy.example:8080",
    UNLISTED: "x",
  });
  check(
    JSON.stringify(env) ===
      JSON.stringify({
        NODE_OPTIONS: "--max-old-space-size=4096",
        EXAMPLE_PROXY: "http://proxy.example:8080",
        EXAMPLE_DIST_DIR: ".next-gym-x",
      }),
    "a registered app's build gets its env, the passEnv values set here and its dist directory",
  );
  check(
    !("EXAMPLE_PROXY" in localAppEnv({ name: "example-app", ...entry }, ".next-gym-x", {})),
    "a passEnv variable unset here is not passed",
  );
  mkdirSync(join(dir, "real"));
  symlinkSync(join(dir, "real"), join(dir, "link"));
  check(
    localApp(join(dir, "link"), { r: { ...entry, path: join(dir, "real") } })?.name === "r",
    "a registered app is found through a symlink to its directory",
  );
  rmSync(dir, { recursive: true, force: true });
  // every script that takes --app resolves it through appDir, and only the measurements take
  // a registered app: the records and drift refuse one
  const src = (f) => readFileSync(new URL(`./${f}`, import.meta.url), "utf8");
  check(
    /const app = appDir\(appArg \|\| "monolith"\)/.test(src("bench.mjs")) &&
      /\.\.\.mergeBuildEnv\(local \? localAppEnv\(local, distDir\) : \{\}, env\),/.test(
        src("bench.mjs"),
      ),
    "bench.mjs resolves --app through appDir and gives a registered app its build variables",
  );
  check(
    /const appDir = appDirOf\(app\)/.test(src("ab.mjs")) &&
      /localApp\(app\) \|\| !existsSync\(app\) \? appDirOf\(app\)/.test(src("next-ab.mjs")) &&
      /app: a\.app && !localApp\(a\.app\) \? join\(APPS, a\.app\) : a\.app,/.test(
        src("profile.mjs"),
      ),
    "ab.mjs, next-ab.mjs and profile.mjs resolve --app through appDir",
  );
  check(
    /if \(!local\?\.exclusive\) return benchOnce\(opts\);\n\s+return withLock\(`app-\$\{local\.name\}`/.test(
      src("bench.mjs"),
    ) &&
      /if \(localApp\(appDirOf\(opts\.app \|\| "monolith"\)\)\?\.exclusive\)\n\s+throw/.test(
        src("ab.mjs"),
      ) &&
      src("ab.mjs").indexOf("?.exclusive)") < src("ab.mjs").indexOf("return withCpus(pool"),
    "an exclusive app builds under its own named lock, and ab.mjs refuses one before taking CPUs",
  );
  check(
    /if \(localApp\(name\)\) throw/.test(src("record.mjs")) &&
      /if \(run\.localApp\)\s+throw/.test(src("record.mjs")) &&
      /if \(out && localApp\(appDir\)\)\n\s+throw/.test(src("next-ab.mjs")) &&
      /apps\.some\(\(x\) => localApp\(x\) \|\| localApp\(join\(APPS, x\)\)\)/.test(
        src("canary-record.mjs"),
      ) &&
      /if \(localApp\(appName\) \|\| localApp\(join\(APPS, appName\)\)\)\n\s+throw/.test(
        src("drift.mjs"),
      ),
    "record.mjs (by the app's name and by the run's own marker), canary-record.mjs, drift.mjs and next-ab.mjs --out refuse a registered app",
  );
  check(
    /if \(local && env\[local\.distDirEnv\] !== undefined\)\n\s+throw/.test(src("bench.mjs")) &&
      /localPassEnv: local\.passEnv \|\| \[\]/.test(src("bench.mjs")) &&
      !/localEnv: localAppEnv/.test(src("bench.mjs")),
    "bench.mjs refuses a caller's dist directory variable and records passEnv names, not values",
  );
  check(
    /"--exclude",\n\s+"apps\.local\.json",/.test(src("hosts.mjs")),
    "a host sync does not copy this machine's apps.local.json",
  );
  const ignored = readFileSync(new URL("../../.gitignore", import.meta.url), "utf8");
  check(
    ignored.split("\n").includes("scripts/turbopack-gym/apps.local.json"),
    "apps.local.json is gitignored",
  );
}

// --- host transport ---------------------------------------------------------------------
{
  const { host, remoteArgv } = await import(new URL("./hosts.mjs", import.meta.url).pathname);
  const entries = {
    plain: { address: "192.0.2.10", key: "/keys/example", root: "/scratch/gym" },
    cert: {
      address: "192.0.2.11",
      user: "example-user",
      root: "/scratch/gym",
      sshOptions: ["-o", 'CertificateFile="/keys/example cert.pub"'],
    },
    brokered: { address: "192.0.2.12", root: "/scratch/gym", transport: "/opt/example-transport" },
  };
  const plain = host("plain", entries);
  const [c1, a1] = remoteArgv(plain, "run", "uptime");
  check(
    c1 === "ssh" &&
      a1.at(-2) === "ubuntu@192.0.2.10" &&
      a1.at(-1) === "uptime" &&
      a1.includes("/keys/example"),
    "a host without a transport runs commands over ssh with its key",
  );
  const cert = host("cert", entries);
  const [, a2] = remoteArgv(cert, "run", "uptime");
  check(
    a2.includes('CertificateFile="/keys/example cert.pub"') &&
      a2.at(-2) === "example-user@192.0.2.11",
    "sshOptions are appended to every ssh call, and user names the target",
  );
  const [c3, a3] = remoteArgv(cert, "push", "/src/", "/dest/", "--exclude", "x");
  const e = a3[a3.indexOf("-e") + 1];
  check(
    c3 === "rsync" &&
      e.includes(`'CertificateFile="/keys/example cert.pub"'`) &&
      a3.at(-1) === "example-user@192.0.2.11:/dest/" &&
      a3.includes("--exclude"),
    "rsync gets the same ssh arguments, each quoted, and the extra rsync options",
  );
  // what ssh and rsync make of a double-quoted value with a space: ssh -G parses it, and
  // rsync's -e splitter hands ssh the option with its quotes
  const sshG = spawnSync("ssh", ["-G", ...a2.slice(0, -2), "example.invalid"], {
    encoding: "utf8",
  });
  const printer = join(mkdtempSync(join(tmpdir(), "gym-selftest-rsh-")), "rsh");
  writeFileSync(printer, `#!/bin/sh\nprintf '%s\\n' "$@" > "$0.args"\nexit 1\n`, {
    mode: 0o755,
  });
  const rs = spawnSync(
    "rsync",
    ["-e", e.replace(/^'ssh'/, `'${printer}'`), join(tmpdir(), "."), "host.invalid:/x/"],
    { encoding: "utf8" },
  );
  const rshArgs = existsSync(`${printer}.args`) ? readFileSync(`${printer}.args`, "utf8") : "";
  rmSync(join(printer, ".."), { recursive: true, force: true });
  if (sshG.error || rs.error) notApplicable("ssh -G and rsync -e on a quoted ssh option");
  else
    check(
      sshG.status === 0 &&
        sshG.stdout.includes("certificatefile /keys/example cert.pub") &&
        rshArgs.split("\n").includes('CertificateFile="/keys/example cert.pub"'),
      `a double-quoted sshOptions value with a space reaches ssh and rsync's remote shell whole (ssh -G ${sshG.status}; rsync handed: ${JSON.stringify(rshArgs.split("\n").filter((l) => l.startsWith("CertificateFile")))})`,
    );
  const [c4, a4] = remoteArgv(cert, "pull", "/remote/f.json", "/local/f.json");
  check(
    c4 === "scp" && a4.at(-2) === "example-user@192.0.2.11:/remote/f.json",
    "pull copies one file with scp",
  );
  const brokered = host("brokered", entries);
  check(
    JSON.stringify(remoteArgv(brokered, "run", "uptime")) ===
      JSON.stringify(["/opt/example-transport", ["run", "ubuntu@192.0.2.12", "uptime"]]) &&
      JSON.stringify(remoteArgv(brokered, "push", "/src/", "/dest/", "--delete-excluded")) ===
        JSON.stringify([
          "/opt/example-transport",
          ["push", "ubuntu@192.0.2.12", "/src/", "/dest/", "--delete-excluded"],
        ]) &&
      JSON.stringify(remoteArgv(brokered, "pull", "/r", "/l")) ===
        JSON.stringify(["/opt/example-transport", ["pull", "ubuntu@192.0.2.12", "/r", "/l"]]),
    "a host with a transport sends run, push and pull to it, with the target first",
  );
  // refused before `resolve` runs: a resolve command that would leave a marker never does
  const marker = join(tmpdir(), `gym-selftest-resolve-${process.pid}`);
  rmSync(marker, { force: true });
  let threw = 0;
  const bads = [
    { sshOptions: "-o X=1" },
    { sshOptions: ["-p", "2222"] },
    { sshOptions: ["-o"] },
    { sshOptions: ["-o", "ProxyCommand=sh -c 'nc %h %p'"] },
    { transport: ["x"] },
    { transport: "" },
    { key: "/keys/o'brien.pem" },
    { buildsBindings: "false" },
    { instanceType: 7 },
  ];
  for (const bad of bads)
    try {
      host("bad", { bad: { resolve: `touch ${marker}; echo 192.0.2.13`, root: "/s", ...bad } });
    } catch {
      threw++;
    }
  check(
    threw === bads.length && !existsSync(marker),
    "a host entry with sshOptions not -o pairs (or holding a quote), a transport not a path, a key with a quote, or a mistyped buildsBindings or instanceType is refused before its resolve command runs",
  );
  // build.mjs --host sends each patch, given as --patch <f> or --patch=<f>, as the same file in
  // the host's checkout, and refuses one outside the synced bench/turbopack-gym/
  const { remoteBuildArgs } = await import("./build.mjs");
  const { parseArgs: parse } = await import(LIB);
  const cand = join(lib.REPO, "bench", "turbopack-gym", "candidates");
  const onePatch = readdirSync(cand).find((f) => f.endsWith(".patch"));
  const opts = { from: 1, patch: "list", jobs: 1, host: 1 };
  const remoteArgs = remoteBuildArgs(
    parse(["c1", `--patch=${join(cand, onePatch)}`, "--from", "gym/base", "--host", "x"], opts),
    "/scratch/gym/repo",
  );
  let outside = "";
  try {
    remoteBuildArgs(parse(["c1", "--patch", join(lib.REPO, "package.json")], opts), "/r");
  } catch (err) {
    outside = err.message;
  }
  check(
    JSON.stringify(remoteArgs) ===
      JSON.stringify([
        "c1",
        "--from",
        "gym/base",
        "--patch",
        `/scratch/gym/repo/bench/turbopack-gym/candidates/${onePatch}`,
      ]) && /not under bench\/turbopack-gym/.test(outside),
    `build.mjs --host rewrites --patch=<file> to the host's checkout and refuses a patch outside it (${remoteArgs.join(" ")})`,
  );
  // every remote action in the gym goes through remoteArgv: no script calls ssh, rsync or scp itself
  // (by name through any spawning helper, or in a shell command string)
  const directCall =
    /\b(execFileSync|execFile|execSync|exec|spawn|spawnSync|sh)\(\s*["'`](ssh|rsync|scp)\b/;
  check(
    directCall.test(`sh("scp", [a])`) &&
      directCall.test("execSync(`ssh ${x}`)") &&
      directCall.test(`spawnSync('rsync', [])`) &&
      !directCall.test(`return ["ssh", [...h.ssh]]`),
    "the direct-call check sees ssh, rsync and scp called through sh, execSync and spawnSync",
  );
  const dir = new URL(".", import.meta.url).pathname;
  const direct = readdirSync(dir)
    .filter((f) => f.endsWith(".mjs") && f !== "hosts.mjs" && f !== "selftest.mjs")
    .filter((f) => directCall.test(readFileSync(join(dir, f), "utf8")));
  const hostsSrc = readFileSync(join(dir, "hosts.mjs"), "utf8");
  check(
    direct.length === 0 && !directCall.test(hostsSrc),
    `no script calls ssh, rsync or scp outside remoteArgv (${direct.join(", ") || "none"})`,
  );
  const buildSrc = readFileSync(join(dir, "build.mjs"), "utf8");
  const setupSrc = readFileSync(join(dir, "setup.mjs"), "utf8");
  check(
    /if \(h\.buildsBindings\) return;/.test(hostsSrc) &&
      /if \(entry && !entry\.buildsBindings\)\n\s+throw/.test(buildSrc) &&
      buildSrc.indexOf("remoteBuildArgs(a, `${entry.root}/repo`)") <
        buildSrc.indexOf("const h = host(a.host);") &&
      /!h\.buildsBindings \|\| a\["apps-only"\] \? \["--apps-only"\]/.test(setupSrc),
    "a host that builds its own bindings gets none shipped, builds with build.mjs --host (checked before resolve runs) and runs the whole setup unless --apps-only",
  );
  // build.mjs --host and setup.mjs --host end with the remote run: through a transport that
  // answers every command, each prints the remote output and exits 0, and runs nothing here
  // (a local build or setup in an empty GYM_ROOT fails, and a clone has no proxy to reach)
  {
    const repo = mkdtempSync(join(tmpdir(), "gym-selftest-host-only-"));
    const gymDir = join(repo, "scripts", "turbopack-gym");
    cpSync(dir, gymDir, { recursive: true });
    const transport = join(repo, "transport.sh");
    writeFileSync(
      transport,
      `#!/bin/sh\n[ "$1" = run ] && case "$3" in *"node '"*) echo '{"remote":"ok"}';; esac\nexit 0\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(gymDir, "hosts.local.json"),
      JSON.stringify({
        fake: { address: "192.0.2.20", root: "/scratch/gym", transport, buildsBindings: true },
      }),
    );
    const noProxy = "http://127.0.0.1:9";
    const env = {
      ...process.env,
      GYM_ROOT: join(repo, "root"),
      HTTPS_PROXY: noProxy,
      HTTP_PROXY: noProxy,
      https_proxy: noProxy,
      http_proxy: noProxy,
      GIT_TERMINAL_PROMPT: "0",
    };
    const ran = ["build.mjs c1", "setup.mjs"].map((cmd) => {
      const [script, ...args] = cmd.split(" ");
      const r = spawnSync(process.execPath, [join(gymDir, script), ...args, "--host", "fake"], {
        env,
        encoding: "utf8",
        timeout: 60_000,
      });
      return { cmd, status: r.status, stdout: r.stdout };
    });
    // canonical.mjs builds and checks bindings here and ships them; a self-building host takes
    // none, so it refuses that host before any setup or build
    const canon = spawnSync(process.execPath, [join(gymDir, "canonical.mjs"), "--host", "fake"], {
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
    rmSync(repo, { recursive: true, force: true });
    check(
      canon.status === 1 &&
        canon.stderr.includes("run canonical.mjs on fake itself") &&
        !canon.stderr.includes("setup.mjs"),
      `canonical.mjs --host refuses a host that builds its own bindings before it sets up or builds anything (exit ${canon.status})`,
    );
    check(
      ran.every((r) => r.status === 0 && r.stdout === '{"remote":"ok"}\n'),
      `build.mjs --host and setup.mjs --host print the remote run's output and stop there (${ran.map((r) => `${r.cmd}: ${r.status}`).join(", ")})`,
    );
  }
  check(
    /\.\.\.\(h\.instanceType \? \{ GYM_INSTANCE_TYPE: h\.instanceType \} : \{\}\)/.test(hostsSrc),
    "a host's instanceType reaches its runs as GYM_INSTANCE_TYPE",
  );
  // behind a proxy that answers every request with a page of its own, the record takes
  // GYM_INSTANCE_TYPE (or, on EC2, the instance type), never the proxy's page
  const { createServer } = await import("node:http");
  let proxied = 0;
  const proxy = createServer((req, res) => {
    proxied++;
    res.end("<html><body>a proxy's page</body></html>");
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${proxy.address().port}`;
  const probe = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const l = await import(${JSON.stringify(LIB)}); console.log(JSON.stringify(l.machine().instanceType));`,
    ],
    {
      env: {
        ...process.env,
        http_proxy: url,
        HTTP_PROXY: url,
        all_proxy: url,
        ALL_PROXY: url,
        no_proxy: "",
        NO_PROXY: "",
        GYM_INSTANCE_TYPE: "selftest-machine",
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  let probed = "";
  probe.stdout.on("data", (d) => (probed += d));
  await new Promise((r) => probe.on("close", r));
  proxy.close();
  const seen = JSON.parse(probed.trim() || "null");
  check(
    spawnSync("curl", ["--version"]).status === 0 &&
      (seen === "selftest-machine" || /^[a-z][a-z0-9-]*\.[a-z0-9-]+$/.test(seen)) &&
      proxied === 0,
    `behind a proxy, a record's instanceType is GYM_INSTANCE_TYPE or the EC2 type, and the metadata request skips the proxy (${seen}; ${proxied} proxied)`,
  );
  const { ec2InstanceType } = await import(LIB);
  check(
    ec2InstanceType("i8g.24xlarge") === "i8g.24xlarge" &&
      ec2InstanceType("c7i.metal-48xl") === "c7i.metal-48xl" &&
      ec2InstanceType("<html><body>169.254.169.254 is private</body></html>") === null &&
      ec2InstanceType("") === null,
    "only an EC2 instance type name is read as one",
  );
}

// --- GYM_RUNS ---------------------------------------------------------------------------
{
  // the run directories can live apart from GYM_ROOT (a volume that outlives the machine)
  const r = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const l = await import(${JSON.stringify(LIB)}); console.log(l.RUNS)`,
    ],
    { encoding: "utf8", env: { ...process.env, GYM_RUNS: "/gym-selftest/runs" } },
  );
  check(r.stdout.trim() === "/gym-selftest/runs", "GYM_RUNS moves the run directories");
}

// --- output fingerprint ------------------------------------------------------------
if (a.builds) {
  // under the CPU locks of the 64 CPUs it builds on, like any other gym run
  const { bench } = await import("./bench.mjs");
  const quick = join(APPS, "quick");
  const lanes = ["0-15", "16-31", "32-47", "48-63"];
  await lib.withCpus("0-63", async () => {
    const shas = new Set();
    let first;
    for (let round = 0; round < 2; round++) {
      const runs = await Promise.all(
        lanes.map((cpus, i) =>
          bench({ binding: "base", cpus, app: quick, label: `selftest-${round}${i}`, quiet: true }),
        ),
      );
      for (const r of runs) shas.add(r.output.sha);
      first ??= runs[0];
    }
    check(
      shas.size === 1,
      `8 builds of one binding, one normalized output (${[...shas].join(" ")})`,
    );
    const copy = join(APPS, "quick-selftest");
    rmSync(copy, { recursive: true, force: true });
    cpSync(quick, copy, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (p) => !p.includes("/.next"),
    });
    const f = join(copy, "src", "features", "f40", "m05.ts");
    const src = readFileSync(f, "utf8");
    // same length, so a size-only comparison cannot see it
    writeFileSync(
      f,
      src.replace(
        /let acc = (\d+);/,
        (_, d) => `let acc = ${(d[0] === "9" ? "1" : "9").repeat(d.length)};`,
      ),
    );
    try {
      const z = await bench({
        binding: "base",
        cpus: "0-15",
        app: copy,
        label: "selftest-perturbed",
        quiet: true,
      });
      check(
        src !== readFileSync(f, "utf8") && z.output.sha !== first.output.sha,
        "one changed constant changes the normalized output",
      );
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
    // a registered app (apps.local.json): a copy of quick whose next.config reads its dist
    // directory from another variable, built by name; marked exclusive, so two builds started
    // together run one after the other
    const reg = join(APPS, "quick-registered");
    const appsDir = mkdtempSync(join(tmpdir(), "gym-apps-"));
    rmSync(reg, { recursive: true, force: true });
    cpSync(quick, reg, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (p) => !p.includes("/.next"),
    });
    const cfg = join(reg, "next.config.ts");
    writeFileSync(
      cfg,
      readFileSync(cfg, "utf8").replace(
        "process.env.MONOLITH_DIST_DIR",
        "process.env.EXAMPLE_DIST_DIR",
      ),
    );
    writeFileSync(
      join(appsDir, "apps.local.json"),
      JSON.stringify({
        "quick-registered": { path: reg, distDirEnv: "EXAMPLE_DIST_DIR", exclusive: true },
      }),
    );
    const prevApps = process.env.GYM_APPS_FILE;
    process.env.GYM_APPS_FILE = join(appsDir, "apps.local.json");
    try {
      const runs = await Promise.all(
        ["0-15", "16-31"].map((cpus, i) =>
          bench({
            binding: "base",
            cpus,
            app: "quick-registered",
            label: `selftest-reg${i}`,
            quiet: true,
          }),
        ),
      );
      // the copy's own folder is in required-server-files.json, so its fingerprint is not
      // quick's: the two builds must agree with each other and emit quick's files
      check(
        readFileSync(cfg, "utf8").includes("EXAMPLE_DIST_DIR") &&
          runs.every(
            (r) =>
              r.app === "quick-registered" &&
              r.localApp &&
              r.output.sha === runs[0].output.sha &&
              r.output.files === first.output.files,
          ),
        `a registered app builds by name into the dist directory its variable names, as many files as quick (${runs.map((r) => `${r.output.files} ${r.output.sha}`).join(", ")}; quick ${first.output.files})`,
      );
      const span = (r) => [Date.parse(r.when), Date.parse(r.when) + r.wall * 1000];
      const [[a0, a1], [b0, b1]] = runs.map(span).sort((x, y) => x[0] - y[0]);
      check(b0 >= a1, `two builds of an exclusive app do not overlap (${a0}-${a1}, ${b0}-${b1})`);
    } finally {
      if (prevApps === undefined) delete process.env.GYM_APPS_FILE;
      else process.env.GYM_APPS_FILE = prevApps;
      rmSync(reg, { recursive: true, force: true });
      rmSync(appsDir, { recursive: true, force: true });
    }
  });
}

// --- route-stats.mjs -----------------------------------------------------------------
if (a.builds && !vendored) notApplicable("route-stats.mjs on a kept build (candidate 60)");
if (a.builds && vendored) {
  // on a kept build of the quick app: candidate 60 writes the build's own stats file, and a
  // patch that changes the stats is refused
  const { bench } = await import("./bench.mjs");
  const { routeStats, BASE_TS } = await import("./route-stats.mjs");
  const quick = join(APPS, "quick");
  const run = await lib.withCpus("0-15", () =>
    bench({
      binding: "base",
      cpus: "0-15",
      app: quick,
      label: "selftest-route-stats",
      keep: true,
      quiet: true,
    }),
  );
  const dir = mkdtempSync(join(tmpdir(), "gym-selftest-route-stats-"));
  try {
    const opts = { output: run.distDir, app: quick, reps: 1, cpu: "16" };
    const real = await routeStats({
      ...opts,
      patch: join(lib.CANDIDATES, "60-route-stats-json-manifest.patch"),
    });
    check(
      real.sameOutput && real.matchesBuild && real.manifests.files > 0,
      `route-stats.mjs: candidate 60 writes the build's route-bundle-stats.json (${real.manifests.files} manifests)`,
    );
    const ts = "packages/next/src/build/route-bundle-stats.ts";
    const changed = join(dir, "changed.ts");
    writeFileSync(
      changed,
      readFileSync(BASE_TS, "utf8").replace("total += size\n", "total += size + 1\n"),
    );
    const diff = spawnSync(
      "diff",
      ["-u", "--label", `a/${ts}`, "--label", `b/${ts}`, BASE_TS, changed],
      {
        encoding: "utf8",
      },
    );
    const tampered = join(dir, "tampered.patch");
    writeFileSync(tampered, diff.stdout);
    let refused = "";
    try {
      await routeStats({ ...opts, patch: tampered });
    } catch (e) {
      refused = e.message;
    }
    check(
      diff.status === 1 && /different route-bundle-stats\.json/.test(refused),
      "route-stats.mjs refuses a candidate whose stats differ",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(run.distDir, { recursive: true, force: true });
  }
}

// --- next-ab.mjs ---------------------------------------------------------------------
if (a.builds && !vendored) notApplicable("next-ab.mjs A/B of candidate 62");
if (a.builds && vendored) {
  // candidate 62 on the quick app: with the reference (base told the worker count the
  // candidate computes) the outputs match; against base's default count they do not, and the
  // run is refused
  const { nextAb } = await import("./next-ab.mjs");
  const opts = {
    patch: join(lib.CANDIDATES, "62-available-parallelism.patch"),
    app: "quick",
    cpus: "0-15",
    reps: 1,
    modes: ["cold"],
  };
  const rec = await nextAb({ ...opts, referenceEnv: { CIRCLE_NODE_TOTAL: "16" } });
  check(
    rec.sameOutput &&
      rec.outputs.candidate === rec.outputs.reference &&
      rec.runs.every((r) => r.overlayProcesses >= 1),
    "next-ab.mjs: candidate 62's output equals base's with the same worker count set",
  );
  let refused = "";
  try {
    await nextAb(opts);
  } catch (e) {
    refused = e.message;
  }
  check(
    /candidate's output \w+ differs from base's/.test(refused),
    `next-ab.mjs refuses a candidate whose output differs (${refused.slice(0, 120)})`,
  );
}

if (a.builds) {
  const quick = join(APPS, "quick");
  // SIGTERM mid-build: the build's scope is stopped, the process unwinds (exit non-zero)
  // and its CPU locks are released
  const scopes = () =>
    execFileSync("systemctl", ["list-units", "--type=scope", "--no-legend", "gym-*"], {
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean).length;
  const before = scopes();
  const marker = join(tmpdir(), `gym-selftest-finally-${process.pid}`);
  rmSync(marker, { force: true });
  const victim = spawn(
    "node",
    [
      "--input-type=module",
      "-e",
      `const l = await import(${JSON.stringify(LIB)}); const b = await import(${JSON.stringify(new URL("./bench.mjs", import.meta.url).pathname)}); await l.withCpus("0-15", async () => { try { await b.bench({ binding: "base", cpus: "0-15", app: ${JSON.stringify(quick)}, quiet: true }); } finally { (await import("node:fs")).writeFileSync(${JSON.stringify(marker)}, "finally ran"); } });`,
    ],
    { stdio: ["ignore", "ignore", "ignore"] },
  );
  for (let i = 0; i < 100 && scopes() <= before; i++) await new Promise((r) => setTimeout(r, 200));
  check(scopes() > before, "the interrupted build was running in its scope");
  victim.kill("SIGTERM");
  const code = await new Promise((r) => victim.on("close", r));
  check(code !== 0, `an interrupted run exits non-zero (${code})`);
  let left = scopes();
  for (let i = 0; i < 50 && left > before; i++) {
    await new Promise((r) => setTimeout(r, 200));
    left = scopes();
  }
  check(left <= before, "no build scope outlives the interrupted run");
  check(existsSync(marker), "the interrupted run's finally blocks ran");
  rmSync(marker, { force: true });
  let freed = false;
  await Promise.race([
    lib.withCpus("0-15", async () => (freed = true)),
    new Promise((r) => setTimeout(r, 5000)),
  ]);
  check(freed, "the interrupted run's CPUs are free again");
}

process.exit(failed ? 1 : 0);
