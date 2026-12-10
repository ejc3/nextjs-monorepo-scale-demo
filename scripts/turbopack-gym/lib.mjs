// Shared paths and helpers for the Turbopack graph gym (TURBOPACK-GRAPH.md).
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import * as nodeOs from "node:os";
import { availableParallelism } from "node:os";
const os = () => nodeOs;
import { join, resolve, dirname } from "node:path";

// The repository root (scripts/turbopack-gym/ -> ../..).
export const REPO = resolve(dirname(new URL(import.meta.url).pathname), "..", "..");
// Disposable state: the next.js clone and its worktrees, cargo target dirs (~15 GB
// each), built bindings, the generated apps, per-run outputs (~100 GB). Required, so it
// never lands on a small root disk by default; a reflink-capable filesystem (btrfs,
// xfs) makes seeding candidate target dirs instant.
if (!process.env.GYM_ROOT) {
  console.error("set GYM_ROOT to a scratch directory with ~100 GB free (see TURBOPACK-GRAPH.md)");
  process.exit(2);
}
export const ROOT = resolve(process.env.GYM_ROOT);
export const NEXTJS = join(ROOT, "next.js");
// CPU locks are per machine, not per GYM_ROOT: two gym roots on one box share its CPUs.
export const LOCKS = process.env.GYM_LOCKS || "/tmp/turbopack-gym-locks";
export const WORKTREES = join(ROOT, "worktrees");
export const TARGETS = join(ROOT, "target");
export const BINDINGS = join(ROOT, "bindings");
export const APPS = join(ROOT, "apps");
// each build's run directory (run.json, build.log); GYM_RUNS puts it elsewhere, e.g. on a
// volume that outlives the machine so drift.mjs --resume can still read the runs it made
export const RUNS = process.env.GYM_RUNS ? resolve(process.env.GYM_RUNS) : join(ROOT, "runs");
// Raw run/A-B logs (gitignored); records of record are written to bench/ by record.mjs.
export const RESULTS = process.env.GYM_RESULTS || join(REPO, "bench", "raw", "turbopack-gym");
export const CANDIDATES = join(REPO, "bench", "turbopack-gym", "candidates");

// Apps other than the generated ones: a machine's own Next.js apps, named in the gitignored
// scripts/turbopack-gym/apps.local.json so that nothing about them enters the repository.
//
//   { "example-app": { "path": "/abs/path/to/app", "distDirEnv": "EXAMPLE_DIST_DIR",
//                      "env": { "NODE_OPTIONS": "--max-old-space-size=16384" },
//                      "passEnv": ["HTTPS_PROXY"] } }
//
// path: the installed app (its node_modules/next is the Next.js that builds it).
// distDirEnv: the variable the app's next.config reads for `distDir`; a build writes to its
//   own directory, so an app that cannot move its output cannot be measured.
// env: variables the app's build needs; passEnv: variables copied from the gym's own
//   environment. Neither may set a variable the gym controls (gymOwnedEnv).
// exclusive: true when two builds of the app cannot overlap (its build takes a lock of its
//   own in the app tree): bench.mjs then holds a named lock for the app around each build,
//   and ab.mjs, whose two sides build at once, refuses it.
// Such an app is measured like a generated one (bench, ab, profile, next-ab, with
// --app <name>); a record of record names only generated apps.
export const LOCAL_APPS_FILE = join(REPO, "scripts", "turbopack-gym", "apps.local.json");
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const gymOwnedEnv = (name) =>
  [
    "HOME",
    "PATH",
    "NEXT_TELEMETRY_DISABLED",
    "NEXT_TEST_NATIVE_DIR",
    "NEXT_TURBOPACK_TASK_STATISTICS",
  ].includes(name) ||
  name.startsWith("MONOLITH_") ||
  name.startsWith("NEXT_SERVER_ACTIONS_");
