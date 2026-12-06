// Which emitted files differ between a cold build of the unedited app and a cold build after each new-route edit,
// with canary's release-profile binding (base-ship). No timings. Prints one line per edit and writes
// $GYM_ROOT/logs/outdiff.json; `node outdiff.mjs --record <stdout log> <out.json>` writes the record from the printed lines.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { bench } from "../../../../scripts/turbopack-gym/bench.mjs";
import { APPS, ROOT } from "../../../../scripts/turbopack-gym/lib.mjs";
import { EDITS } from "../fixture/edits.mjs";
if (process.argv[2] === "--record") {
  // the record, from the lines a run printed
  const [, , , log, out] = process.argv;
  const edits = {};
  for (const l of readFileSync(log, "utf8").split("\n")) {
    const m = l.match(/^(new-route\S*) (\{.*\})$/);
    if (m) edits[m[1]] = JSON.parse(m[2]);
  }
  if (Object.keys(edits).length !== 3) throw new Error(`${Object.keys(edits).length} edits in ${log}, expected 3`);
  const rec = {
    generator: "bench/turbopack-gym/tools/new-route/outdiff.mjs",
    what: "per kind of emitted file, how many are the same, changed, added or removed between a cold build of the unedited drift-monolith app and a cold build after one new route (contents compared by sha256; .next/cache, traces and source maps left out). Canary with next.js's release profile (base-ship). No timings",
    next: "16.6.0-canary.1 (vercel/next.js v16.6.0-canary.1)",
    edits,
  };
  writeFileSync(out, JSON.stringify(rec, null, 1) + "\n");
  console.log(`wrote ${out}`);
  process.exit(0);
}
const app = join(APPS, "drift-monolith");
const JOURNAL = join(ROOT, "fixture-journal-drift-monolith.json");
if (existsSync(JOURNAL)) throw new Error("a fixture journal exists: the tree is edited");
const DIST = ".next-outdiff";
const OPTIONAL = ["turbopack-module-graph", "turbopack-write-entrypoints", "turbopack-emit"];
function listing() {
  const out = {};
  const walk = (d, rel) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name), r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!rel && ["cache", "trace", "diagnostics"].includes(e.name)) continue; walk(p, r); }
      else if (e.isFile() && !/^trace|\.map$/.test(e.name)) out[r] = createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 16);
    }
  };
  walk(join(app, DIST), "");
  return out;
}
async function build(label) {
  rmSync(join(app, DIST), { recursive: true, force: true });
  const rec = await bench({ binding: "base-ship", cpus: "0-23", app, label, distDir: DIST, keep: true, optional: OPTIONAL, env: { TURBO_ENGINE_IGNORE_DIRTY: "1" } });
  return { out: rec.fingerprint?.hash ?? rec.out, files: listing() };
}
const kind = (f) => f.startsWith("static/chunks/") ? "client chunk" : f.startsWith("server/chunks/ssr/") ? "ssr chunk" : f.startsWith("server/chunks/") ? "server chunk"
  : /client-reference-manifest/.test(f) ? "client reference manifest" : /manifest/.test(f) ? "other manifest" : f.startsWith("server/app/") ? "server/app other" : "other";
const seed = await build("outdiff-seed");
const result = {};
for (const name of ["new-route", "new-route-last", "new-route-first"]) {
  const e = EDITS[name](app);
  const files = e.files.map(([rel]) => [rel, existsSync(join(app, rel)) ? readFileSync(join(app, rel), "utf8") : null]);
  writeFileSync(JOURNAL, JSON.stringify({ files, created: e.created || [] }));
  try {
    for (const [rel, text] of e.files) { mkdirSync(dirname(join(app, rel)), { recursive: true }); writeFileSync(join(app, rel), text); }
    const b = await build(`outdiff-${name}`);
    const r = { what: e.what, total: Object.keys(b.files).length, kinds: {} };
    const bump = (k, f) => { const o = (r.kinds[kind(f)] ??= { same: 0, changed: 0, added: 0, removed: 0 }); o[k]++; };
    for (const [f, h] of Object.entries(b.files)) bump(!(f in seed.files) ? "added" : seed.files[f] === h ? "same" : "changed", f);
    for (const f of Object.keys(seed.files)) if (!(f in b.files)) bump("removed", f);
    result[name] = r;
    console.log(name, JSON.stringify(r));
  } finally {
    for (const [rel, original] of files) original === null ? rmSync(join(app, rel), { force: true }) : writeFileSync(join(app, rel), original);
    for (const d of e.created || []) rmSync(join(app, d), { recursive: true, force: true });
    rmSync(JOURNAL);
  }
}
rmSync(join(app, DIST), { recursive: true, force: true });
mkdirSync(join(ROOT, "logs"), { recursive: true });
writeFileSync(join(ROOT, "logs", "outdiff.json"), JSON.stringify(result, null, 1));
console.log("OUTDIFF_DONE");
