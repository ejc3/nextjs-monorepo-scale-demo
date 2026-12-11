// Bench hosts. "local" is this machine; others come from scripts/turbopack-gym/hosts.local.json
// (gitignored: addresses, keys and paths are machine-specific). Example with
// placeholders:
//
//   { "bigbox": { "resolve": "<command printing the address>", "user": "ubuntu",
//                 "key": "~/.ssh/<key>", "root": "/path/to/scratch/turbopack-gym",
//                 "profile": "/path/to/env.sh",
//                 "lanes": ["0-23:24-47", "48-71:72-95", "96-119:120-143", "144-167:168-191"],
//                 "prepare": "<idempotent command run before each sync, e.g. mount scratch>" } }
//
// Keep each lane on one NUMA node: lanes on one box still differ (ab.mjs cancels a
// fixed lane offset by swapping lanes each rep), but a lane spanning nodes is noisy.
//
// `resolve` is a command printing the host's address (boxes that come and go get a
// new IP per launch); `address` can be given instead.
//
// How the gym reaches a host is late-bound too. By default it runs ssh, rsync and scp with
// `key`, `user` and `sshOptions` ("-o" options, which all three take alike, e.g.
// ["-o", "CertificateFile=<file>"]).
// A `transport` entry names an executable that does the same three things another way (a jump
// host, a broker, a terminal multiplexer that holds the credentials):
//
//   <transport> run <target> <command>             run a shell command on the host; its
//                                                   stdout and stderr stream back, and the exit
//                                                   status is the command's
//   <transport> push <target> <src> <dest> [rsync options]
//                                                   make dest a copy of the local src
//                                                   (rsync -a --delete semantics)
//   <transport> pull <target> <src> <dest>         copy one file from the host to a local path
//
// <target> is user@address. `instanceType` names the machine for its records when it is not
// an EC2 instance (lib.machine, GYM_INSTANCE_TYPE). `buildsBindings: true` marks a host that
// builds its own bindings (setup.mjs --host runs the whole setup there, build.mjs --host builds
// there, and sync ships no store entries): the way to use a host whose architecture differs
// from this machine's, or when this machine does not build.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DEFAULT_LANE_POOL, REPO } from "./lib.mjs";
import { remoteFlipCommand, resolveBinding } from "./bindings.mjs";

export const LOCAL_LANES = process.env.GYM_LANE_POOL
  ? process.env.GYM_LANE_POOL.split(",")
  : DEFAULT_LANE_POOL;

export function hosts() {
  const p = join(REPO, "scripts", "turbopack-gym", "hosts.local.json");
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
}