// The apps setup.mjs generates (its APP_SPECS, which it checks against this list). A
// registered app may not take one of these names or point at one of their directories.
export const GENERATED_APPS = ["monolith", "quick", "vizdash", "vizdash-quick"];
// GYM_APPS_FILE reads another file (the selftest's).
export function localApps(file = process.env.GYM_APPS_FILE || LOCAL_APPS_FILE) {
  if (!existsSync(file)) return {};
  const apps = JSON.parse(readFileSync(file, "utf8"));
  for (const [name, a] of Object.entries(apps)) {
    const bad = (msg) => {
      throw new Error(`${file}: app ${name}: ${msg}`);
    };
    if (!ENV_NAME.test(name.replace(/-/g, "_"))) bad("names are letters, digits, - and _");

    if (typeof a.path !== "string" || !a.path.startsWith("/")) bad("path must be absolute");
    if (
      GENERATED_APPS.includes(name) ||
      GENERATED_APPS.some((g) => resolve(a.path) === join(APPS, g))
    )
      bad(`${name}: a generated app's name or directory`);
    if (typeof a.distDirEnv !== "string" || !ENV_NAME.test(a.distDirEnv))
      bad("distDirEnv must name the variable its next.config reads for distDir");
    const env = a.env ?? {};
    if (typeof env !== "object" || Array.isArray(env)) bad("env must be an object");
    const pass = a.passEnv ?? [];
    if (!Array.isArray(pass)) bad("passEnv must be a list of variable names");
    for (const k of [a.distDirEnv, ...Object.keys(env), ...pass]) {
      if (!ENV_NAME.test(k)) bad(`${k} is not a variable name`);
      if (gymOwnedEnv(k)) bad(`${k} is set by the gym`);
    }
    for (const [k, v] of Object.entries(env)) if (typeof v !== "string") bad(`env.${k}: a string`);
    if (a.exclusive !== undefined && typeof a.exclusive !== "boolean")
      bad("exclusive: true or false");
    if (Object.keys(env).includes(a.distDirEnv) || pass.includes(a.distDirEnv))
      bad(`${a.distDirEnv} is the dist directory variable`);
  }
  // one registration per directory: a path lookup (localApp) finds one entry, its variables
  // and its lock
  const byDir = new Map();
  for (const [name, a] of Object.entries(apps)) {
    const d = existsSync(a.path) ? realpathSync(a.path) : resolve(a.path);
    if (byDir.has(d))
      throw new Error(`${file}: apps ${byDir.get(d)} and ${name} name one directory (${d})`);
    byDir.set(d, name);
  }
  return apps;
}
// The registered app named, or (given a path) whose directory is, `nameOrDir`:
// { name, ...entry }, or null.
export function localApp(nameOrDir, apps = localApps()) {
  if (!nameOrDir) return null;
  if (Object.hasOwn(apps, nameOrDir)) return { name: nameOrDir, ...apps[nameOrDir] };
  if (!nameOrDir.includes("/")) return null;
  const real = (p) => (existsSync(p) ? realpathSync(p) : resolve(p));
  for (const [name, a] of Object.entries(apps))
    if (real(a.path) === real(nameOrDir)) return { name, ...a };
  return null;
}
// An app's directory: a registered app's path, a path as given, or a generated app's name.
export function appDir(nameOrDir = "monolith", apps = localApps()) {
  if (Object.hasOwn(apps, nameOrDir)) return resolve(apps[nameOrDir].path);
  return nameOrDir.includes("/") ? resolve(nameOrDir) : join(APPS, nameOrDir);
}
// The variables a registered app's build gets: its env, the passEnv values present in this
// process, and the dist directory.
export function localAppEnv(app, distDir, from = process.env) {
  const env = { ...(app.env || {}) };
  for (const k of app.passEnv || []) if (from[k] !== undefined) env[k] = from[k];
  env[app.distDirEnv] = distDir;
  return env;
}
// A build's variables from an app's own (appEnv) and a caller's: the caller's win, except
// NODE_OPTIONS, where both apply (the app's first), so an option a caller adds (next-ab's
// --require) does not drop the app's (a larger heap).
export function mergeBuildEnv(appEnv, callerEnv) {
  const env = { ...appEnv, ...callerEnv };
  const opts = [appEnv.NODE_OPTIONS, callerEnv.NODE_OPTIONS].filter(Boolean);
  if (opts.length) env.NODE_OPTIONS = [...new Set(opts)].join(" ");
  return env;
}

// How a record names a binding: bindings.json's diff hash and each patch file's hash. A
// one-patch binding's diff is that patch, so a record refuses the two disagreeing (a patch
// file edited after the binding was built, or bindings.json not updated after a rebuild).
// bench/turbopack-gym/bindings.json: each published binding's patches, head and diff hash.
export const bindingsMap = () =>
  JSON.parse(readFileSync(join(REPO, "bench", "turbopack-gym", "bindings.json"), "utf8"));

// A build's binding must be the one bindings.json names: the same head and diff. A record
// whose builds ran a rebuilt or stale binding would credit its results to a stack it did not
// measure.
export function checkBindingSource(map, r) {
  const entry = map[r.binding];
  if (
    !entry ||
    r.bindingSource?.head !== entry.head ||
    r.bindingSource?.diffSha256 !== entry.diffSha256
  )
    throw new Error(`run ${r.id}: binding ${r.binding} does not match bindings.json`);
}

