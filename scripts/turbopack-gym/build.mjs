#!/usr/bin/env node
// Build a candidate native binding from a next.js worktree.
//
//   node scripts/turbopack-gym/build.mjs <name> [--from <ref>] [--patch <file>]...
//
// Creates worktree $GYM_ROOT/worktrees/<name> on branch gym/cand/<name> at --from
// (default gym/incumbent) and applies each --patch once, at creation; an existing
// worktree is rebuilt as it stands (an agent edits it and re-runs this command), and
// must contain --from if one is given. Builds next-napi-bindings with --release, LTO off
// and 16 codegen units (the gym's profile), cargo pinned to GYM_BUILD_CPUS under their CPU
// locks. A new target dir is seeded from the base target (a reflink copy where the
// filesystem supports it).
//
// <name>-ship builds the worktree of <name> (which must exist, or be base) with next.js's own
// release profile instead: the repository's Cargo.toml as it is, thin LTO and one codegen
// unit, as the published @next/swc is built. Its target dir is seeded from base-ship's. The module, its diff
// against gym/base (untracked files included) and source.json become an immutable store
// entry that $GYM_ROOT/bindings/<name> is flipped to (bindings.mjs).

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { installBinding } from "./bindings.mjs";
import { join, relative, resolve } from "node:path";
import {
  BINDINGS,
  BINDING_FILE,
  BUILD_CPUS,
  NEXTJS,
  REPO,
  ROOT,
  TARGETS,
  WORKTREES,
  ensureDir,
  parseArgs,
  checkAborted,
  onAbort,
  sh,
  withCpus,
} from "./lib.mjs";

// The cargo profile overrides per build profile. "ship" overrides nothing.
export const PROFILES = {
  gym: { CARGO_PROFILE_RELEASE_LTO: "false", CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "16" },
  ship: {},
};
export const profileOf = (name) => (name.endsWith("-ship") ? "ship" : "gym");
const plain = (name) => name.replace(/-ship$/, "");
// The features of next.js's own release build (packages/next-swc `build-native-release`).
// v16.4.0's adds image-extended; canary's next-napi-bindings no longer declares it, so it is
// passed only where the worktree's manifest has it.
export function featuresFor(cwd) {
  const manifest = readFileSync(join(cwd, "crates", "next-napi-bindings", "Cargo.toml"), "utf8");
  return [
    ...(/^image-extended\s*=/m.test(manifest) ? ["image-extended"] : []),
    "tracing/release_max_level_trace",
  ].join(",");
}

export function worktreeFor(name) {
  return plain(name) === "base" ? NEXTJS : join(WORKTREES, plain(name));
}

export async function build(name, { from, patches = [], jobs } = {}) {
  const wt = worktreeFor(name);
  const profile = profileOf(name);
  if (profile === "ship" && (patches.length || !existsSync(wt)))
    throw new Error(`${name}: build ${plain(name)} first; a -ship binding builds its worktree`);
  if (!existsSync(wt)) {
    ensureDir(WORKTREES);
    sh("git", [
      "-C",
      NEXTJS,
      "worktree",
      "add",
      "-q",
      "-B",
      `gym/cand/${name}`,
      wt,
      from || "gym/incumbent",
    ]);
    for (const p of patches) sh("git", ["-C", wt, "apply", "--3way", resolve(p)]);
  } else {
    if (patches.length)
      throw new Error(`worktree ${wt} exists: its patches were applied when it was created`);
    if (from) {
      try {
        sh("git", ["-C", wt, "merge-base", "--is-ancestor", from, "HEAD"]);
      } catch {
        throw new Error(`worktree ${wt} exists and does not contain ${from}`);
      }
    }
  }

  const target = join(TARGETS, name);
  const seed = join(TARGETS, profile === "ship" ? "base-ship" : "base");
  if (!existsSync(target) && existsSync(seed)) sh("cp", ["-a", "--reflink=auto", seed, target]);
  const log = join(ensureDir(join(ROOT, "logs")), `build-${name}.log`);
  const t0 = Date.now();
  await cargoBuild({ cwd: wt, target, log, jobs, profile });
  const tmp = ensureDir(join(BINDINGS, `.build-${name}-${process.pid}`));
  copyFileSync(join(target, "release", "libnext_napi_bindings.so"), join(tmp, BINDING_FILE));
  writeSource(wt, tmp, name, {
    built: new Date().toISOString(),
    profile,
    cargo: PROFILES[profile],
    features: featuresFor(wt),
    seconds: (Date.now() - t0) / 1000,
  });
  const id = installBinding(name, tmp); // immutable store entry + atomic name flip
  return { name, id, seconds: (Date.now() - t0) / 1000 };
}

