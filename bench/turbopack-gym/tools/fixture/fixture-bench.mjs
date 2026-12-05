#!/usr/bin/env node
// Cold and warm builds of an app the gym's drift.mjs cannot drive (vercel/next.js bench/large-app-router, whose
// config knows no MONOLITH_* variable), and of edits drift.mjs does not make. Run on a dedicated box, from the repo:
//
//   node bench/turbopack-gym/tools/fixture/fixture-bench.mjs --app large-app-router --bindings base,proposed \
//     --cpus 0-23 --reps 3 --edits fixture-client-import --tag fixture
//
// What it does, one build at a time under the CPU locks of --cpus:
// - every build is the gym's bench(): `next build --experimental-build-mode=compile` in a systemd scope pinned to
//   --cpus, NEXT_TEST_NATIVE_DIR at the binding, TURBO_ENGINE_IGNORE_DIRTY=1, phase times from trace-build;
// - the app builds into its default `.next`, which the runner owns: per binding the unedited tree is built cold
//   and that `.next` (output and persistent cache) is kept as the binding's snapshot (a reflink copy);
// - cold: `.next` removed first. warm: the binding's snapshot restored first (trace files removed), so every warm
//   build starts from the cache of the unedited tree, as drift.mjs's do. warm:<edit>: the same after the edit;
// - bindings alternate first place per rep; an edit is applied, built with every binding, and restored from a
//   journal (also at the next start after an interruption); the tree hash must then be the pristine one;
// - output identity: a fingerprint as bench.mjs's, with the build id (`.next/BUILD_ID`; random where the app's
//   config does not pin it) replaced first. Every build of one state must give one fingerprint, whatever the
//   binding; a warm build's must equal a cold build's of the same tree (checked where a cold one is taken);
// - with --keep, one cold build per edit with the first binding is kept under $GYM_ROOT/fixture-out/<app>/<edit>,
//   beside `pristine` and `pristine-again` (two cold builds of the unedited tree), for a file-by-file comparison.
// - with --chain K (the monolith), the reps are chains instead: per binding the snapshot is restored once, then K
//   times one more page gains a client import and the app is built on the previous build's `.next` (states
//   chain:1 to chain:K, with the persistent cache's size after each); a cold build of the last tree checks the
//   output of the last step.
// Options that separate what a warm build starts from (each is in the sweep's plan line):
// - --reuse-seeds: no cold seed builds; the snapshots a previous sweep on this tree left are the warm state
//   (refused unless each is of this tree and of the binding as it is now), so sweeps with different options
//   start from the same cold builds;
// - --preread: after a snapshot is restored, its cache files are read once. A reflink copy has new inodes, so
//   without this a warm build starts with none of its cache in the page cache;
// - --fresh-inodes (with --chain): before every step after the first, `.next` is replaced by a reflink copy
//   of itself, so that step also starts with none of its cache in the page cache;
// - --chain-reverse (with --chain): the same pages are edited in the reverse order.
// Every build is a line of $GYM_RESULTS/fixture.jsonl.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { appTreeHash, bench, normalizer } from "../../../../scripts/turbopack-gym/bench.mjs";
import { resolveBinding } from "../../../../scripts/turbopack-gym/bindings.mjs";
import {
  APPS,
  RESULTS,
  ROOT,
  RUNS,
  parseArgs,
  sh,
  withCpus,
  withLock,
} from "../../../../scripts/turbopack-gym/lib.mjs";
import { EDITS, chainEdits } from "./edits.mjs";

const a = parseArgs(process.argv.slice(2), {
  app: 1,
  bindings: 1,
  cpus: 1,
  reps: 1,
  edits: 1,
  tag: 1,
  chain: 1,
  keep: "bool",
  preread: "bool",
  "fresh-inodes": "bool",
  "chain-reverse": "bool",
  "reuse-seeds": "bool",
});
if (!a.app || !a.tag)
  throw new Error(
    "usage: fixture-bench.mjs --app <name> --tag <tag> [--bindings a,b] [--edits x,y]",
  );
const app = join(APPS, a.app);
const bindings = (a.bindings || "base,proposed").split(",");
const cpus = a.cpus || "0-23";
const reps = Number(a.reps || 3);
const edits = a.edits ? a.edits.split(",") : [];
const chain = Number(a.chain || 0);
for (const e of edits) if (!EDITS[e]) throw new Error(`no edit named ${e}`);
const opts = {
  preread: !!a.preread,
  freshInodes: !!a["fresh-inodes"],
  chainReverse: !!a["chain-reverse"],
  reuseSeeds: !!a["reuse-seeds"],
};
if ((opts.freshInodes || opts.chainReverse) && !chain)
  throw new Error("--fresh-inodes and --chain-reverse need --chain");
