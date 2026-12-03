#!/usr/bin/env node
// Profile one WARM build with perf: the app's unedited tree is built cold into the fixed
// distDir (the seed), that directory is kept as a reflink snapshot, then N modules are
// edited (drift.mjs's edits), the snapshot is restored and the edited tree is built under
// `perf record` on the build's CPUs. profile.mjs profiles a cold build; this is the build
// drift.mjs times as "warm".
//
//   node scripts/turbopack-gym/warm-profile.mjs --app drift-monolith --binding base-fp \
//     --cpus 0-23 --n 1 --edit import [--offcpu] [--freq 999]
//
// Prints the run id, the perf.data directory and each trace-build phase as a perf --time
// window (CLOCK_MONOTONIC seconds). The binding needs frame pointers (setup.mjs builds
// base-fp). Holds the CPU locks of --cpus and the app's drift lock; restores the tree.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { release } from "node:os";
import { dirname, join } from "node:path";
import { appTreeHash, bench } from "./bench.mjs";
import { applyEdits, checkPristine, editTargets, restoreJournal } from "./drift.mjs";
import { APPS, ROOT, RUNS, ensureDir, parseArgs, sh, withCpus, withLock } from "./lib.mjs";

const DIST = ".next-drift"; // drift.mjs's distDir: the name is in the emitted code
const ENV = { TURBO_ENGINE_IGNORE_DIRTY: "1" };
const WARM_OPTIONAL = ["turbopack-module-graph", "turbopack-write-entrypoints", "turbopack-emit"];

function findPerf() {
  if (process.env.PERF) return process.env.PERF;
  const base = "/usr/lib/linux-tools";
  const kv = release().split("-")[0];
  const builds = existsSync(base)
    ? readdirSync(base).filter((d) => existsSync(join(base, d, "perf")))
    : [];
  const pick =
    builds.find((d) => d.startsWith(kv)) ||
    builds.find((d) => d.startsWith(kv.split(".").slice(0, 2).join("."))) ||
    builds.at(-1);
  return pick ? join(base, pick, "perf") : "perf";
}

function copyTree(from, to) {
  rmSync(to, { recursive: true, force: true });
  ensureDir(dirname(to));
  const r = spawnSync("cp", ["-a", "--reflink=always", from, to], { encoding: "utf8" });
  if (r.status !== 0)
    throw new Error(`cp --reflink=always ${from} ${to} (needs btrfs or xfs): ${r.stderr}`);
}

const a = parseArgs(process.argv.slice(2), {
  app: 1,
  binding: 1,
  cpus: 1,
  n: 1,
  edit: 1,
  freq: 1,
  offcpu: "bool",
});
const appName = a.app || "drift-monolith";
// the profile edits the app's tree for its one build, so, like drift.mjs, it refuses the apps
// that other gym runs build without taking the app's drift lock
if (["monolith", "quick"].includes(appName))
  throw new Error(`${appName} is a shared app: profile a copy (monolith-gen.mjs --out)`);
const app = join(APPS, appName);
const binding = a.binding || "base-fp";
const cpus = a.cpus || "0-23";
const n = Number(a.n ?? 1);
const edit = a.edit || "import";
if (!existsSync(join(app, "node_modules", "next"))) throw new Error(`${app} is not installed`);
const PERF = findPerf();

await withLock(`drift-${appName}`, () =>
  withCpus(cpus, async () => {
    restoreJournal(appName);
    rmSync(join(app, DIST), { recursive: true, force: true });
    checkPristine(app);
    const pristine = appTreeHash(app);
    const snap = join(ROOT, "drift", appName, "profile-snap", binding.replace(/[^\w.+-]/g, "_"));
    const seed = await bench({
      binding,
      cpus,
      app,
      distDir: DIST,
      keep: true,
      label: "warm-profile-seed",
      env: ENV,
    });
    copyTree(join(app, DIST), snap);
    rmSync(join(app, DIST), { recursive: true, force: true });

    const outDir = ensureDir(join(RUNS, `warm-profile-${Date.now().toString(36)}`));
    let rec;
    let perfExit;
    try {
      applyEdits(app, appName, editTargets(app, n), edit);
      copyTree(snap, join(app, DIST));
      for (const t of ["trace", "trace-build", "trace-turbopack"])
        rmSync(join(app, DIST, t), { force: true });
      const events = a.offcpu
        ? ["-e", "sched:sched_switch", "-e", "cpu-clock"]
        : ["-e", "cpu-clock"];
      const perf = spawn(
        "sudo",
        [
          "-n",
          PERF,
          "record",
          "-k",
          "CLOCK_MONOTONIC",
          "-o",
          join(outDir, "perf.data"),
          "-C",
          cpus,
          "-F",
          a.freq || "999",
          ...events,
          "--call-graph=fp",
          "-q",
        ],
        { stdio: "inherit" },
      );
      const perfDone = new Promise((r) =>
        perf.on("close", (code) => {
          perfExit = code;
          r();
        }),
      );
      try {
        await new Promise((r) => setTimeout(r, 1500));
        if (perfExit !== undefined) throw new Error(`perf record exited early (${perfExit})`);
        rec = await bench({
          binding,
          cpus,
          app,
          distDir: DIST,
          keep: false,
          label: `warm-profile-${edit}-${n}`,
          env: ENV,
          optional: WARM_OPTIONAL,
        });
      } finally {
        if (perfExit === undefined) sh("sudo", ["-n", "kill", "-INT", String(perf.pid)]);
        await perfDone;
        sh("sudo", ["-n", "chown", "-R", `${process.getuid()}`, outDir]);
      }
    } finally {
      restoreJournal(appName);
      rmSync(join(app, DIST), { recursive: true, force: true });
      rmSync(snap, { recursive: true, force: true });
    }
    if (appTreeHash(app) !== pristine) throw new Error("the tree did not restore");
    const data = join(outDir, "perf.data");
    // stopped with SIGINT, perf exits 0, or 130 through sudo; anything else is a failed
    // recording (a full disk, say), whatever it left in perf.data
    if (![0, 130, null].includes(perfExit))
      throw new Error(`perf record failed (exit ${perfExit})`);
    if (!existsSync(data) || statSync(data).size < 4096)
      throw new Error(`perf wrote no samples (exit ${perfExit})`);
    const clockOffset = Date.now() / 1000 - Number(process.hrtime.bigint()) / 1e9;
    const run = JSON.parse(readFileSync(join(RUNS, rec.id, "run.json"), "utf8"));
    const windows = Object.fromEntries(
      run.phases
        .filter((e) => e.duration > 1e5)
        .map((e) => [
          e.name,
          [
            +(e.startTime / 1000 - clockOffset).toFixed(3),
            +(e.startTime / 1000 - clockOffset + e.duration / 1e6).toFixed(3),
          ],
        ]),
    );
    console.log(
      JSON.stringify(
        {
          outDir,
          perf: PERF,
          seed: seed.id,
          run: rec.id,
          binding,
          cpus,
          edit,
          n,
          wall: rec.wall,
          turbopack: rec.turbopack,
          graph: rec.graph,
          entrypoints: rec.entrypoints,
          emit: rec.emit,
          windows,
        },
        null,
        1,
      ),
    );
  }),
);
