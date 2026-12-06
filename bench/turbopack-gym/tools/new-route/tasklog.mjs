// Diagnostic, not a measurement: a seed build and the warm build after one edit with tools/task-log.patch
// (TURBO_TASKS_LOG_FNS), keeping each build log. Results go under NEW_ROUTE_OUT.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bench } from "../../../../scripts/turbopack-gym/bench.mjs";
import { APPS, ROOT, RUNS } from "../../../../scripts/turbopack-gym/lib.mjs";
import { EDITS } from "../fixture/edits.mjs";
const app = join(APPS, "drift-monolith");
if (!process.env.NEW_ROUTE_OUT) throw new Error("set NEW_ROUTE_OUT, the directory the results go to");
if (!process.env.TL_FNS) throw new Error("set TL_FNS, the task functions to log (TURBO_TASKS_LOG_FNS)");
const OUT = join(process.env.NEW_ROUTE_OUT, "tl");
mkdirSync(OUT, { recursive: true });
const JOURNAL = join(ROOT, "fixture-journal-drift-monolith.json");
if (existsSync(JOURNAL)) throw new Error("a fixture journal exists: the tree is edited");
const bindings = (process.env.BG_BINDINGS || "basetl-ship").split(",");
const editName = process.env.BG_EDIT || "new-route";
const DIST = ".next-tl";
const build = async (binding, tree, extra = {}) => {
  const rec = await bench({ binding, cpus: "0-23", app, label: `tasklog-${tree}`, distDir: DIST, keep: true,
    optional: ["turbopack-module-graph", "turbopack-write-entrypoints", "turbopack-emit"],
    env: { TURBO_ENGINE_IGNORE_DIRTY: "1", TURBO_TASKS_LOG_FNS: process.env.TL_FNS, ...extra } });
  const stats = join(RUNS, rec.id, "task-stats.json");
  if (existsSync(stats)) copyFileSync(stats, join(OUT, `${binding}-${tree}.task-stats.json`));
  for (const f of ["build.log", "run.json"]) if (existsSync(join(RUNS, rec.id, f))) copyFileSync(join(RUNS, rec.id, f), join(OUT, `${binding}-${tree}.${f}`));
  console.log(`${binding} ${tree}: ${rec.id} wall ${rec.wall}s turbopack ${JSON.stringify(rec.turbopack)}`);
};
for (const binding of bindings) {
  rmSync(join(app, DIST), { recursive: true, force: true });
  await build(binding, "seed");
  const e = EDITS[editName](app);
  const files = e.files.map(([rel]) => [rel, existsSync(join(app, rel)) ? readFileSync(join(app, rel), "utf8") : null]);
  writeFileSync(JOURNAL, JSON.stringify({ files, created: e.created || [] }));
  try {
    for (const [rel, text] of e.files) { mkdirSync(dirname(join(app, rel)), { recursive: true }); writeFileSync(join(app, rel), text); }
    console.log("edit:", JSON.stringify(e.what));
    await build(binding, `warm-${editName}`);
  } finally {
    for (const [rel, original] of files) original === null ? rmSync(join(app, rel), { force: true }) : writeFileSync(join(app, rel), original);
    for (const d of e.created || []) rmSync(join(app, d), { recursive: true, force: true });
    rmSync(JOURNAL);
  }
  rmSync(join(app, DIST), { recursive: true, force: true });
}
console.log("TL_DONE");