export function publishedBinding(map, name) {
  const { diffSha256, patches } = map[name];
  const files = patches.map((f) => ({
    patch: `bench/turbopack-gym/candidates/${f}`,
    sha256: createHash("sha256")
      .update(readFileSync(join(CANDIDATES, f)))
      .digest("hex")
      .slice(0, 16),
  }));
  if (files.length === 1 && files[0].sha256 !== diffSha256)
    throw new Error(
      `binding ${name}: ${files[0].patch} hashes ${files[0].sha256}, bindings.json's diff is ${diffSha256}`,
    );
  return { diffSha256, patches: files };
}
export const INCUMBENT = join(RESULTS, "incumbent.json");
export const BINDING_FILE = `next-swc.${process.arch === "arm64" ? "linux-arm64-gnu" : "linux-x64-gnu"}.node`;

export function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
}

export function ensureDir(p) {
  mkdirSync(p, { recursive: true });
  return p;
}

// Move a directory, by a copy and a delete when the two paths are on different filesystems
// (a registered app's folder and the gym's run directories can be).
export function moveDir(src, dest) {
  try {
    renameSync(src, dest);
  } catch (e) {
    if (e.code !== "EXDEV") throw e;
    cpSync(src, dest, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    rmSync(src, { recursive: true, force: true });
  }
}

export function parseArgs(argv, spec) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      out._.push(a);
      continue;
    }
    const [k, inline] = a.slice(2).split("=", 2);
    if (spec[k] === "bool") out[k] = true;
    else if (spec[k] === "list") (out[k] ||= []).push(inline ?? argv[++i]);
    else if (spec[k]) out[k] = inline ?? argv[++i];
    else throw new Error(`unknown flag --${k}`);
  }
  return out;
}

// "0-31,64-95" -> 64
// Whether climb.mjs can measure a candidate by building a binding: env-only and worktree
// candidates can; a patch must change some native source (crates/ or turbopack/) and touch
// nothing under packages/: the climb's builds run the app's installed Next.js JavaScript, so a
// change there would go unmeasured. Every path the diff names counts: `diff --git` a/ and b/,
// `---`/`+++` headers (a deletion's only path is on `---`), and `rename`/`copy` from/to.
export function nativeCandidate(cand) {
  if (!cand.patch) return true;
  const text = readFileSync(resolve(REPO, cand.patch), "utf8");
  const files = [
    ...[...text.matchAll(/^diff --git a\/(\S+) b\/(\S+)/gm)].flatMap((m) => [m[1], m[2]]),
    ...[...text.matchAll(/^(?:---|\+\+\+) [ab]\/(\S+)/gm)].map((m) => m[1]),
    ...[...text.matchAll(/^(?:rename|copy) (?:from|to) (\S+)/gm)].map((m) => m[1]),
  ];
  return (
    files.some((f) => f.startsWith("crates/") || f.startsWith("turbopack/")) &&
    !files.some((f) => f.startsWith("packages/"))
  );
}

// The number of distinct CPUs in a list: the cpuset and the CPU locks take each CPU once.
export function cpuCount(list) {
  return expandCpus(list).length;
}

// Next.js sizes its page-data worker pool from os.cpus() (every CPU of the machine, not the
// build's CPU set), reading CIRCLE_NODE_TOTAL first when it is set; on a 192-core box a build
// pinned to 24 CPUs forks 191 workers from the process holding Turbopack's heap. "match" sizes
// the pool to the build's CPUs (one fewer than them, as Next's default does) through that
// variable. The count is part of Next's config, which the output embeds, so "match" changes
// the output fingerprint: compare runs with one setting.
export function pageWorkersEnv(mode, cpus) {
  if (mode === undefined || mode === "default") return {};
  if (mode !== "match") throw new Error(`page workers: "default" or "match" (got ${mode})`);
  return { CIRCLE_NODE_TOTAL: String(cpuCount(cpus)) };
}

// Split [first, last] into `n` contiguous lanes of equal size.
export function lanes(n, first = 0, last = NCPU - 1) {
  const size = Math.floor((last - first + 1) / n);
  return Array.from({ length: n }, (_, i) => `${first + i * size}-${first + (i + 1) * size - 1}`);
}

