// Which emitted files differ between a cold build of the unedited app and a cold build after each new-route edit,
// with canary's release-profile binding (base-ship). No timings. The unedited tree is built twice: a file that
// differs between those two builds, or is in only one of them, is not compared with an edited build, and a chunk
// among them fails the run. Prints a source line, a control line and one line per edit, and writes
// $GYM_ROOT/logs/outdiff.json; `node outdiff.mjs --record <stdout log> <out.json>` writes the record from the
// printed lines, and refuses a binding that is not canary with the release profile.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { appTreeHash, bench } from "../../../../scripts/turbopack-gym/bench.mjs";
import { APPS, REPO, ROOT, withCpus, withLock } from "../../../../scripts/turbopack-gym/lib.mjs";
import { EDITS } from "../fixture/edits.mjs";
const NAMES = ["new-route", "new-route-last", "new-route-first"];
const EMPTY_DIFF = "e3b0c44298fc1c14";
if (process.argv[2] === "--record") {
  // the record, from the lines a run printed
  const [, , , log, out] = process.argv;
  const lines = {};
  for (const l of readFileSync(log, "utf8").split("\n")) {
    const m = l.match(/^(source|control|new-route\S*) (\{.*\})$/);
    if (m) lines[m[1]] = JSON.parse(m[2]);
  }
  const { source, control, ...edits } = lines;
  if (!source || !control || NAMES.some((n) => !edits[n]) || Object.keys(edits).length !== NAMES.length)
    throw new Error(`${log}: expected a source line, a control line and the edits ${NAMES.join(", ")}`);
  const listed = JSON.parse(readFileSync(join(REPO, "bench", "turbopack-gym", "canary-bindings.json"), "utf8"));
  if (source.head !== listed.head || source.diffSha256 !== EMPTY_DIFF || source.profile !== "ship")
    throw new Error(`${log}: the builds' binding is ${JSON.stringify(source)}, not canary with the release profile`);
  if (source.sharedBox !== false) throw new Error(`${log}: not a dedicated machine`);
  const rec = {
    generator: "bench/turbopack-gym/tools/new-route/outdiff.mjs",
    what: "per kind of emitted file, how many are the same, changed, added or removed between a cold build of the unedited drift-monolith app and a cold build after one new route (contents compared by sha256; .next/cache, traces, source maps and server/preview-props.json left out). control: two cold builds of the unedited tree; the files that differ between them are left out of every comparison (notCompared). Canary with next.js's release profile (base-ship). No timings",
    next: listed.release,
    binding: source,
    control,
    edits,
  };
  writeFileSync(out, JSON.stringify(rec, null, 1) + "\n");
  console.log(`wrote ${out}`);
  process.exit(0);
}
const BINDING = "base-ship";
const app = join(APPS, "drift-monolith");
const JOURNAL = join(ROOT, "fixture-journal-drift-monolith.json");
const DIST = ".next-outdiff";
const OPTIONAL = ["turbopack-module-graph", "turbopack-write-entrypoints", "turbopack-emit"];
function listing() {
  const out = {};
  const walk = (d, rel) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name), r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!rel && ["cache", "trace", "diagnostics"].includes(e.name)) continue; walk(p, r); }
      else if (e.isFile() && !/^trace|\.map$/.test(e.name) && r !== "server/preview-props.json") out[r] = createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 16);
    }
  };
  walk(join(app, DIST), "");
  return out;
}
let source;
async function build(label) {
  rmSync(join(app, DIST), { recursive: true, force: true });
  const rec = await bench({ binding: BINDING, cpus: "0-23", app, label, distDir: DIST, keep: true, optional: OPTIONAL, env: { TURBO_ENGINE_IGNORE_DIRTY: "1" } });
  const s = { ...rec.bindingSource, sharedBox: rec.machine.sharedBox, instanceType: rec.machine.instanceType };
  if (source && JSON.stringify(source) !== JSON.stringify(s)) throw new Error(`${label}: the binding changed between builds`);
  source = s;
  return listing();
}
const kind = (f) => f.startsWith("static/chunks/") ? "client chunk" : f.startsWith("server/chunks/ssr/") ? "ssr chunk" : f.startsWith("server/chunks/") ? "server chunk"
  : /client-reference-manifest/.test(f) ? "client reference manifest" : /manifest/.test(f) ? "other manifest" : f.startsWith("server/app/") ? "server/app other" : "other";
async function run() {
  if (existsSync(JOURNAL)) throw new Error("a fixture journal exists: the tree is edited");
  const pristine = appTreeHash(app);
  const seed = await build("outdiff-seed");
  const again = await build("outdiff-control");
  console.log("source", JSON.stringify(source));
  // what two builds of one tree do not agree on is not an edit's doing
  const unstable = new Set([...Object.keys(seed), ...Object.keys(again)].filter((f) => seed[f] !== again[f]));
  const control = { what: "two cold builds of the unedited tree", total: Object.keys(seed).length, differ: {}, paths: [...unstable].sort() };
  for (const f of unstable) {
    const o = (control.differ[kind(f)] ??= { changed: 0, inOneBuildOnly: 0 });
    o[f in seed && f in again ? "changed" : "inOneBuildOnly"]++;
  }
  console.log("control", JSON.stringify(control));
  const chunk = [...unstable].find((f) => / chunk$/.test(kind(f)));
  if (chunk) throw new Error(`two builds of the unedited tree differ in a chunk (${chunk}): the comparison has no base`);
  const result = { control };
  for (const name of NAMES) {
    const e = EDITS[name](app);
    const files = e.files.map(([rel]) => [rel, existsSync(join(app, rel)) ? readFileSync(join(app, rel), "utf8") : null]);
    writeFileSync(JOURNAL, JSON.stringify({ files, created: e.created || [] }));
    try {
      for (const [rel, text] of e.files) { mkdirSync(dirname(join(app, rel)), { recursive: true }); writeFileSync(join(app, rel), text); }
      if (appTreeHash(app) === pristine) throw new Error(`${name} left the tree unchanged`);
      const b = await build(`outdiff-${name}`);
      const r = { what: e.what, total: Object.keys(b).length, notCompared: 0, kinds: {} };
      const bump = (k, f) => { if (unstable.has(f)) return void r.notCompared++; const o = (r.kinds[kind(f)] ??= { same: 0, changed: 0, added: 0, removed: 0 }); o[k]++; };
      for (const [f, h] of Object.entries(b)) bump(!(f in seed) ? "added" : seed[f] === h ? "same" : "changed", f);
      for (const f of Object.keys(seed)) if (!(f in b)) bump("removed", f);
      result[name] = r;
      console.log(name, JSON.stringify(r));
    } finally {
      for (const [rel, original] of files) original === null ? rmSync(join(app, rel), { force: true }) : writeFileSync(join(app, rel), original);
      for (const d of e.created || []) rmSync(join(app, d), { recursive: true, force: true });
      rmSync(JOURNAL);
    }
    if (appTreeHash(app) !== pristine) throw new Error(`${name}: the tree did not restore`);
  }
  rmSync(join(app, DIST), { recursive: true, force: true });
  mkdirSync(join(ROOT, "logs"), { recursive: true });
  writeFileSync(join(ROOT, "logs", "outdiff.json"), JSON.stringify(result, null, 1));
  console.log("OUTDIFF_DONE");
}
// the lock fixture-bench.mjs holds for this tree, and the CPUs the builds run on
await withLock("drift-drift-monolith", () => withCpus("0-23", run));
