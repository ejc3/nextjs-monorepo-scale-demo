// Diagnostic: perf profiles (cpu-clock, frame pointers, and sched_switch) of the warm build after one fixture
// edit and of a cold build of the same edited tree, both with one binding on the same CPUs. Results go under NEW_ROUTE_OUT.
// PROF_APP names the app (default drift-monolith), PROF_EDIT the edit, PROF_BINDING the binding.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { bench } from "../../../../scripts/turbopack-gym/bench.mjs";
import { APPS, ROOT, RUNS, sh } from "../../../../scripts/turbopack-gym/lib.mjs";
import { EDITS } from "../fixture/edits.mjs";
const appName = process.env.PROF_APP || "drift-monolith";
const app = join(APPS, appName);
if (!process.env.NEW_ROUTE_OUT) throw new Error("set NEW_ROUTE_OUT, the directory the results go to");
const OUT = join(process.env.NEW_ROUTE_OUT, "prof");
mkdirSync(OUT, { recursive: true });
const JOURNAL = join(ROOT, `fixture-journal-${appName}.json`);
if (existsSync(JOURNAL)) throw new Error("a fixture journal exists: the tree is edited");
const binding = process.env.PROF_BINDING || "base-ship-fp";
const editName = process.env.PROF_EDIT || "new-route";
const cpus = "0-23";
const DIST = process.env.PROF_DIST || ".next-prof"; // an app whose next.config does not read MONOLITH_DIST_DIR builds into .next
const OPTIONAL = ["turbopack-module-graph", "turbopack-write-entrypoints", "turbopack-emit"];
const build = (label) => bench({ binding, cpus, app, label, distDir: DIST, keep: true, optional: OPTIONAL, env: { TURBO_ENGINE_IGNORE_DIRTY: "1" } });
async function profiled(tree) {
  const dir = join(OUT, `${binding}-${tree}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  let perfExit;
  const perf = spawn("sudo", ["-n", "perf", "record", "-k", "CLOCK_MONOTONIC", "-o", join(dir, "perf.data"), "-C", cpus, "-F", "999",
    "-e", "cpu-clock", "--call-graph=fp", "-q"], { stdio: "inherit" });
  const done = new Promise((r) => perf.on("close", (c) => { perfExit = c; r(); }));
  let rec;
  try {
    await new Promise((r) => setTimeout(r, 1500));
    if (perfExit !== undefined) throw new Error(`perf record exited early (${perfExit})`);
    rec = await build(`prof-${tree}`);
  } finally {
    if (perfExit === undefined) sh("sudo", ["-n", "pkill", "-INT", "-x", "perf"]);
    await done;
    sh("sudo", ["-n", "chown", "-R", `${process.getuid()}`, dir]);
  }
  if (![0, 130, null].includes(perfExit)) throw new Error(`perf record failed (exit ${perfExit})`);
  if (statSync(join(dir, "perf.data")).size < 4096) throw new Error("perf wrote no samples");
  const clockOffset = Date.now() / 1000 - Number(process.hrtime.bigint()) / 1e9;
  const run = JSON.parse(readFileSync(join(RUNS, rec.id, "run.json"), "utf8"));
  const windows = Object.fromEntries(run.phases.filter((e) => e.duration > 1e5).map((e) => [e.name,
    [+(e.startTime / 1000 - clockOffset).toFixed(3), +(e.startTime / 1000 - clockOffset + e.duration / 1e6).toFixed(3)]]));
  writeFileSync(join(dir, "windows.json"), JSON.stringify(windows));
  writeFileSync(join(dir, "run.json"), JSON.stringify(run));
  console.log(`${binding} ${tree}: ${rec.id} wall ${rec.wall}s turbopack ${JSON.stringify(rec.turbopack)} windows ${JSON.stringify(windows)}`);
}
rmSync(join(app, DIST), { recursive: true, force: true });
const seed = await build("prof-seed");
console.log(`seed ${seed.id} turbopack ${JSON.stringify(seed.turbopack)}`);
const e = EDITS[editName](app);
const files = e.files.map(([rel]) => [rel, existsSync(join(app, rel)) ? readFileSync(join(app, rel), "utf8") : null]);
writeFileSync(JOURNAL, JSON.stringify({ files, created: e.created || [] }));
try {
  for (const [rel, text] of e.files) { mkdirSync(dirname(join(app, rel)), { recursive: true }); writeFileSync(join(app, rel), text); }
  console.log("edit:", JSON.stringify(e.what));
  await profiled(`warm-${editName}`);
  rmSync(join(app, DIST), { recursive: true, force: true });
  await profiled(`cold-${editName}`);
} finally {
  for (const [rel, original] of files) original === null ? rmSync(join(app, rel), { force: true }) : writeFileSync(join(app, rel), original);
  for (const d of e.created || []) rmSync(join(app, d), { recursive: true, force: true });
  rmSync(JOURNAL);
  rmSync(join(app, DIST), { recursive: true, force: true });
}
console.log("PROF_DONE");