export function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function readJsonl(p) {
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

// A machine lost while appending leaves a JSONL file with a partial last line (no newline);
// the next append would glue a record onto it. Cut such a tail off (and return it), or end a
// complete last record that lacks only its newline. A malformed complete line is left for
// readJsonl to reject.
export function repairJsonl(p) {
  if (!existsSync(p)) return null;
  const text = readFileSync(p, "utf8");
  if (!text || text.endsWith("\n")) return null;
  const cut = text.lastIndexOf("\n") + 1;
  const tail = text.slice(cut);
  try {
    JSON.parse(tail);
    appendFileSync(p, "\n");
    return null;
  } catch {
    truncateSync(p, Buffer.byteLength(text.slice(0, cut)));
    return tail;
  }
}

export function appendJsonl(p, rec) {
  ensureDir(dirname(p));
  appendFileSync(p, JSON.stringify(rec) + "\n");
}

// Cross-process locks are fcntl locks on files under LOCKS, held by a small python3
// helper that blocks on its stdin: when the owner releases, exits or is killed, the
// helper's stdin closes, it exits, and the kernel drops its locks. There is no lock a
// dead owner leaves behind, so nothing ever has to decide that a lock is stale. The
// helper takes all of a choice's locks or none.
const LOCK_HELPER = `
import fcntl, os, sys
fds = []
for p in sys.argv[1:]:
    fd = os.open(p, os.O_RDWR | os.O_CREAT, 0o666)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("BUSY", flush=True)
        sys.exit(0)
    fds.append(fd)
print("OK", flush=True)
sys.stdin.read()
`;

// Try to take every lock file in `paths` at once; resolves to a release function, or
// null if any is held.
function tryLockFiles(paths) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-c", LOCK_HELPER, ...paths], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    let out = "";
    child.on("error", reject);
    child.stdout.on("data", (d) => {
      out += d;
      if (!out.includes("\n")) return;
      if (out.startsWith("OK")) {
        const exited = new Promise((r) => child.on("close", r));
        resolve(async () => {
          child.stdin.end();
          await exited;
        });
      } else resolve(null);
    });
    child.on("close", (code) => {
      if (!out.includes("\n")) reject(new Error(`lock helper exited ${code} without an answer`));
    });
  });
}

// Wait for the first choice whose locks are all free, run fn(choice) holding them.
async function withLockFiles(choices, pathsOf, fn, what) {
  let waited = false;
  for (;;) {
    for (const choice of choices) {
      checkAborted();
      const release = await tryLockFiles(pathsOf(choice));
      if (!release) continue;
      try {
        return await fn(choice);
      } finally {
        await release();
      }
    }
    if (!waited) console.error(`[lock] waiting for ${what(choices)}`);
    waited = true;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// Exclusive named lock; given several names, takes whichever is free first and
// passes its name to fn.
export async function withLock(names, fn) {
  const list = Array.isArray(names) ? names : [names];
  const locks = ensureDir(LOCKS);
  return withLockFiles(
    list,
    (n) => [join(locks, `${n}.lock`)],
    fn,
    (l) => l.join(" | "),
  );
}

// SIGINT/SIGTERM: mark the process aborted (lock waits throw, abort hooks stop
// in-flight builds) so every caller's finally runs; a second signal exits at once.
const abortHooks = new Set();
let aborted = null;
export function onAbort(hook) {
  abortHooks.add(hook);
  return () => abortHooks.delete(hook);
}
export function checkAborted() {
  if (aborted) throw new Error(`aborted by ${aborted}`);
}
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (aborted) process.exit(sig === "SIGINT" ? 130 : 143);
    aborted = sig;
    process.exitCode = sig === "SIGINT" ? 130 : 143;
    console.error(`[gym] ${sig}: stopping in-flight work`);
    for (const h of abortHooks) {
      try {
        h();
      } catch {}
    }
  });
}

// Default split of this machine: the first two thirds of the CPUs are one lane pair
// for A/B runs, the last third builds bindings. GYM_LANE_POOL / GYM_BUILD_CPUS override.
const NCPU = availableParallelism();
const third = Math.floor(NCPU / 3);
export const DEFAULT_LANE_POOL = [`0-${third - 1}:${third}-${2 * third - 1}`];
export const BUILD_CPUS = process.env.GYM_BUILD_CPUS || `${2 * third}-${NCPU - 1}`;