const DIST = ".next";
const dist = join(app, DIST);
const SNAP = join(ROOT, "fixture-snap", a.app);
const OUT = join(ROOT, "fixture-out", a.app);
const JOURNAL = join(ROOT, `fixture-journal-${a.app}.json`);
const LOG = join(RESULTS, "fixture.jsonl");
const WARM_OPTIONAL = ["turbopack-module-graph", "turbopack-write-entrypoints", "turbopack-emit"];
const sha16 = (x) => createHash("sha256").update(x).digest("hex").slice(0, 16);
const copyTree = (from, to) => {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(dirname(to), { recursive: true });
  sh("cp", ["-a", "--reflink=always", from, to]);
};
const seedFile = (binding) => join(SNAP, `${binding}.seed.json`);
// a binding's snapshot as `.next`; with --preread its cache files are then in the page cache
const restore = (binding) => {
  copyTree(join(SNAP, binding), dist);
  if (opts.preread) {
    const read = sh("bash", [
      "-c",
      'set -o pipefail; find "$1" -type f -print0 | xargs -0 cat | wc -c',
      "-",
      join(dist, "cache"),
    ]);
    if (!(Number(read) > 0)) throw new Error(`--preread read nothing from ${binding}'s snapshot`);
  }
};

// bench.mjs's fingerprint, after the build id is replaced in every path and content
const SKIP_TOP = new Set(["cache", "trace", "trace-build", "trace-turbopack"]);
function fingerprint(dir) {
  const id = readFileSync(join(dir, "BUILD_ID"), "utf8").trim();
  const norm = normalizer(DIST);
  const un = (s) => (id.length >= 8 ? s.replaceAll(id, "<build>") : s);
  const files = [];
  const walk = (d, rel) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if ((!rel && SKIP_TOP.has(e.name)) || r === "server/preview-props.json") continue;
      if (e.isDirectory()) walk(join(d, e.name), r);
      else
        files.push(
          `${norm(un(r))}\t${sha16(norm(un(readFileSync(join(d, e.name)).toString("latin1"))))}`,
        );
    }
  };
  walk(dir, "");
  return { files: files.length, sha: sha16(files.sort().join("\n")), buildIdPinned: id.length < 8 };
}

