// A frame-pointer binding with next.js's release profile, for perf call graphs: of canary (base-ship-fp), or of
// the worktree FP_FROM names (<name>-ship-fp).
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { cargoBuild, worktreeFor, writeSource } from "../../../../scripts/turbopack-gym/build.mjs";
import { installBinding } from "../../../../scripts/turbopack-gym/bindings.mjs";
import { BINDINGS, BINDING_FILE, ROOT, TARGETS, ensureDir } from "../../../../scripts/turbopack-gym/lib.mjs";
const from = process.env.FP_FROM || "base";
const name = `${from}-ship-fp`;
const NEXTJS = worktreeFor(from);
if (!existsSync(NEXTJS)) throw new Error(`no worktree for ${from}`);
const RUSTFLAGS = "--cfg=tokio_unstable -Zshare-generics=y -Zthreads=8 -Zunstable-options -Cforce-frame-pointers=yes";
if (!existsSync(join(BINDINGS, name, BINDING_FILE))) {
  const target = join(TARGETS, name);
  await cargoBuild({ cwd: NEXTJS, target, jobs: 96, profile: "ship", log: join(ensureDir(join(ROOT, "logs")), `build-${name}.log`),
    env: { RUSTFLAGS } });
  const tmp = ensureDir(join(BINDINGS, `.build-${name}-${process.pid}`));
  copyFileSync(join(target, "release", "libnext_napi_bindings.so"), join(tmp, BINDING_FILE));
  writeSource(NEXTJS, tmp, name, { built: new Date().toISOString(), profile: "ship", rustflags: RUSTFLAGS });
  installBinding(name, tmp);
}
console.log("FP_BUILT");