// What a record needs to say about the machine a run happened on. instanceType comes
// from the EC2 instance metadata service when there is one, else from GYM_INSTANCE_TYPE
// (a machine outside EC2 names its own kind, e.g. in a host's profile), else null.
// sharedBox is a declaration (GYM_SHARED_BOX=1 marks a box with other users' processes on
// it); the repo never draws a ratio between a dedicated-box record and a shared-box one.
let machineCache;
// An EC2 instance type as the metadata service writes it (i8g.24xlarge, c7i.metal-48xl), or null.
export const ec2InstanceType = (answer) =>
  /^[a-z][a-z0-9-]*\.[a-z0-9-]+$/.test(answer || "") ? answer : null;
export function machine() {
  if (machineCache) return machineCache;
  const { cpus, totalmem, arch } = os();
  let cpuModel = (cpus()[0]?.model || "").replace(/^unknown$/, "");
  try {
    const part = readFileSync("/proc/cpuinfo", "utf8").match(/^CPU part\s*:\s*(\S+)/m);
    if (!cpuModel && part)
      cpuModel =
        { "0xd4f": "Neoverse-V2", "0xd40": "Neoverse-V1", "0xd0c": "Neoverse-N1" }[part[1]] ||
        part[1];
  } catch {}
  let numaNodes = 1;
  try {
    numaNodes =
      readdirSync("/sys/devices/system/node").filter((d) => /^node\d+$/.test(d)).length || 1;
  } catch {}
  let instanceType = null;
  try {
    // straight to the metadata service: a proxy in the environment answers for it with a page
    // of its own (an error page at status 200 reads as an instance type)
    const curl = (args) =>
      execFileSync("curl", ["-sf", "-m", "1", "--noproxy", "*", ...args], {
        encoding: "utf8",
      }).trim();
    const token = curl([
      "-X",
      "PUT",
      "-H",
      "X-aws-ec2-metadata-token-ttl-seconds: 60",
      "http://169.254.169.254/latest/api/token",
    ]);
    instanceType = ec2InstanceType(
      curl([
        "-H",
        `X-aws-ec2-metadata-token: ${token}`,
        "http://169.254.169.254/latest/meta-data/instance-type",
      ]),
    );
  } catch {}
  if (!instanceType) instanceType = process.env.GYM_INSTANCE_TYPE || null;
  machineCache = {
    arch: arch(),
    cpuModel,
    cores: cpus().length,
    numaNodes,
    memGiB: Math.round(totalmem() / 2 ** 30),
    instanceType,
    node: process.version,
    sharedBox: process.env.GYM_SHARED_BOX === "1",
    // raw logs only (record.mjs checks it and does not publish it): one boot of one machine
    boot: (() => {
      try {
        return execFileSync("sha256sum", ["/proc/sys/kernel/random/boot_id"], {
          encoding: "utf8",
        }).slice(0, 16);
      } catch {
        return null;
      }
    })(),
  };
  return machineCache;
}

// Machine fields without the boot id (this machine's, or a run's), for a published record:
// the boot id stays in the raw logs.
export function publicMachine(fields = machine()) {
  const { boot, ...rest } = fields;
  return rest;
}

// Per-CPU locks: a run holds a lock for every CPU it uses, so any two runs whose CPU
// sets overlap exclude each other, whatever lanes they were given.
export function expandCpus(list) {
  return [
    ...new Set(
      list.split(/[,:]/).flatMap((r) => {
        const [a, b = a] = r.split("-").map(Number);
        return Array.from({ length: b - a + 1 }, (_, i) => a + i);
      }),
    ),
  ].sort((x, y) => x - y);
}

export async function withCpus(choices, fn) {
  const locks = ensureDir(LOCKS);
  const list = Array.isArray(choices) ? choices : [choices];
  return withLockFiles(
    list,
    (c) => expandCpus(c).map((cpu) => join(locks, `cpu-${cpu}.lock`)),
    fn,
    (l) => `CPUs of ${l.join(" | ")}`,
  );
}

// The order climb.mjs evaluates candidates in: a candidate whose JSON lists `requires` (names of
// other candidates its patch is written on top of) comes after them; otherwise name order. A
// requirement that is not a candidate is ignored here (climb.mjs then leaves it pending).
export function climbOrder(cands) {
  const byName = new Map(cands.map((c) => [c.name, c]));
  const done = new Set();
  const out = [];
  const visit = (c, path) => {
    if (done.has(c.name)) return;
    if (path.has(c.name))
      throw new Error(`candidates require each other: ${[...path, c.name].join(" -> ")}`);
    path.add(c.name);
    for (const r of [...(c.requires || [])].sort()) if (byName.has(r)) visit(byName.get(r), path);
    path.delete(c.name);
    done.add(c.name);
    out.push(c.name);
  };
  for (const c of [...cands].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)))
    visit(c, new Set());
  return out;
}
