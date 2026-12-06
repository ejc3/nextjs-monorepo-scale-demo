// A frame-pointer binding of canary with next.js's release profile (base-ship-fp), for perf call graphs.
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { cargoBuild, writeSource } from "../../../../scripts/turbopack-gym/build.mjs";
import { installBinding } from "../../../../scripts/turbopack-gym/bindings.mjs";
import { BINDINGS, BINDING_FILE, NEXTJS, ROOT, TARGETS, ensureDir } from "../../../../scripts/turbopack-gym/lib.mjs";
const name = "base-ship-fp";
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