const read = (rel) => readFileSync(join(app, rel), "utf8");
const dirBytes = (d) =>
  readdirSync(d, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .reduce((n, e) => n + statSync(join(e.parentPath, e.name)).size, 0);
function restoreJournal() {
  if (!existsSync(JOURNAL)) return;
  const j = JSON.parse(readFileSync(JOURNAL, "utf8"));
  for (const [rel, original] of j.files)
    if (original === null) rmSync(join(app, rel), { force: true });
    else writeFileSync(join(app, rel), original);
  for (const d of j.created || []) rmSync(join(app, d), { recursive: true, force: true });
  rmSync(JOURNAL);
}
function applyEdit(name) {
  const e = EDITS[name](app);
  const files = e.files.map(([rel]) => [
    rel,
    existsSync(join(app, rel)) ? readFileSync(join(app, rel), "utf8") : null,
  ]);
  writeFileSync(JOURNAL, JSON.stringify({ files, created: e.created || [] }));
  for (const [rel, text] of e.files) {
    mkdirSync(dirname(join(app, rel)), { recursive: true });
    writeFileSync(join(app, rel), text);
  }
  return e.what;
}

mkdirSync(RESULTS, { recursive: true });
// one run per app at a time: the journal, the snapshots and .next are the app's, not the run's
await withLock(`drift-${a.app}`, () => withCpus(cpus, run));
async function run() {
  restoreJournal();
  rmSync(dist, { recursive: true, force: true });
  const pristine = appTreeHash(app);
  const seen = new Map(); // state -> fingerprint
  const log = (rec) =>
    appendFileSync(LOG, JSON.stringify({ tag: a.tag, app: a.app, cpus, ...rec }) + "\n");
  // binding -> the cold build its snapshot is of, and the sweep that made it
  const seeds = {};
  for (const binding of opts.reuseSeeds ? bindings : []) {
    const s = existsSync(seedFile(binding)) ? JSON.parse(readFileSync(seedFile(binding), "utf8")) : {};
    if (
      !existsSync(join(SNAP, binding)) ||
      s.appHash !== pristine ||
      s.nodeSha256 !== resolveBinding(binding).source.nodeSha256
    )
      throw new Error(`--reuse-seeds: no snapshot of this tree built with ${binding} as it is now`);
    seeds[binding] = { id: s.id, tag: s.tag };
  }
  // no seed is built, so the kept pristine output is the first binding's snapshot: the same build's .next
  if (opts.reuseSeeds && a.keep) copyTree(join(SNAP, bindings[0]), join(OUT, "pristine"));
  // the sweep's plan, and at the end its completion: fixture-record.mjs refuses a sweep without both
  log({
    sweep: "plan",
    bindings,
    reps,
    edits,
    chain,
    keep: !!a.keep,
    ...Object.fromEntries(Object.entries(opts).filter(([, on]) => on)),
  });
  // one build; `then` gets the kept output before it is removed
  // `onto`: build on the `.next` that is there (a chain step), and leave it for the next step
  const build = async ({ state, binding, rep, warm, what, onto }, then = () => {}) => {
    if (!onto) rmSync(dist, { recursive: true, force: true });
    if (warm) restore(binding);
    if (warm || onto)
      for (const t of ["trace", "trace-build", "trace-turbopack"])
        rmSync(join(dist, t), { force: true });
    const rec = await bench({
      binding,
      cpus,
      app,
      distDir: DIST,
      keep: true,
      label: `fixture-${state}`,
      env: { TURBO_ENGINE_IGNORE_DIRTY: "1" },
      optional: warm || onto ? WARM_OPTIONAL : [],
    });
    if (
      readFileSync(join(RUNS, rec.id, "build.log"), "utf8").includes(
        "File System Cache is disabled",
      )
    )
      throw new Error(`run ${rec.id}: Turbopack disabled its filesystem cache`);
    const fp = fingerprint(dist);
    const tree = state.replace(/^(cold|warm):?/, "") || "pristine";
    if (!seen.has(tree)) seen.set(tree, fp.sha);
    const same = seen.get(tree) === fp.sha;
    log({
      state,
      binding,
      rep,
      id: rec.id,
      wall: rec.wall,
      turbopack: rec.turbopack,
      graph: rec.graph,
      emit: rec.emit,
      memPeakGiB: rec.memPeakGiB,
      appHash: rec.appHash,
      output: fp,
      sameOutput: same,
      ...(onto ? { cacheGiB: +(dirBytes(join(dist, "cache")) / 2 ** 30).toFixed(3) } : {}),
      what,
      ...(warm || onto ? { seed: seeds[binding] } : {}),
      machine: rec.machine,
      bindingSource: rec.bindingSource,
    });
    console.error(
      `[fixture] ${a.app} ${state} ${binding} rep ${rep}: run-turbopack ${rec.turbopack.s}s wall ${rec.wall}s out ${fp.sha}${same ? "" : " DIFFERS"}`,
    );
    then();
    if (!onto) rmSync(dist, { recursive: true, force: true });
    return rec;
  };
  const order = (rep) => (rep % 2 ? [...bindings].reverse() : bindings);

  // seeds: cold builds of the unedited tree, kept as each binding's warm state; they are cold rep 0
  for (const binding of opts.reuseSeeds ? [] : bindings) {
    rmSync(seedFile(binding), { force: true });
    const rec = await build({ state: "cold", binding, rep: 0 }, () => {
      copyTree(dist, join(SNAP, binding));
      if (a.keep && binding === bindings[0]) copyTree(dist, join(OUT, "pristine"));
    });
    seeds[binding] = { id: rec.id, tag: a.tag };
    writeFileSync(
      seedFile(binding),
      JSON.stringify({
        ...seeds[binding],
        appHash: pristine,
        nodeSha256: rec.bindingSource.nodeSha256,
      }),
    );
  }
  for (let rep = 0; chain && rep < reps; rep++) {
    const steps = chainEdits(app, chain);
    if (opts.chainReverse) steps.reverse();
    const files = steps.flatMap((e) => e.files.map(([rel]) => [rel, read(rel)]));
    try {
      for (const binding of order(rep)) {
        writeFileSync(JOURNAL, JSON.stringify({ files, created: [] }));
        restore(binding);
        for (const [i, e] of steps.entries()) {
          for (const [rel, text] of e.files) writeFileSync(join(app, rel), text);
          if (opts.freshInodes && i > 0) {
            copyTree(dist, `${dist}.fresh`);
            rmSync(dist, { recursive: true });
            renameSync(`${dist}.fresh`, dist);
          }
          await build({ state: `chain:${i + 1}`, binding, rep, onto: true, what: e.what });
        }
        if (rep === 0 && binding === order(rep).at(-1))
          await build({ state: `cold:chain:${chain}`, binding: bindings[0], rep });
        rmSync(dist, { recursive: true, force: true });
        restoreJournal();
      }
    } finally {
      restoreJournal();
    }
    if (appTreeHash(app) !== pristine) throw new Error("chain: the tree did not restore");
  }
  for (let rep = 0; !chain && rep < reps; rep++) {
    if (rep > 0)
      for (const binding of order(rep))
        await build({ state: "cold", binding, rep }, () => {
          if (a.keep && rep === 1 && binding === bindings[0])
            copyTree(dist, join(OUT, "pristine-again"));
        });
    for (const binding of order(rep)) await build({ state: "warm", binding, rep, warm: true });
    for (const name of edits) {
      try {
        const what = applyEdit(name);
        if (appTreeHash(app) === pristine) throw new Error(`${name} left the tree unchanged`);
        for (const binding of order(rep))
          await build({ state: `warm:${name}`, binding, rep, warm: true, what });
        if (a.keep && rep === 0)
          await build({ state: `cold:${name}`, binding: bindings[0], rep, what }, () =>
            copyTree(dist, join(OUT, name)),
          );
      } finally {
        restoreJournal();
      }
      if (appTreeHash(app) !== pristine) throw new Error(`${name}: the tree did not restore`);
    }
  }
  if (a.keep)
    for (const d of readdirSync(OUT))
      rmSync(join(OUT, d, "cache"), { recursive: true, force: true });
  log({ sweep: "done" });
  console.error(`[fixture] ${a.app} done`);
}