export function host(name, entries = hosts()) {
  const h = entries[name];
  if (!h)
    throw new Error(`unknown host "${name}" (define it in scripts/turbopack-gym/hosts.local.json)`);
  // checked before `resolve` runs (it may start a machine). ssh, rsync and scp share the
  // options, and they agree only on -o. A value with a space is double-quoted, as ssh_config
  // reads it (CertificateFile="/a b"); rsync's -e splitter keeps a double quote inside the
  // single quotes it is given, but not a single quote or a backslash
  const opts = h.sshOptions;
  if (
    opts !== undefined &&
    !(
      Array.isArray(opts) &&
      opts.length % 2 === 0 &&
      opts.every((x, i) => typeof x === "string" && (i % 2 ? !/['\\]/.test(x) : x === "-o"))
    )
  )
    throw new Error(
      `host ${name}: sshOptions must be "-o", "<option>" pairs, with no single quote or backslash in an option (double-quote a value with a space)`,
    );
  if (h.transport !== undefined && (typeof h.transport !== "string" || !h.transport))
    throw new Error(`host ${name}: transport must be the path of an executable`);
  if (h.key !== undefined && (typeof h.key !== "string" || /['"\\]/.test(h.key)))
    throw new Error(`host ${name}: key must be a path with no quote or backslash`);
  if (h.buildsBindings !== undefined && typeof h.buildsBindings !== "boolean")
    throw new Error(`host ${name}: buildsBindings: true or false`);
  if (h.instanceType !== undefined && typeof h.instanceType !== "string")
    throw new Error(`host ${name}: instanceType must be a string`);
  const address =
    h.address || execFileSync("bash", ["-lc", h.resolve], { encoding: "utf8" }).trim();
  if (!address) throw new Error(`host ${name}: "${h.resolve}" printed no address (is it up?)`);
  const key = h.key?.replace(/^~/, homedir());
  const ssh = [
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "ConnectTimeout=10",
    ...(key ? ["-i", key] : []),
    ...(h.sshOptions || []),
  ];
  return {
    name,
    ...h,
    transport: h.transport?.replace(/^~/, homedir()),
    address,
    target: `${h.user || "ubuntu"}@${address}`,
    ssh,
    repoDir: `${h.root}/repo`,
  };
}

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// The three things the gym does on a host, as [command, args]: through the host's transport
// when it names one, else ssh, rsync and scp.
export function remoteArgv(h, verb, ...args) {
  if (h.transport) return [h.transport, [verb, h.target, ...args]];
  if (verb === "run") return ["ssh", [...h.ssh, h.target, args[0]]];
  if (verb === "push") {
    const [src, dest, ...extra] = args;
    // rsync splits -e on spaces: quote each ssh argument
    const e = ["ssh", ...h.ssh].map(q).join(" ");
    return ["rsync", ["-a", "--delete", ...extra, "-e", e, src, `${h.target}:${dest}`]];
  }
  if (verb === "pull") return ["scp", [...h.ssh, `${h.target}:${args[0]}`, args[1]]];
  throw new Error(`unknown remote verb ${verb}`);
}
// Run a shell command on the host, output inherited; throws on a non-zero exit.
export function remoteRun(h, command) {
  const [cmd, args] = remoteArgv(h, "run", command);
  execFileSync(cmd, args, { stdio: "inherit" });
}
function rsync(h, src, dest, extra = []) {
  const [cmd, args] = remoteArgv(h, "push", src, dest, ...extra);
  execFileSync(cmd, args, { stdio: "inherit" });
}
// Copy one file from the host to a local path.
export function pull(h, src, dest) {
  const [cmd, args] = remoteArgv(h, "pull", src, dest);
  execFileSync(cmd, args, { stdio: "inherit" });
}

// Copy the gym code and the named bindings to the host.
export function sync(h, bindings) {
  // a host's one-time preparation (e.g. mounting its scratch tmpfs), idempotent
  if (h.prepare) remoteRun(h, h.prepare);
  // only what a remote run needs: the gym scripts, the app generator, the candidates
  remoteRun(h, `mkdir -p ${q(`${h.repoDir}/scripts`)} ${q(`${h.root}/bindings`)}`);
  rsync(h, `${REPO}/scripts/turbopack-gym/`, `${h.repoDir}/scripts/turbopack-gym/`, [
    "--exclude",
    "hosts.local.json",
    "--exclude",
    "apps.local.json",
  ]);
  rsync(h, `${REPO}/scripts/monolith-gen.mjs`, `${h.repoDir}/scripts/monolith-gen.mjs`);
  rsync(h, `${REPO}/scripts/vizdash-gen.mjs`, `${h.repoDir}/scripts/vizdash-gen.mjs`);
  rsync(h, `${REPO}/vizdash/`, `${h.repoDir}/vizdash/`);
  // the candidate patches and the binding map record.mjs embeds
  remoteRun(h, `mkdir -p ${q(`${h.repoDir}/bench`)}`);
  rsync(h, `${REPO}/bench/turbopack-gym/`, `${h.repoDir}/bench/turbopack-gym/`);
  // bindings: copy the immutable store entry, then flip the remote name to it. A host that
  // builds its own bindings already has them under the names a run asks for.
  if (h.buildsBindings) return;
  for (const b of new Set(bindings)) {
    if (b === "stock") continue;
    const { id, dir } = resolveBinding(b);
    remoteRun(h, `mkdir -p ${q(`${h.root}/bindings/.store`)}`);
    rsync(h, `${dir}/`, `${h.root}/bindings/.store/${id}/`);
    remoteRun(h, remoteFlipCommand(h.root, b, id));
  }
}

// Run a gym script on the host with its lane pool; stderr streams through, stdout is
// returned (the scripts print one JSON record on stdout).
export function runRemote(h, script, args) {
  const envs = {
    GYM_ROOT: h.root,
    GYM_RESULTS: `${h.root}/results`,
    GYM_HOST: h.name,
    ...(h.instanceType ? { GYM_INSTANCE_TYPE: h.instanceType } : {}),
    // the host's own pool; without one it splits its own CPUs (lib.DEFAULT_LANE_POOL)
    ...(h.lanes?.length ? { GYM_LANE_POOL: h.lanes.join(",") } : {}),
  };
  const cmd = [
    h.profile ? `source ${q(h.profile)} &&` : "",
    `cd ${q(h.repoDir)} &&`,
    ...Object.entries(envs).map(([k, v]) => `${k}=${q(v)}`),
    `node ${q(script)} ${args.map(q).join(" ")}`,
  ].join(" ");
  return new Promise((resolve, reject) => {
    const [c, a] = remoteArgv(h, "run", cmd);
    const child = spawn(c, a, { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
    child.on("error", reject);
  });
}

// argv without "--host <name>" / "--host=<name>", for re-running a script on the host
export function stripHost(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--host") i++;
    else if (!argv[i].startsWith("--host=")) out.push(argv[i]);
  }
  return out;
}

// A record written on a host: the remote run writes it under the host's gitignored
// bench/raw/remote/ with the local file's name (never over a record in the host's
// checkout, whatever --out names), and that file is what comes back. Returns the remote
// argv (without --host and with --out pointing there) and both paths.
export function remoteRecord(argv, h, out, defaultName) {
  const name = basename(out || defaultName);
  const remote = `${h.repoDir}/bench/raw/remote/${name}`;
  const args = [];
  const rest = stripHost(argv);
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--out") i++;
    else if (!rest[i].startsWith("--out=")) args.push(rest[i]);
  }
  return {
    args: [...args, "--out", remote],
    remote,
    local: out ? resolve(out) : join(REPO, "bench", defaultName),
  };
}
