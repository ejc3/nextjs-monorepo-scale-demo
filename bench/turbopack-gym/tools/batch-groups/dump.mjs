// Diagnostic, not a measurement: the batch groups (TURBOPACK_DUMP_BATCH_GROUPS, tools/batch-groups-dump.patch) of
// a seed build and of the warm build after one util import, for canary and for #101627, with task counts of
// the warm build. The dumps go to BATCH_GROUPS_OUT.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bench } from "../../../../scripts/turbopack-gym/bench.mjs";
import { APPS, ROOT, RUNS } from "../../../../scripts/turbopack-gym/lib.mjs";
import { EDITS } from "../fixture/edits.mjs";
const app = join(APPS, "drift-monolith");
if (!process.env.BATCH_GROUPS_OUT) throw new Error("set BATCH_GROUPS_OUT, the directory the dumps go to");
const OUT = process.env.BATCH_GROUPS_OUT;
mkdirSync(OUT, { recursive: true });
const JOURNAL = join(ROOT, "fixture-journal-drift-monolith.json");
if (existsSync(JOURNAL)) throw new Error("a fixture journal exists: the tree is edited");
const bindings = (process.env.BG_BINDINGS || "basedump-ship,cgdump-ship").split(",");
const editName = process.env.BG_EDIT || "util-import";
const DIST = ".next-bgd";
const build = async (binding, tree, extra = {}) => {
  const dump = join(OUT, `${binding}-${tree}.txt`);
  rmSync(dump, { force: true });
  const rec = await bench({ binding, cpus: "0-23", app, label: `bgdump-${tree}`, distDir: DIST, keep: true,
    optional: ["turbopack-module-graph", "turbopack-write-entrypoints", "turbopack-emit"],
    env: { TURBO_ENGINE_IGNORE_DIRTY: "1", TURBOPACK_DUMP_BATCH_GROUPS: dump, ...extra } });
  const stats = join(RUNS, rec.id, "task-stats.json");
  if (existsSync(stats)) copyFileSync(stats, join(OUT, `${binding}-${tree}.task-stats.json`));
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
console.log("BG_DONE");