// A store entry's record of the source it was built from: the tree's diff against gym/base
// (new, untracked files included) and its head. Every script that installs a binding it
// built writes this, or a run of it reads as an unpatched build of no known commit.
export function writeSource(wt, dir, name, meta = {}) {
  // the diff covers new (untracked) files too: mark them intent-to-add first
  sh("git", ["-C", wt, "add", "-A", "-N"]);
  writeFileSync(join(dir, "candidate.diff"), sh("git", ["-C", wt, "diff", "gym/base"]));
  const rev = (r) => sh("git", ["-C", wt, "rev-parse", r]).trim();
  writeFileSync(
    join(dir, "source.json"),
    JSON.stringify({ name, head: rev("HEAD"), base: rev("gym/base"), ...meta }, null, 1),
  );
}

// cargo build of next-napi-bindings pinned to GYM_BUILD_CPUS under their CPU locks, as
// a killable process group: on SIGINT/SIGTERM (lib.onAbort) the whole build stops, so
// no cargo outlives the locks.
export async function cargoBuild({ cwd, target, log, jobs, env = {}, profile = "gym" }) {
  // an inherited CARGO_PROFILE_RELEASE_* would change either profile
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("CARGO_PROFILE_RELEASE_")),
  );
  await withCpus(BUILD_CPUS, async () => {
    const child = spawn(
      "bash",
      [
        "-c",
        `exec taskset -c ${BUILD_CPUS} cargo build -p next-napi-bindings --release --features ${featuresFor(cwd)} ${jobs ? `-j ${jobs}` : ""} > ${log} 2>&1`,
      ],
      {
        cwd,
        env: { ...inherited, ...PROFILES[profile], CARGO_TARGET_DIR: target, ...env },
        stdio: "ignore",
        detached: true,
      },
    );
    const off = onAbort(() => {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
    });
    const code = await new Promise((r) => child.on("close", r));
    off();
    checkAborted();
    if (code !== 0) throw new Error(`cargo build failed (${code}); see ${log}`);
  });
}

// build.mjs's arguments for a host whose checkout is at repoDir: each --patch (however it
// was given) as the same file in that checkout. A patch must be under bench/turbopack-gym/,
// the part of the repository sync ships.
export function remoteBuildArgs(a, repoDir) {
  const synced = `${realpathSync(REPO)}/bench/turbopack-gym/`;
  const patches = (a.patch || []).map((p) => {
    if (!existsSync(p)) throw new Error(`--patch ${p}: no such file`);
    const real = realpathSync(p);
    if (!real.startsWith(synced))
      throw new Error(`--host: ${p} is not under bench/turbopack-gym/ (synced)`);
    return `${repoDir}/${relative(realpathSync(REPO), real)}`;
  });
  return [
    a._[0],
    ...(a.from ? ["--from", a.from] : []),
    ...(a.jobs ? ["--jobs", String(a.jobs)] : []),
    ...patches.flatMap((p) => ["--patch", p]),
  ];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const a = parseArgs(argv, { from: 1, patch: "list", jobs: 1, host: 1 });
  if (!a._[0])
    throw new Error("usage: build.mjs <name> [--from ref] [--patch file]... [--host name]");
  if (a.host) {
    // on a host that builds its own bindings: ship the code and the patches, build there
    const { host, hosts, runRemote, sync } = await import("./hosts.mjs");
    // refused from the entry before host() runs its resolve command (which may start a machine)
    const entry = hosts()[a.host];
    if (entry && !entry.buildsBindings)
      throw new Error(`host ${a.host} takes bindings built here (no buildsBindings in its entry)`);
    const args = entry ? remoteBuildArgs(a, `${entry.root}/repo`) : [];
    const h = host(a.host);
    sync(h, []);
    const { code, out } = await runRemote(h, "scripts/turbopack-gym/build.mjs", args);
    // the remote run is the whole command: drain its output, then exit before the local path
    await new Promise((done) => process.stdout.write(out, done));
    process.exit(typeof code === "number" ? code : 1);
  }
  console.log(
    JSON.stringify(await build(a._[0], { from: a.from, patches: a.patch || [], jobs: a.jobs })),
  );
}
