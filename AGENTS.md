# AGENTS.md: nextjs-monorepo-scale-demo

Project-specific context for this repo. General git/PR/commit/testing conventions
live in the global `~/.claude/CLAUDE.md`; this file is only what's specific here.

## What This Repo Is

A measurement lab for a large pnpm + Turborepo monorepo. It generates a synthetic
workspace (N Next.js apps + M shared libs, each package holding `MODULES` generated
TS modules re-exported through an `index.ts`), with inter-package imports forming a
layered dependency graph (apps import libs; libs import lower libs). It then
benchmarks the core workflows as the workspace scales and reports the results in the
docs. The core sweep (install, focus build, prune, lockfile) reaches 20,000 apps; the
whole-workspace tsc typecheck 10,000; the whole-program tsgo column 4,000.

**Thesis:** whole-workspace operations are **O(repo)**: they grow with package count
(install, cold/warm typecheck, lockfile, graph-load, prune) — cold/warm typecheck and
lockfile size ~linearly, install faster than linearly past 5,000 apps. A focused
operation (`turbo --filter=<app>...`) selects and executes **O(closure)** work: one
app's dependency closure, 75–124 packages at every measured scale. Its wall time is
that closure's work plus an O(repo) graph load paid on every turbo invocation, and
what `--affected` selects depends on the edit (a foundation edit selects every
dependent). Scope work; optimizing unscoped commands does not remove the O(repo) cost.

The apps/ and packages/ trees are **generated and gitignored**: they are build
inputs, not source. Tracked files are `scripts/`, the docs, `bench/*.json`,
`bench/charts/*.svg` + their committed `.png` rasters, `bench/summary.md`, and config.

## Workflows

Scale knobs are Makefile vars: `APPS`, `LIBS`, `MODULES`, `APP` (focus target),
`SCALES` (lockfile-bench's matrix; its default IS the canonical
`"200:100 1000:200 2000:300"` the committed record uses). Override on the CLI:
`make bench APPS=2000 LIBS=300`.

### Scaffold
- `make gen`: generate the workspace (`generate.mjs --apps --libs --modules --clean`).
- `make gen-versioned`: same, but with semver versions + `workspace:^x.y.z` specifiers.
- `generate.mjs --universal K`: make the lowest K libs a pure-sink foundation tier that
  every app and every other lib depends on (the `@acme/core` everyone imports); revving
  one has a whole-repo blast radius. Used by `lib-rev-bench.mjs`. 0 = none (default).
- `generate.mjs --test-task`: emit a per-package `node:test` smoke test + a `test` script
  in every package (the root `turbo.json` `test` task has no task deps, so a `turbo run test`
  isolates the test axis from build). Off by default. Used by `test-axis-bench.mjs`.
- `generate.mjs --shape skewed` / `--preset fleet`: the measured production-fleet shape
  (FLEET.md) — apps-only universal tier, bernoulli popular tier, sink-ramped lib graph with
  depth-capped chains, variable app fanout, `--app-modules` per-app source files. `--shape`
  defaults to `layered`, and the layered output is byte-identical to the pre-`--shape`
  generator (verified across flag combos). `make gen-fleet` / `make fleet-verify`
  (`fleet-shape-verify.mjs` gates the generated graph against the measured targets and
  writes `bench/fleet-shape.json`); `make fleet-gate-bench` runs the optimal-stack gate on
  it (`optimal-gate-bench.mjs fleet[:<apps>]` → `bench/fleet-gate-bench.json`).
  `make typecheck-whole` (`whole-typecheck.mjs`) is the gate's one-command day-to-day form:
  one tsgo program over the whole workspace from source, plain GREEN/RED verdict + error
  digest, exits with the checker's code (FLEET.md "The Pre-Push Command").
- `make clean`: remove generated apps/packages, `out`, `.turbo`, `node_modules/.cache/turbo`, diamond example.

### Core Operations

One command each for the O(repo)-vs-O(closure) thesis:

- `make install`: `pnpm install` the whole workspace.
- `make build` / `make typecheck`: build / typecheck the whole workspace (O(repo));
  `make typecheck-warm` runs typecheck twice so the second run is a warm-cache hit.
  These raw targets don't clear the cache; the bench scripts are what enforce a true
  cold run.
- `make graph`: print the turbo task-graph size.
- `make focus`: `turbo run build --filter=$(APP)...` builds one app + its closure (O(closure)).
- `make prune`: `turbo prune $(APP) --docker`, the minimal subtree for one app. Bare
  prune respects `.gitignore`, so on the generated (gitignored) workspace use the bench
  path (`deploy-vercel.mjs`, or `--use-gitignore=false`) to include source.

### Core Scaling Benchmark
- `make bench`: one full per-phase record (gen, install, graph-load, cold+warm
  typecheck, focus build, prune) appended to `bench/results.json` (`measure.mjs`).
- `make sweep`: run `measure.mjs` across the scale matrix; `--from <label>` resumes (`sweep.mjs`).
- `make chart`: render the three scaling charts (SVG + PNG), their README chart-data tables, and `bench/summary.md` from `results.json` (`chart.mjs`).

### Decomposition / Axes
- `node scripts/axis-bench.mjs`: separate the apps axis from the libs axis
  (200–1,000 apps, 50–300 libs: cold typecheck and prune grow with package count on
  either axis; the focus build follows the closure size — 8.1s vs 8.8s for the same
  75-package closure at 200 and 1,000 apps; under pnpm 12.8.1 the install is 0.6–1.0s at
  every point) → `bench/axis-bench.json`.
- `node scripts/test-axis-bench.mjs` (`TEST_AXIS_SCALES`/`BLAST_SCALE`/`GATE_SAMPLES` knobs;
  default scales `300:100 1000:200`, blast `1000:200`): the missing TEST-execution axis,
  built with `generate.mjs --test-task`. Whole-repo `turbo run test` (O(repo), one task per
  package) vs a focused `--filter=<app>...` (O(closure)), cold then warm; the edit-location
  blast radius (universal foundation vs leaf, via `--filter=...<lib>` as a git-free `--affected`
  stand-in, with a mid-layer point); and the sharding benefit (`ceil(total/N)`).
  The `test` task has no deps, so it isolates test-task selection + per-task runner cost from
  the build axis; the per-package body is a minimal `node:test` smoke test, so cold/warm ms are
  Turbo-orchestration + `node --test`-startup bound (the measured quantity is the test-task
  COUNT and its scaling, not suite runtime). Cold clears every cache + stops any ambient turbo daemon and
  asserts 0 cached; warm asserts all cached; the O(closure) contrasts are STRUCTURALLY asserted
  (focus < whole; universal foundation === every package; leaf < foundation); core-bound, records
  `cores`/`preRunLoadAvg1`, refuses on a loaded box unless `TEST_AXIS_ALLOW_BUSY=1`. Run in a git
  worktree (regenerates the tree) → `bench/test-axis-bench.json`, folded into LIMITS.md + the
  README "Findings by Area".
- `make lockfile-bench`: split install into resolve (`--lockfile-only`) vs verify
  vs full, per `SCALES` (Makefile default = the canonical
  `200:100 1000:200 2000:300` the committed record uses; the gate is in-script —
  non-canonical scales write only gitignored `lockfile-bench.partial.json`; pnpm/bun
  versions probed in-scaffold and recorded per entry, pnpm pin-asserted) →
  `bench/lockfile-bench.json`.
- `node scripts/install-modes-bench.mjs <apps>:<libs>` (default `1000:200`):
  install by situation, cold-resolve (no lockfile) vs +1 dependency vs catalog bump
  vs frozen (warm/cold store) → `bench/install-modes-bench.json`.
- `node scripts/focus-install-bench.mjs <apps>:<libs>` (default `80:25`): focused
  install, `pnpm install --filter app...` materialization scope and `turbo prune`
  completeness + pruned-lockfile size → `bench/focus-install-bench.json`.
- `node scripts/lockfile-merge-bench.mjs <apps>:<libs>` (default `200:50`): lockfile
  churn, catalog bump vs per-app pin (`package.json` files changed + lockfile lines)
  and a two-branch merge conflict auto-resolved by `pnpm install`; the
  git-branch-lockfile demo measures BOTH config surfaces two-sided — pnpm 12 ignores
  the npm-style `.npmrc git-branch-lockfile=true` key pnpm 10 honored (the re-resolve
  churns the main lockfile, the not-a-no-op marker) and honors its native
  `pnpm-workspace.yaml gitBranchLockfile: true` (writes `pnpm-lock.<branch>.yaml`,
  main lockfile untouched) — hard-failing only on an internally inconsistent record;
  every check runs BEFORE the JSON is written (a failed demo keeps its repro tree and
  never overwrites the canonical artifact) → `bench/lockfile-merge-bench.json`.

### Tool Comparisons
- `make install-bench`: pnpm (isolated + hoisted) vs bun vs yarn 4 (node-modules + PnP, pinned
  standalone CLI, `YARN_*` env scrubbed, PnP completeness verified through `.pnp.cjs`),
  cold/warm/truly-cold (each tool's store+metadata redirected to fresh dirs, asserted populated),
  tool provenance recorded AND pin-asserted (`pnpmVersion`/`bunVersion` probed from inside the
  scaffold — the pnpm field is the per-scaffold `packageManager` pin the timed installs ran — and
  rejected if they drift from `_pins.mjs`; `yarnVersion` is the pinned CLI),
  at the canonical scales `200:100 1000:200 2000:300` → `bench/install-bench.json`; any other
  scales (and any run's in-progress state) go to gitignored `install-bench.partial.json`, promoted
  on completion only.
- `node scripts/pnpm12-bench.mjs` (canonical `1000:200`, `PNPM12_SAMPLES` 3, `PNPM12_SCALE`,
  `PNPM12_WORK` default `/mnt/fcvm-btrfs/pnpm12-bench` — canonical pins the default btrfs WORK,
  fs geometry recorded; `PNPM_TIP_BIN`+`PNPM_TIP_SOURCE` (sha-leading) required for canonical,
  tip binary sha256'd + asserted distinct from stable; `PNPM12_KEEP=1`, `PNPM12_ALLOW_BUSY=1`):
  **pnpm 12 (the Rust rewrite) vs the pinned JS pnpm 10 vs tip-of-main**, three explicit-binary
  legs (JS CLI via `process.execPath`; 12's `@pnpm/exe` native binary; never PATH/`.bin`;
  the pinned legs are version-asserted untimed and tip's reported version + binary sha256 are
  recorded, sha256 asserted distinct from stable — pnpm 12's launcher DELEGATES to a
  `packageManager` field, so the scaffolds strip it), one identically-generated workspace per
  leg (scale/modules pinned on the CLI, the ambient generator knob env scrubbed, and the
  printed summary's apps/libs/framework/shape/skew asserted; package-identity equivalence
  gate: every leg must lock the IDENTICAL package key set and importer count), rows
  coldResolve/warm/frozen as rotated-order
  medians + trulyCold (fresh store+cache+network, store-populated asserted, lockfile retained
  + frozen) + three UNTIMED verdicts (pnpm12 frozen on the pnpm10 lockfile succeeds
  bytes-unchanged; a drifted manifest fails closed with `ERR_PNPM_OUTDATED_LOCKFILE`; the
  two-sided ignored-builds probe: pnpm 10 flags blocked build scripts and exits 0 where
  pnpm 12 fails closed with `ERR_PNPM_IGNORED_BUILDS`). Every timed row runs
  `--ignore-scripts` + `--config.minimum-release-age=0` (the latter relaxes pnpm 12's
  supply-chain gate, whose trigger depends on registry publish times and is therefore not
  probed). WORK-path safety marker
  + atomic anti-concurrency lock; shared `_verify-install.cjs` completeness after every timed
  install → `bench/pnpm12-bench.json`, writeup in TOOLING.md
  ("[pnpm 12: the Rust Rewrite](TOOLING.md#pnpm-12-the-rust-rewrite)").
- `node scripts/container-install-bench.mjs` (canonical `1000:200`, `CONTAINER_INSTALL_SAMPLES`
  default 5): the **CI-runner install** install-bench's cold column deliberately omits, a FROZEN
  install from the committed lockfile, per tool (pnpm/bun `--frozen-lockfile`, yarn-nm/yarn-PnP
  `--immutable`, `npm ci`), each sample in a fresh podman container (hermetic env,
  `--http-proxy=false`, digest-pinned node image with the pinned toolchain baked in and
  version-asserted at build). Two variants: **freshRunner** (empty caches, real network) and
  **cacheRestored** (per-tool persistent volume, pre-warmed once and ASSERTED populated).
  Discipline: ws/ and cache/ are subdirs of ONE mounted volume (link(2)/FICLONE fail EXDEV across
  separate mounts, so any two-mount geometry would silently force pnpm/bun into their copy
  fallback; pnpm's copy-fallback warning is captured per cell as evidence); lockfiles are
  authored in-container by the pinned tools; the npm tree rewrites `workspace:*`→`*` (npm has no
  workspace: protocol) and its lockfile is asserted to link internal deps locally, not from the
  registry; the fail-closed contract is MEASURED per tool (a drift rung mutates a manifest and
  records the rejection); samples are round-rotated (default 5 = every tool takes every position),
  timed inside the container by GNU time with the copy/verify/hash outside the window, verified by
  the shared `scripts/_verify-install.cjs`, lockfile hash asserted unchanged; non-canonical scale
  or sample count → gitignored `container-install-bench.partial.json` (promoted on completion
  only; a leftover partial refuses a concurrent run) → `bench/container-install-bench.json`.
- Shared install-bench internals: `scripts/_pins.mjs` (the pinned pnpm/bun/yarn versions + the
  digest-pinned node image both install benches import), `scripts/_pm-bench-lib.mjs` (env scrub,
  yarn rc knobs, workspace scaffold, yarn CLI fetch, median, partial→promote record protection,
  load guard), `scripts/_verify-install.cjs` (the ONE completeness verifier: nm walk + PnP
  resolver, require()-able in-container and spawnable as a CLI).
- `node scripts/yarn-rollout-bench.mjs`: yarn 4 vetted on the five wave-rollout rungs
  (self-contained temp scaffolds, pinned CLI, `yarnEnv` scrub + CI detection neutralized:
  major vendor vars stripped AND `CI=false`, which gates ci-info's `isCI` outright, so a CI
  host can't flip the baselines; a signal-killed yarn is a harness fault, never a
  finding): byte-identical lockfile resolves (second resolve against a FRESH global folder,
  asserted populated with package zips; two independent resolves, not a warm-cache
  replay); `--immutable`
  fail-closed on drift and the CI auto-immutable default, each gated on yarn's own YN0028
  marker (exit+hash alone would let a registry outage read as fail-closed) with the rc
  deliberately NOT pinning `enableImmutableInstalls` (a pin would mask the CI default);
  named catalogs (`.yarnrc.yml`) with a 0-manifest repoint; `workspace:` as a catalog value
  (accepted, links local); `yarn pack` baking `workspace:^` AND `catalog:` concrete; the
  cross-tool rung concludes "reads neither pnpm-workspace.yaml nor bun package.json
  catalogs" only on yarn's YN0082 catalog-unresolvable error (any other failure → null).
  The claim string derives clause-by-clause from the measured booleans →
  `bench/yarn-rollout-bench.json`, folded into ROLLOUT.md
  ("[yarn as a Driver](ROLLOUT.md#yarn-as-a-driver)").
- `node scripts/pnp-compat-bench.mjs`: yarn PnP's toolchain-compat cost priced on this
  repo's stack (20:10; turbo/tsgo versions read from the root package.json pins): one tree
  installed under PnP AND node-modules (the CONTROL) by the same pinned yarn; oxlint / tsc
  lib build / turbo focused typecheck / tsgo / `next build` probed through yarn in both,
  with `turbopack.root` pinned in both trees (key validity asserted: a config-key
  rejection in the control fails the bench; each tree's next-build row records
  `configLoadCrash` from the shared `isPnpConfigLoadCrash` signature, and `versions`
  carries the catalog `next` and the node version). A tool failing BOTH trees hard-fails
  the bench (scaffold problem); a
  signal-killed tool is a harness fault, not a finding; tsgo/next probe only after the
  turbo closure build succeeded in that tree (else recorded skipped, not misattributed);
  oxlint's exit-0 is backed by a file-count parity assert across trees (`--format=json`
  `number_of_files`). A tool passing the control and failing PnP is a PnP incompatibility
  (tsgo fails with TS2503 + TS2307, and `next build` crashes while loading next.config on
  node 22.23.3 — the node-version split is measured in rspack-pnp-bench;
  tsc/turbo/oxlint work); the oxlint probe excludes `**/node_modules/**` in both trees (the
  node-modules linker nests a typescript copy under every workspace once the root pins
  typescript@7 and the packages typescript 6); a `yarnTypescriptPatch` two-sided control,
  measured first, installs a typescript-only PnP project under the pinned yarn (must exit 0,
  write `.pnp.cjs`, and resolve typescript at the pin) and under `YARN_PRE_TS7_PATCH_VERSION`
  (4.17.0: must fail in its builtin compat/typescript patch with ENOENT on
  `typescript/lib/_tsc.js`, which the native typescript@7 does not ship — locator, ENOENT, and
  path all required) — the reason for the yarn pin; yarn runs under the bench's own node
  (`process.execPath`); the oxlint file counts must be equal AND positive; ms fields are single
  yarn-exec samples, diagnostic only →
  `bench/pnp-compat-bench.json`, folded into TOOLING.md
  ("[yarn PnP Toolchain Compatibility](TOOLING.md#yarn-pnp-toolchain-compatibility)")
  + OPTIMAL-STACK/LIMITS.
- `node scripts/tsgo-pnp-bench.mjs` (`TSGO_PNP_BIN`=patched tsgo, `TSGO_PNP_WORK` default
  `/mnt/fcvm-btrfs/tsgo-pnp-bench`, `TSGO_PNP_KEEP=1`, `TSGO_PNP_ALLOW_BUSY=1`): closes the
  pnp-compat gap by pricing tsgo's **native PnP support** (upstream
  microsoft/typescript-go#460). Scaffolds an app importing a workspace lib + a leaf npm pkg
  (react, a cache zip) + a peer-dep pkg (react-dom, which Yarn virtualizes under
  `.yarn/__virtual__`), installed at Yarn's PnP defaults (inlined `.pnp.cjs`, no sidecar) and
  under the node-modules linker (CONTROL). Matrix: stock tsgo (repo pin) vs patched tsgo
  (`TSGO_PNP_BIN`, git provenance required for a canonical run and recorded as version + git
  sha/branch, not the binary's path) × PnP vs node-modules, recording
  exit / error-code histogram / program size (unique path-only `--listFiles` lines; diagnostic
  lines are excluded and an unclassifiable line fails the bench); a seeded TS2322 red control
  asserts patched tsgo still type-checks (not skips) under PnP (exit 1 + exactly one TS2322).
  Asserts: stock PnP fails with exit 1 and exactly the app's three TS2307 (one per import),
  patched PnP === control === exit 0 with 0 errors. Every Node-based measured child — yarn
  and the stock checker's node shim, run as `node <shim>` — runs under the bench's own node
  (`process.execPath`, its bin dir asserted to hold that release and leading PATH). `next build`
  under PnP is measured by rspack-pnp-bench (one bench owns that matrix). Without `TSGO_PNP_BIN`
  only the stock column runs → gitignored partial (canonical only on a patched run).
  Self-contained (btrfs work dir, removed on exit unless `TSGO_PNP_KEEP=1`), no worktree →
  `bench/tsgo-pnp-bench.json`, folded into TOOLING.md
  ("[yarn PnP toolchain compatibility](TOOLING.md#yarn-pnp-toolchain-compatibility)").
- `node scripts/rspack-pnp-bench.mjs` (`RSPACK_PNP_WORK` default `/mnt/fcvm-btrfs/rspack-pnp-bench`,
  `RSPACK_PNP_KEEP=1`, `RSPACK_PNP_ALLOW_BUSY=1`): the **fast-Next-bundler-under-PnP** question.
  Turbopack has no PnP resolver (vercel/next.js#42651, declined + locked); rspack added one
  (web-infra-dev/rspack#13047) and Next's `next-rspack` (`withRspack`) carries it through. One Next
  App Router app (next + react + react-dom, react-dom virtualized under `.yarn/__virtual__`), each
  builder invoked the one way it works (turbopack default no-flag, webpack `--webpack`, rspack via
  `withRspack` + no flag), in three asserted groups: PnP on the bench's node (node 22.23.3: all
  three fail with the config-load-crash signature, before a bundler is selected), the SAME
  installed PnP trees on the pinned control node (22.22.0: turbopack **fails** with the
  `next/package.json` resolution error while webpack + rspack build), and node-modules on the
  bench's node (all three build). Which bundler ran is PROVEN from Next's `.next/trace` (the JS webpack compiler emits
  `webpack-compilation`/`seal`/`make` spans; rspack native-Rust emits none, only the outer
  `run-webpack` wrapper; turbopack emits `run-turbopack`), so a silent webpack fallback can't read
  as rspack; a build counts only with a populated `.next` (BUILD_ID + routes/build manifests); PnP
  cells assert no `node_modules`. Every cell runs under an explicit node binary with its dir leading PATH (the bench's
  `process.execPath`, or the control node: `CONTROL_NODE` in `_pins.mjs`, tarball SHA-256-verified
  before extraction, version-asserted; either way the dir leading PATH is asserted to hold that
  same release, `nodeBinDirFor`), and a build with no exit code is a harness fault, never a
  finding. The config-load cells additionally assert no bundler started (no `.next` directory at
  all — recorded per cell as `dotNextPresent` — no banner, no compilation span) and, before the
  control node builds the same tree, that its file inventory (path/size/mtime) is unchanged
  (`treeUnchanged`). Turbopack's
  resolution-failure signature requires both the wording and the `next/package.json` target, and
  the matching line is persisted (`pnpResolveFailureLine`); the compiler proofs are mutually
  exclusive in every cell. Shared identity/env/output helpers, both PnP failure signatures
  (`isPnpConfigLoadCrash`, `isTurbopackPnpResolveFailure`), the node-identity assert, and the
  control-node fetch live in `scripts/_next-bundler-lib.mjs`.
  Self-contained (btrfs work dir, removed unless `RSPACK_PNP_KEEP=1`), env-scrubbed, load-guarded, no
  worktree → `bench/rspack-pnp-bench.json`, folded into TOOLING.md
  ("[yarn PnP toolchain compatibility](TOOLING.md#yarn-pnp-toolchain-compatibility)").
- `node scripts/rspack-turbopack-speed-bench.mjs` (`SPEED_PAGES` 60, `SPEED_COMPONENTS` 30,
  `SPEED_SAMPLES` 3, `SPEED_WORK` default `/mnt/fcvm-btrfs/rspack-speed-bench`, `SPEED_KEEP=1`,
  `SPEED_ALLOW_BUSY=1`): the defensible **Turbopack-vs-rspack-vs-webpack build-SPEED** number the
  one-page compat bench can't give. Generates a non-trivial App Router app (`SPEED_PAGES` routes,
  each importing shared client/server components + a lib util, so the module graph dominates the
  build) and builds it with all three bundlers under the node-modules linker (where all three run),
  COLD (fresh `.next` each) + WARM (no-change rebuild), each the median of `SPEED_SAMPLES`. Same
  trace-based compiler proof + completeness check as the compat bench (shared `_next-bundler-lib`);
  all three build the identical app, so it's bundler speed not app difference. Records
  cold/warm medians + samples + the cold ranking/ratios. Non-canonical knobs → gitignored partial.
  Core-bound, load-guarded, self-contained (btrfs work dir, removed unless `SPEED_KEEP=1`), no
  worktree → `bench/rspack-turbopack-speed-bench.json`, folded into TOOLING.md
  ("[Build: Next vs Vite](TOOLING.md#build-next-vs-vite)", the Build speed paragraph).
- `node scripts/fleet-flow-bench.mjs` (`FLEET_FLOW_APPS`/`FLEET_FLOW_WORK`/`FLEET_FLOW_KEEP=1`/
  `FLEET_FLOW_ALLOW_BUSY=1`, `FLOW_BIN`+`FLOW_SOURCE` as in tsgo-scale-bench): **Flow on the
  fleet shape** — mirrors a generated fleet tree module-for-module in Flow's dialect (876,440
  `// @flow` files derived from the on-disk manifests, so every edge incl. the bun#36386 rename
  carries over; typed compositions, no JSX; `module.name_mapper`, no install) and runs the
  optimal-gate scenario under Flow: gates (exact `flow ls` count; seeded-error control), batch
  check + batch breaking rev (every app red asserted), then the SERVER rows (`start --wait`
  init, no-change status, one-edit recheck, and the incremental breaking rev — edit-to-red for
  the whole fleet), all parsed via `--json` (the Rust port's text summary differs from
  OCaml-era phrasing) with RSS from a detached shell sampler (an in-process timer never fires
  under spawnSync). Canonical only at 30000 with default WORK → `bench/fleet-flow-bench.json`;
  the 192-core companion (WORK overridden) is committed as `bench/fleet-flow-bench.pbox.json`.
  Writeup in TYPECHECKERS.md ("Flow on the Fleet Shape").
- `node scripts/yarn-fleet-bench.mjs fleet[:<apps>]` (`TSGO_PNP_BIN`=native-PnP tsgo build,
  provenance recorded; `YARN_FLEET_ALLOW_BUSY=1`): **yarn 4 at fleet scale** — the fleet tree
  with the fleet gate's exact devDependency set (`--tsgo-task`; turbo/typescript/oxlint —
  typescript@7 IS the native checker), decatalogged, installed by the pinned standalone yarn CLI under BOTH
  linkers (trulyCold = no lockfile + fresh asserted-populated `YARN_GLOBAL_FOLDER` + network,
  then warm; `.pnp.cjs` bytes vs full node_modules descendant count), then the whole-program
  gate THROUGH PnP with the patched tsgo (untimed warmup, timed clean + GNU-time RSS, breaking
  foundation rev asserted `appsWithErrors === APPS` + TS2554) behind a stock-native-tsc-through-
  `yarn tsc` control that must fail unresolved (a signal/ENOBUFS death is a harness fault,
  never the expected red). Full generator-summary knob assert (an ambient env override can't
  fake a fleet record); fail-closed cleanup; restore-on-exit incl. the revved foundation.
  Destructive → linked git worktree only. Canonical only at 30000 with `TSGO_PNP_BIN` →
  `bench/yarn-fleet-bench.json`; writeup in TOOLING.md ("yarn 4 at fleet scale").
- `node scripts/sliced-gate-bench.mjs fleet[:<apps>]` (`SLICE_KS` default "2 4 8 16 32",
  `SLICE_ALLOW_BUSY=1`): the **sliced-closure gate** — K concurrent tsgo programs, each all
  lib source + 1/K of the apps (exact `files` lists: include-glob matching is
  O(patterns×files) and would bias the sweep; find prunes node_modules/.next since `files`
  bypasses `exclude`), between the one-program gate (786% CPU on 64 cores / 1,416% on 192,
  its own K=1 reference) and the per-package pipeline (30,000× lib re-parse). Whole-program
  reference
  first (blast-radius asserted: every app red + TS2554), then the K sweep (children are
  process-group leaders, killed on signals and every exit path; GNU-time CPU/RSS parse is fail-closed;
  Go-runtime env scrubbed; persisted per K), then at the best K the breaking-rev UNION
  CHECK: distinct error locations across slices must equal the reference set exactly.
  Destructive → linked worktree only. Canonical at 30000 + the default K set →
  `bench/sliced-gate-bench.json`; the 192-core companion is `.pbox.json`. Writeup in
  FLEET.md ("The Sliced Gate").
- `node scripts/vite-task-bench.mjs` (`VITE_TASK_SCALES` default `"300:100 1000:200"`,
  `VP_SAMPLES` 3, `VITE_TASK_ALLOW_BUSY=1`): **Vite Task (Vite+ `vp run`) vs Turborepo**
  on the identical dep-free `typecheck:tsgo` task set (derived per-package
  tsconfig.tsgo.json: incremental off (Vite Task refuses to cache a task that writes a
  file it read), rootDir widened, `@demo/*`→lib-source paths; turbo.json `dependsOn: []`
  patch, with root package.json and turbo.json bak'd/restored and the derived tsconfigs
  gitignored scratch; the test-axis isolation pattern). Whole-repo + focused,
  cold (single sample, after an untimed turbo `--dry=json` warmup) + warm (median of
  VP_SAMPLES, all-cached AND same-task-set asserted from each runner's own summary),
  runner order alternating per scale, env scrubbed then pinned per runner (turbo
  CI-absent; vp CI=true + closed stdin, since it prompts and hangs a pipe otherwise), vp
  `--parallel` (flat, matching the dep-free semantics turbo gets from dependsOn []),
  concurrency = cores on both. Rungs: the gitignore contrast (turbo under
  enterSourceVisible; vp on the plain gitignored tree, `git check-ignore`-probed,
  all-cached warm asserted, since its fs-traced cache is gitignore-blind); edit-invalidation
  (both caches re-warmed and asserted, one lib src edit → vp recomputes exactly the
  tasks that read the file, turbo recomputes 1, a consequence of the dep-free shape,
  framed as such); the self-mutating boundary (`next build`: turbo caches via declared
  outputs, vp refuses, with the per-task verdict from the app's own `--last-details` entry,
  exit-gated; a fully-refused run prints no X/Y summary, parsed accordingly); the test
  axis (`turbo run test` vs `vp run -r test`). benchOutput persist/promote (progress
  survives a late fail; canonical promote cleans the partial). Destructive (regenerates
  the tree, patches package.json/turbo.json) → linked git worktree only →
  `bench/vite-task-bench.json`, writeup in TOOLING.md
  ("[Vite+ (`vp`): Task Runner and Tool Layer](TOOLING.md#vite-vp-task-runner-and-tool-layer)")
  + LIMITS §2.
- `node scripts/vite-plus-tools-bench.mjs` (`TOOLS_SAMPLES` 3, `VITE_TOOLS_ALLOW_BUSY=1`):
  the **Vite+ tool layer** on self-contained temp scaffolds (non-destructive, no
  worktree). CHECK: one-pass `vp check --no-fmt` (typeAware+typeCheck) vs the SAME
  pinned engines standalone (`oxlint --type-aware --type-check`; pins asserted against
  the installed vite-plus's own dependencies) vs this repo's gate shape (oxlint + one
  whole-program tsgo, labeled a different type-check model), on a source-only corpus
  (`@demo/*`→src paths, lib tsconfigs check-only, since vp check's type-aware pass lints
  every file in the type program and built dist would pollute the corpus), file counts
  exactly asserted (vp counts the root vite.config.ts too, +1), positive control per
  engine (a seeded type error must be flagged), tsgo program completeness via an untimed
  `--listFiles` pass. BUILD: `vp build` vs `vite build` on one generated Vite app
  (40:24), dist hashed for an identity verdict (recorded, not asserted), the bundled
  vite resolved from INSIDE vite-plus-core (realpath), plus the task-cached build row
  (`vp run --cache build` cold/repeat; an input-modification refusal is the recorded
  outcome, since vite build hits the same tracer boundary as next build) →
  `bench/vite-plus-tools-bench.json`, folded into TOOLING.md + OPTIMAL-STACK.md.
- `make build-bench`: full Next vs Vite build at `APPS`/`LIBS` → `bench/build-bench.json`.
- `node scripts/typecheck-bench.mjs <N>`: tsc vs tsgo on one N-module program;
  `TC_SAMPLES` timed runs, median reported → `bench/typecheck-bench.json`.
- `node scripts/tsgo-scale-table-bench.mjs` (`TSGO_TABLE_SCALES` default
  `"200:100 1000:200 2000:300 4000:300"`, `TSGO_TABLE_SAMPLES` 3, `MODULES` 16,
  `TSGO_TABLE_ALLOW_BUSY=1`): the **tsgo column for the README scaling table**. The README
  "Results" table's typecheck column is turbo-orchestrated tsc (per-package `tsc --noEmit`
  behind a tsc `^build`); this measures the recommended checker on the SAME trees — one
  `tsgo --noEmit -p tsconfig.whole.json` over the whole workspace from source
  (`@demo/*`→`packages/*/src`, the `optimal-gate-bench.mjs` model), swept over the same four
  scale points. tsgo keeps no incremental cache, so cold is steady state (no warm row);
  methodology matches the tsc column (OS-cached files, warmup discarded, no drop_caches).
  Per scale: median of `TSGO_TABLE_SAMPLES` cold runs + peak RSS (VmHWM via
  `/usr/bin/time -v`). Gated: a valid tree must typecheck green (0 errors); an untimed
  `--listFiles` completeness gate asserts tsgo loaded EVERY on-disk workspace source file
  (exact set, not a floor) so a vacuous/partial include can't record a false number;
  signal-killed tsgo hard-fails as a harness fault. Destructive (regenerates the tree,
  `pnpm install`, writes `tsconfig.whole.json`) → refuses outside a git worktree; core-bound
  → refuses on a loaded box unless `TSGO_TABLE_ALLOW_BUSY=1`; canonical only at the default
  scales+samples+modules, else → gitignored `tsgo-scale-table.partial.json` →
  `bench/tsgo-scale-table.json`, the README table's `tsgo whole` column.
- `node scripts/tsgo-scale-bench.mjs` (`TSGO_SCALE_POINTS` default `"10000 100000 250000
  500000 1000000"`, `TSGO_SCALE_SAMPLES` 3, `TSGO_SCALE_LAYERS` 100, `TSC_ANCHOR_MAX`
  100000, `TSGO_SCALE_WORK` default `/mnt/fcvm-btrfs/tsgo-scale-bench`,
  `TSGO_SCALE_ALLOW_BUSY=1`, `TSGO_SCALE_KEEP=1`): **checker behavior at a million
  files**, tsgo (directly-resolved native binary) vs tsc (64GB node heap, anchor points
  ≤100k, a cost cutoff, marked skipped-not-died per point) vs Flow (canonically a build of
  flow main @ cdb4f637 with the wedge fixes via `FLOW_BIN`+`FLOW_SOURCE`, provenance
  recorded in versions.flow; released 0.321 wedges at 500k, see the evidence file;
  else work-dir flow-bin install, version-asserted; full sweep) on a generated layered fixed-depth corpus
  (module i in layer i%LAYERS imports ≤3 from the previous layer; width grows, depth
  doesn't; a depth-growing chain stack-overflows tsc's incremental propagation at ~5k
  modules, reproduced + recorded as chainShapeNote; Flow corpus mirrors module-for-module
  in Flow's dialect). Six rows per checker (cold = sudo drop_caches per sample, flow
  server stopped BEFORE the drop; full = post-warmup; incrNoChange; incrOneEdit =
  mid-corpus private-const edit per sample, restored; plus the red paths:
  fullWithLeafErrors = three seeded top-layer-leaf errors, run must go red with the exact
  error count; incrOneEditError = edit→red with per-sample untimed re-green so it
  times error discovery, never diagnostic replay), each behind untimed gates (seeded
  type error must go red; exact program size via --listFiles / `flow ls`). Entry costs
  recorded symmetrically (ts incrPrimeMs, flow serverInitMs); flow's batch rows are
  end-to-end `flow check` through its spawned server (RSS = cwd-filtered process-tree
  VmHWM sum; client CPU% not recorded), incr rows against the live server
  (force-recheck+status window); mechanicNote labels the server-vs-relaunch asymmetry.
  Crash signals (KILL/SEGV/ABRT/BUS) anywhere incl. the gates = recorded capacity
  outcome for that checker, which stops sweeping while the others continue (tsc/flow
  failures are isolated per point; only the subject tsgo hard-fails the bench; flow's
  two mechanics die separately: a server-row wedge skips only the server rows onward
  and the one-shot batch rows keep sweeping to 1M);
  INT/TERM/HUP = hard-fail "interrupted, not a measurement"; 1h timeout on the
  /usr/bin/time-wrapped rows = timedOut outcome with straggler kill (spawnSync times
  out /usr/bin/time, not the checker under it; flow's server ops time out on their own
  spawnSync paths). GNU-time wall parsed from the Elapsed line's LAST token (the
  label contains colons, the documented gotcha). Incremental corpus growth with
  state-marker reconciliation, atomic pidfile lock (cleanup runs only in the process
  that owns it), per-point partial persistence, fail() throws (so seed/edit restores
  unwind), canonical gating on the shape knobs (POINTS/SAMPLES/LAYERS/ANCHOR/WORK) →
  `bench/tsgo-scale-bench.json`, writeup in TYPECHECKERS.md ("Behavior at a
  Million Files"); crash evidence for released-0.321's 500k wedge (three occurrences in
  five sweeps; the recorded bench outcome archived) in
  `bench/flow-0321-wedge-evidence.md`, with the directed reproduce-and-verify harness
  `scripts/flow-wedge-retest.mjs` → `bench/flow-wedge-retest.json` (released 0.321
  wedges under overlapping-edit pressure at cycle 13; flow main with the upstream fixes
  survives 20 cycles, ~6× faster rechecks). Self-contained, non-destructive (corpora +
  flow-bin under WORK, removed on exit unless `TSGO_SCALE_KEEP=1`); core-bound +
  drop_caches ⇒ run on a quiet box with root.
- `node scripts/lsp-scale-bench.mjs` (`LSP_SCALE_POINTS` default `"10000 100000 250000 500000
  1000000"`, `LSP_SCALE_SAMPLES` 3, `LSP_COLD_SAMPLES` 2, `LSP_SCALE_LAYERS` 100, tsserver/tsc-watch anchor
  ≤100k, `LSP_SCALE_WORK` default `/mnt/fcvm-btrfs/lsp-scale-bench`,
  `LSP_SCALE_ALLOW_BUSY=1`, `LSP_SCALE_KEEP=1`): **the daemons at a million files**,
  tsgo-scale-bench's mechanic-matched companion: tsgo `--lsp` (JSON-RPC, PULL
  diagnostics) vs tsserver (its own protocol, anchored) vs `tsgo --watch` vs
  `tsc --watch` on the same layered fixed-depth corpus. Per point: cold open (spawn →
  init → didOpen → definition resolving to the EXACT imported module's file, N samples,
  fresh server each), first diagnostic pull, warm def/hover, the asserted
  squiggle transitions (the load-bearing measurement: didChange to a seeded TS2322 must
  pull red, timed errorAppearsMs; restore must pull clean, errorClearsMs; a server that
  ignores didChange or replays a stale report cannot pass), valid-edit didChange→pull, and the
  watch drivers' first-build + one-edit re-check with banner-count reconciliation at
  teardown (a double-recompile can't fake a fast recheck). Gates: exact --listFiles
  program size per checker; seeded-error positive control per server (tsgo: in-buffer overlay; tsserver:
  on-disk seed, restored);
  tsserver projectInfo file-count assert (session-level program proof); tsgo pushed
  TS5xxx config codes fail the pull. Diagnostic gates count ERROR severity only (the
  LSP also serves hints batch --noEmit never emits). Completion is probed LAST with
  its timeout recorded as the PROBE's outcome (tsgo LSP completion returns the
  full exported-symbol space and grows superlinearly (301k items in 51s at 100k, past
  the 120s ceiling from 250k up) while tsserver returns a bounded ~1k-entry set in
  17–20ms; different set sizes, reported with counts, not scored; teardown follows immediately so a grinding completion pollutes no
  row); capacity outcomes only from crash signals or load-bearing (1h) timeouts;
  plain exits/protocol errors hard-fail with the output tail. Per-driver failure
  isolation per point; persist/promote partial protection; RSS via continuous
  sampler. Self-contained (corpus under WORK, removed on exit unless KEEP=1),
  load-guarded → `bench/lsp-scale-bench.json`, folded into TYPECHECKERS.md
  ("[The daemons and codegen](TYPECHECKERS.md#the-daemons-and-codegen)").
- `node scripts/relay-codegen-bench.mjs` (`RELAY_COMPONENTS` default 10000 canonical,
  `RELAY_SAMPLES` 3, `RELAY_TYPES` 100, `FLOW_BIN`/`FLOW_SOURCE` as in tsgo-scale-bench,
  `RELAY_WORK`, `RELAY_KEEP=1`, `RELAY_ALLOW_BUSY=1`, `RELAY_FLEET_COMPONENTS` default 30000
  canonical): **codegen in front of the
  checkers**, relay-compiler (Rust, pinned 21.0.1) over the same 10k-component tree in
  BOTH dialects (language typescript/flow, shared 100-type schema; every component
  imports and uses its query's generated $data type), then tsgo --noEmit over the TS
  tree and flow over the flow tree, components + artifacts as one program. Rows:
  codegenCold / codegenNoChange (a one-shot rerun with artifacts present costs the
  same as cold, since it re-extracts and re-validates every document) / check. Gates: exact artifact count; a schema-invalid query must fail codegen; a type
  misuse of a generated $data type must fail each checker (template-drift-proofed
  seed). Findings recorded in-JSON: the checker is not the pipeline bottleneck (~2.9s
  codegen vs 0.9–1.7s check), and relay 21's flow artifacts need
  `experimental.deprecated_variance_sigils.excludes` on current Flow (flowConfigNote;
  a FLOW_BIN that can't parse the artifacts becomes a recorded compat outcome with a
  released-flow fallback, never a silent hard-fail). Plus the **freshness gate** (a
  throwaway git repo over the TS tree with artifacts tracked: timed codegen +
  `git status --porcelain -- src/__generated__`, byte-stability asserted on the no-change
  pass, a drift control that must go dirty, re-green asserted) and the **fleet anchor**
  (`RELAY_FLEET_COMPONENTS`, one-sample cold + no-change freshness pass at 30k components).
  GNU-time wall from the Elapsed
  line's last token. Self-contained under RELAY_WORK (removed on exit unless `RELAY_KEEP=1`),
  load-guarded → `bench/relay-codegen-bench.json`, writeup in TYPECHECKERS.md
  ("Codegen in Front of the Checkers").
- `node scripts/lint-bench.mjs` (`LINT_FILES`/`LINT_SAMPLES`, `LINT_ALLOW_BUSY=1`): ESLint vs
  oxlint on one generated corpus (default 800 `.ts`/`.tsx` files), matched so the number is engine
  speed not coverage breadth. oxlint runs STANDALONE at its full native capability (all plugins +
  all categories; `--type-aware` via `oxlint-tsgolint` for the type-aware row); ESLint is pointed
  at oxlint's OWN rule set: `eslint-plugin-oxlint`'s coverage map is INVERTED to enable in ESLint
  the rules it can run (registered plugin, non-type-checked), so ESLint runs a STRICT SUBSET (530
  rules) of oxlint's coverage while oxlint itself actively ran 598; recorded, conservative since ESLint
  does no MORE work (the two counts aren't a 1:1 tally across the tools' separate rule namespaces, so
  the claim is "subset", not "598 > 530"). Numbers are wall-clock on a many-core box where oxlint is multithreaded and ESLint is
  single-process (ratio scales with cores); the type-aware row is mostly the tsgo-vs-tsc substrate
  (both build a TS program; oxlint via tsgolint, ESLint via tsc), cross-ref TYPECHECKERS.md. Three
  passes: syntactic (ESLint noCache/cache vs oxlint single run), type-aware (ts-eslint type-checked
  vs `oxlint --type-aware`), layered (`eslint-plugin-oxlint` residual). A like-for-like parity FIXTURE
  (five curated rules) hard-fails unless BOTH flag exactly that set; the syntactic and type-aware passes
  additionally hard-fail unless their seeded rules (no-var/eqeqeq; no-floating-promises) appear with
  no fatal diagnostics, and EVERY timed run (incl. layered, whose residual may legitimately be 0)
  hard-fails unless it exited with a lint code (0/1) and linted all `FILES` files, so a
  misconfigured/no-op/partial run can't read as a fast number. Self-contained (OS temp dir, no worktree), load-guarded, versions
  recorded → `bench/lint-bench.json`, writeup in TOOLING.md
  ("[Lint: ESLint vs oxlint](TOOLING.md#lint-eslint-vs-oxlint)"); folded into
  the README tool-comparison chart.
- `node scripts/perf-matrix.mjs --apps <n> --libs <n>`: how `workspace:` spec form
  and node-linker choice move install time / footprint (pnpm version recorded per
  variant, pin-asserted) → `bench/perf-matrix.json`.
- `node scripts/turbopack-bench.mjs`: `next build` vs `next build --turbopack` on
  Next 16 (identical output size + same bundler) → `bench/turbopack-bench.json`.
- `node scripts/fs-bench.mjs <apps>:<libs>` (default `300:100`):
  `package-import-method` on a CoW filesystem (btrfs reflink) vs hardlink (ext4):
  relink time + exclusive disk (pnpm version recorded, pin-asserted) →
  `bench/fs-bench.json`.
- `node scripts/fs-iops-bench.mjs` (`FS_TARGETS="label:root ..."`, default the home
  directory vs `/mnt/fcvm-btrfs`): the device layer under fs-bench: 4K random read/write
  IOPS + p99 at `O_DIRECT` (no page cache) and a small-file burst (buffered create-only
  vs per-file `fsync`), per mount with fstype/device. Shows the btrfs RAID0 over the local
  NVMe disks faster in every access pattern (~49× the random-read IOPS and ~17× the
  per-file-fsync throughput of the ext4 root volume, a gp3 EBS volume) while a buffered
  create burst is within ~1.5× (page-cache-bound, like fs-bench's relink). Asserts engine/qd parity across targets (else marks
  `likeForLike:false`, omits ratios); refuses on a loaded box (`FS_IOPS_ALLOW_BUSY=1`)
  → `bench/fs-iops-bench.json`, folded into OPTIMIZATIONS.md §1.2.1. Requires `fio` +
  `findmnt`; self-contained, cleans up on exit.

### Turbopack Graph Gym
One large app instead of many small ones: the shape of vercel/next.js#98043, whose
Turbopack module graph phase keeps a few cores busy whatever the core count. Results and
method: TURBOPACK-GRAPH.md. `GYM_ROOT` (required) is a scratch directory for the next.js
clone, one cargo target per binding, the binding store, the apps and run outputs; CPU and
named locks live in `GYM_LOCKS` (default `/tmp/turbopack-gym-locks`, one per machine); raw
run and A/B logs go to `bench/raw/turbopack-gym/` (gitignored; `GYM_RESULTS` overrides).
- `scripts/monolith-gen.mjs` (`make monolith`): one standalone App Router app; defaults:
  2,071 routes (`--routes 2070` plus the root page: 1,709 pages, 362 route handlers), 192
  section layouts, 16,068 TypeScript files in feature folders, a UI kit and a util layer
  behind `export *` barrels, `'use client'` boundaries, zipf cross-feature imports.
  Deterministic per `--seed`; `monolith.json` records the counts, options and a generator
  signature that `--clean` requires before deleting a directory. `next.config` reads
  `MONOLITH_DIST_DIR`, `MONOLITH_BUILD_ID`, `MONOLITH_TP_FS_CACHE`.
- `scripts/vizdash-gen.mjs` (`make vizdash`): the same scale as a data-visualization app
  whose code is hand-written and whose graph includes real npm packages. `vizdash/template/`
  holds the app shell, a seeded query engine (`src/data`: series, breakdowns, matrices,
  flows, cohorts, distributions and entity rows, deterministic per dashboard, scope and
  zod-parsed URL filters) and a viz library (`src/viz`: charts on recharts, visx, d3 and
  ECharts, TanStack Table tables, KPI cards, a URL filter bar, widgets, insights) behind
  barrels. `vizdash/catalog.mjs` defines 9 product areas, each with its metrics,
  dimensions, entities and 7 dashboard archetypes; the generator instantiates every
  archetype once per scope (e.g. region x segment) as a feature folder of 10 modules
  (`spec`, `queries`, `insights`, `Kpis`, `Charts`, `'use client'` `columns`/`Table`/
  `Filters`, `Dashboard`, `index`) plus its page, a drill-down page (14%) and a CSV/JSON
  export route handler (26%). Defaults: 1,430 dashboards, 2,069 routes (1,706 pages, 363
  route handlers), 16,525 TypeScript files; `--dashboards 228` gives 401 routes.
  Dependencies are pinned exactly (`PINS` in the generator) and installed from
  `vizdash/pnpm-lock.yaml` with `--frozen-lockfile`: change both together (`--next` only
  accepts the pinned release). Its `monolith.json` adds the dependency versions;
  `next.config` reads the same `MONOLITH_*`. `scripts/vizdash-selftest.mjs --app <installed
  app>` checks the generator (determinism, refusals, dimension retargeting) and the app's
  data engine, insights and search page (loaded through a transpiling loader), and
  pins its browser-only fixes at the source.
- `scripts/apiapp-gen.mjs`: one App Router app shaped like an API-heavy product app, whose
  compile time is in writing entrypoints and emitting rather than in the module graph.
  Defaults are measured from one production app: 1,385 routes (77% route handlers, 23
  section layouts) plus the root page, 12,900 modules with a lognormal size (median 144
  lines, p90 614) plus 44 catalog modules of about 11,000 lines, 13% `'use client'`,
  lognormal import counts (route handler median 8, page 5, library module 4). Static imports
  point down the module index (a DAG whose low end is a shared core); 391 draws of an
  `import()` site near the top of the library (371 modules making 1,172 calls) load from a
  pool of 437 targets (399 used), mostly small core modules, so lazy loading forms cycles.
  Catalogs, `import()` sites and targets, and jobs scale with `--modules` unless given.
  `--lazy-feature-pct` makes that share of the targets "feature" modules in the upper half
  with many extra imports from anywhere below them. A server module's entry runs its
  functions and its static dependencies' entries once per process and loads its
  `import()` targets without calling them, so nothing is tree-shaken and a full build's
  prerender finishes. A job registry loads 87 jobs with `import()`;
  `--babel-pct` files carry a pragma that a content-gated `babel-loader` rule matches. The
  `next.config` turns on React Compiler, browser and server source maps, standalone output
  and nested async chunking (each takes `on` or `off`, e.g. `--server-source-maps off`) and
  reads the same `MONOLITH_*`.
  Deterministic per `--seed`; `monolith.json` records counts (`lazy`: the `import()` site
  modules, calls and distinct targets made) and options, and is written first, so `--clean`
  replaces a run that stopped part way. Options take `--name value` or `APIAPP_<NAME>`
  (`APIAPP_CLEAN=1` for `--clean`); an unknown or repeated option is refused.
- `scripts/turbopack-gym/`: patch Turbopack, build the native binding, measure.
  - `setup.mjs` (`make gym-setup`): clone next.js, check `gym/base` is the tag's commit,
    build the base binding through `build.mjs` and a frame-pointer one, (re)generate and
    install the `monolith` and 401-route `quick` apps and their vizdash counterparts
    `vizdash` and `vizdash-quick` whenever their tree differs from the generator's; `--host` sets up the apps and ships the base binding to another machine. `--tag <release>` builds another Next.js release (the apps install that version; `build.mjs` passes the cargo features that release's `next-napi-bindings` declares) and `--apps monolith,quick` limits the apps, since vizdash's lockfile pins one release.
  - Bindings (`bindings.mjs`): an immutable store, `bindings/.store/<module hash>/`
    (module, `candidate.diff` against `gym/base` including untracked files,
    `source.json`), and `bindings/<name>` a symlink flipped by `rename()`; a run resolves a
    name once and re-hashes the module against its store id.
  - `bench.mjs`: one cold `next build --experimental-build-mode=compile` in a
    `systemd-run --scope` pinned to a CPU set (memory on its NUMA nodes): phase durations
    and offsets from `.next/trace-build`, cores and kernel share per phase from the scope's
    `cpu.stat` (sampled by a separate python3 process; a gap over 3 s fails the run), an
    output fingerprint (normalized contents of every emitted file; one- and two-character
    words are normalized everywhere, so a change confined to them is not detected; plus the
    exact hash; a symlink is hashed by its target path; an output of 4,000 or more entries
    is hashed by up to 16 `fingerprint-worker.mjs` processes pinned to the build's CPUs with
    `taskset`), the app tree hash with installed next/react/@next/swc versions, binding
    provenance (source head, diff hash, module hash), machine fields (instance
    type from EC2 metadata; a hashed boot id kept out of records). `GYM_TASK_STATS=1` has
    Turbopack write its per-function task counts (cache hits, misses, executions) for the
    build to `task-stats.json` in the run directory, on a release that counts executions
    (v16.6.0-canary.1 does); the counters cost time, so `run.json` records `taskStats: true`
    and such a build is compared only with others like it.
  - `ab.mjs`: A and B concurrently on a lane pair (two CPU lists, equal, disjoint, online,
    one NUMA node each); lanes swap every rep and launch order every two reps; both sides
    are hashed before either launches; verdict on the geometric mean over reps below
    1 − 0.06, sign-consistent per swapped pair, guard on `run-turbopack`, same fingerprint.
    Exit 0 win, 1 no win, 2 error.
  - `build.mjs` (candidate binding from a next.js worktree; patches applied once, at
    creation; cargo as a killable process group), `climb.mjs` (`make gym-climb`: the
    candidate queue in `bench/turbopack-gym/candidates/`, winners folded into branch
    `gym/incumbent`, one climb per machine; a candidate whose JSON lists `requires`, the
    candidates its patch is written on, is evaluated after them and stays pending until they
    are in the incumbent; `"climb": false` marks a candidate the climb skips, one compared with
    the stack by `drift.mjs` instead, such as upstream's u1, which replaces 22's runner), `scaling.mjs` (`make gym-scaling`: lane sizes
    one build at a time holding the box, bindings interleaved, a completion manifest in
    `sweeps.jsonl`), `profile.mjs` (`perf` on-CPU and `sched_switch` on the profiled CPUs,
    phase `--time` windows), `warm-profile.mjs` (the same for one warm build: a cold seed
    build, its reflink snapshot restored, `drift.mjs`'s edit of N modules, then the build
    under `perf`; `perf-attrib.py` turns `perf script` output into CPU-seconds, wall span
    and cores busy per analysis, per turbo-tasks function and per serial stretch), `canary-record.mjs` (a record of
    drift sweeps taken on another release than v16.4.0, where `record.mjs`'s binding checks do
    not apply: it runs on the box that measured, refuses sweeps of more than one boot or app
    tree, and reads each binding's patch list from `bench/turbopack-gym/canary-bindings.json`, which
    also pins the source diff hash each list was measured as: a run of another source is refused),
    `show.mjs` (a run's CPU timeline), `depth.mjs` (longest import
    chain).
  - `drift.mjs`: the persistent build cache against source drift (the second observation
    of #98043). Edits its own app copy (`--app`, never `monolith`/`quick`; generate one
    under `$GYM_ROOT/apps` and `pnpm install --ignore-workspace` it), journaled so an
    interrupted sweep restores the tree. Per binding, the pristine tree is built cold into
    the fixed distDir `.next-drift` and that directory snapshotted (reflink); then per N in
    `--points`, N feature modules are edited (`--edit label`: one string literal each;
    `import`: that plus one new import edge each) and every binding builds **warm** (the
    snapshot restored), **cold** (fresh distDir, cache on) and **off** (cache off), rotated
    per point, one build at a time under the CPU locks. Every build sets
    `TURBO_ENGINE_IGNORE_DIRTY=1`: a patched binding is built from a dirty next.js tree,
    and Turbopack otherwise writes such a build's cache to a directory it deletes on the
    next build (no warm build ever). Checks: warm output = cold output per binding, equal
    outputs across bindings, an edit changes the output, the unchanged tree's warm build
    skips the module graph, no build logs the cache as disabled. Raw runs in
    `drift.jsonl`, completed sweeps in `drift-sweeps.jsonl`; `drift.mjs record` writes
    `bench/turbopack-graph-drift.json` (the latest sweep per edit, or `--sweep a,b`).
    `--resume` continues the newest unfinished sweep with the same plan on the same
    instance type (plans in `drift-plans.jsonl`): points already done are skipped, the
    seeds are rebuilt and must match the first attempt's outputs, and each point's runs
    are taken from the attempt that finished it. For a spot machine that can be reclaimed
    mid-sweep, put `GYM_RESULTS` and `GYM_RUNS` (run directories) on a volume that outlives
    it; the record states how many boots the sweep took.
    `--page-workers match` (also on `bench.mjs`) sizes Next.js's page-data worker pool to
    the build's CPUs (`CIRCLE_NODE_TOTAL`) instead of every CPU of the machine; the setting
    changes the output fingerprint, so a record states it and refuses mixed sweeps.
    Write-up: `bench/turbopack-gym/cache-drift.md`.
  - `route-stats.mjs`: Next.js's route bundle stats step (`writeRouteBundleStats`) alone, on
    one build's output, for a JavaScript candidate: `route-bundle-stats.ts` as of v16.4.0
    (`bench/turbopack-gym/sources/`, byte for byte) against it with `--patch`, both
    transpiled with the app's TypeScript and loaded in place of the app's
    `next/dist/build/route-bundle-stats.js`; fresh node process per run on one CPU, sides
    alternating; every run's stats file must equal the first and base's the build's own.
    Its record is read by `report.mjs` (`rs.*` keys). It needs a kept build output
    (`bench.mjs --keep`).
  - `next-ab.mjs`: whole builds for a candidate outside the native binding. With `--patch`,
    both sides load Next.js sources as of v16.4.0 (`bench/turbopack-gym/sources/`) in place
    of the app's `next/dist` files, base as they are and the candidate with the patch,
    through a preload (`next-overlay.cjs`, set in `NODE_OPTIONS`; each build counts the
    processes that loaded a replacement). With `--candidate-node`, the candidate side builds
    with another node binary (`bench.mjs --node`, which records the binary's version and
    hash). Builds run one at a time on `--cpus`, sides rotating; `cold` builds start from an
    empty dist directory, `warm` from the side's own seed (reflink copy). Every build of a
    side must give one output fingerprint, and the candidate's must equal base's, or with
    `--reference-env` the fingerprint of base given those variables (a candidate that
    changes a config default, which is part of the output).
  - Locks: every run, A/B, build, profile and sweep holds fcntl locks on the CPUs it uses
    (`withCpus`), taken by a python3 helper that the kernel releases when its owner exits
    or is killed. SIGINT/SIGTERM set an abort flag that stops in-flight builds and lets
    every `finally` run.
  - `--host <name>` runs setup, A/B, scaling and record on a machine from the gitignored
    `scripts/turbopack-gym/hosts.local.json`; bindings are built here and shipped as store
    entries, unless the entry says `buildsBindings: true`: then `setup.mjs --host` runs the
    whole setup there and `build.mjs --host` builds a candidate there (a host of another
    architecture, or a controller that does not build). How the gym reaches a host is the
    entry's: ssh, rsync and scp with `key`, `user` and `sshOptions` (`-o` option pairs), or
    a `transport` executable that implements `run`, `push` and `pull` its own way
    (`hosts.mjs`, `remoteArgv`). `instanceType` names a machine outside EC2 in its records
    (`GYM_INSTANCE_TYPE`; on EC2 the metadata service names it).
  - Apps other than the generated ones are named in the gitignored
    `scripts/turbopack-gym/apps.local.json` (`lib.mjs`, `localApps`): each entry gives the
    installed app's `path`, the variable its `next.config` reads for `distDir`
    (`distDirEnv`), and the `env` and `passEnv` its build needs (none may set a variable the
    gym sets, and a name may not be a generated app's). A caller's `NODE_OPTIONS` adds to the
    app's. `exclusive: true` marks an app whose build keeps state in its own tree (a lock
    file, generated sources): its builds take a named lock so two never overlap, and `ab.mjs`
    refuses it. `GYM_APPS_FILE` names another file. `bench.mjs`, `ab.mjs`, `profile.mjs` and
    `next-ab.mjs` take such an app by name with `--app`, and its runs carry `localApp: true`;
    `record.mjs`, `canary-record.mjs`, `drift.mjs` and `next-ab.mjs --out` refuse one, so a
    record of record names only generated apps and nothing about a machine's own apps enters
    the repository.
  - Dedicated boxes: every published number comes from a machine running nothing else (a
    `machine.sharedBox: false` record); a shared dev box is for building and testing only.
    The workflow on such a box:
    - `hosts.mjs`'s `sync(host, [bindings])` copies the gym scripts, `bench/turbopack-gym/`
      (patches and `bindings.json`) and the named bindings' store entries.
    - Launch the sweep or A/B detached on the box (`nohup setsid`), so a dropped ssh does not
      kill it, and copy its logs back periodically.
    - Run `record` there: it re-reads the per-run files, which stay on the box.
    - Stop the box when the record is copied back.
  - A record refuses a run whose binding is not in `bench/turbopack-gym/bindings.json` with
    the same head and diff hash (`sha256` of the store entry's `candidate.diff`, 16 hex
    digits), so add a stacked binding's entry (its patch list, in order) before `record`.
    The entry ties the record to the patch files, so a measured patch is never edited: a
    cleaned-up form (formatting, tests) goes in `bench/turbopack-gym/upstream/`. A
    candidate worktree stays uncommitted on `gym/base`: the warm cache is keyed on the
    commit, and a commit makes every "warm" build cold.
  - Drift records other than the main one are named `bench/turbopack-graph-drift-<tag>.json`
    and listed in `report.mjs`'s `DRIFT` map (`dr.<name>.*` keys). An A/B taken off a box
    as `ab.jsonl` lines (`bench/turbopack-gym/ab56-cold.json`) drops `host` and
    `machine.boot`.
  - `record.mjs` writes `bench/turbopack-graph-ab.json` and
    `bench/turbopack-graph-scaling.json` for one canonical run (`--tag`), recomputing every
    number from the per-run files and refusing a run whose binding (head, diff), app tree,
    machine boot, lanes or uniqueness does not check, or an incomplete sweep.
    `canonical.mjs` (`make gym-canonical`) re-measures both records from the tracked
    patches under one tag; `make gym-record TAG=<tag>` re-records one; `report.mjs` renders
    the Turbopack numbers in TURBOPACK-GRAPH.md, README.md and SUMMARY.md from the records
    (`--check` fails on drift); `selftest.mjs` (`make gym-selftest`, `BUILDS=1`) tests the
    locks, record verification, the output fingerprint and interrupt unwinding.
  - Needs passwordless sudo (systemd-run, perf), Node 22, pnpm, python3, the next.js rust
    toolchain.

### Route Planner
One TypeScript workload instead of a workspace: a trip planner's engine (`route-planner/`) in
twelve engines. Results and method: ROUTE-PLANNER.md. `ROUTE_ROOT` (required) is a scratch
directory for the Hermes sources and builds, the cargo target and every engine's per-trip build.
- `route-planner/`: the subject, kept as written (prettier skips it). `engine/src` the
  TypeScript engine (plan path only, no dependencies) and `engine/test` its unit tests;
  `engine-rs/` the Rust port (native, and WebAssembly through wasm-bindgen 0.2.129; Rust 1.93.0
  pinned) with its contract and golden-trip parity tests (`engine-rs/test/`, against the
  TypeScript engine; set `SCRIPTC_PROBE` to include Scriptc); `native/` the C interface
  (`profile.json`, `probe.c`) and the Scriptc 0.4.0 build (`build.sh`); `hermes/` the Hermes
  plan program, `build-hermes.sh` (0.14.1 and V1 from source at their tags) and the typed ports
  for `shermes -typed` (`typed/port.js`, `tuned.js`, `ffi.py` writing the C-call variant);
  `data/` the OpenStreetMap area pack (ODbL, `data/README.md`); `trips.json` the three trips;
  `plan.ts` plans one; its own `pnpm-lock.yaml` (esbuild, Babel, TypeScript), installed with
  `pnpm install --frozen-lockfile` inside `route-planner/`.
- `scripts/route-planner/build.mjs` (`make route-planner-build`) builds every engine and writes
  `ROUTE_ROOT/build.json` (versions, program hashes). `bench.mjs` (`make route-planner-bench`):
  every engine on every trip, a fresh process per run, 3 rounds rotated, the plan call timed by
  the engine; every answer checked against Node's (keys in order, strings, routes identical,
  numbers within 1e-12 relative), a failure throws → `bench/route-planner-bench.json`
  (`ROUTE_ONLY`/`ROUTE_TRIPS`/other `ROUTE_ROUNDS` → the gitignored `.partial.json`).
  `fixes.mjs` (`make route-planner-fixes`): the A* estimate's versions as edits of a copy of the
  engine (timed, counted, profiled; every version must give the same answer), Scriptc's coverage
  of the engine before its rewrites and the WeakMap build, Rust with fdlibm's `pow` (cargo
  feature `fdlibm-pow`), and the parity reports → `bench/route-planner-fixes.json`
  (`ROUTE_FIXES_QUICK=1` → `.partial.json`); the variants' edits live in `variants.mjs`.
  `scriptc-check.mjs`: Scriptc 0.4.0's coverage and `build --lib` on the engine before its
  rewrites and as committed → `bench/route-planner-scriptc.json` (tool behavior, no timing).
  bench.mjs and fixes.mjs refuse a load average over 1.5
  (`ROUTE_ALLOW_BUSY=1`) and record `machine` (instance type, never a host name);
  `ROUTE_SHARED_BOX=1` marks a shared box, and the figures refuse one.
- `make route-planner-test`: the TypeScript tests and type check, cargo test, fmt and clippy.

### Developer Experience
- `node scripts/dev-sim.mjs --devs <D> --apps <n> --libs <n>`: simulate D devs each
  owning a feature area (two apps + one lib): onboarding, typecheck-on-save,
  build-before-push, lib-edit, independence, blast radius → `bench/dev-sim.json`.
- `node scripts/lib-rev-bench.mjs <apps>:<libs>` (default `4000:400`; `make lib-rev-bench`):
  cost of revving a universal foundation lib (`generate --universal 1 --tsgo-task`, so
  `@demo/lib-001` is imported by every app and every package has a `typecheck:tsgo` twin
  task). Workspace-dep rev: lockfile byte-identical (no install/publish); the lib-owner
  gate `turbo run typecheck --filter=...foundation` re-checks every dependent (O(repo)
  because it's universal), timed under tsc and tsgo from a cold cache; the leaf-lib
  contrast (O(closure)) is timed under the tsc `typecheck` task only. Breaking-change catch: a breaking foundation signature makes the gate go red
  and name the dependent apps/libs that no longer typecheck (TS2554), under both checkers.
  tsc vs tsgo on the real lib source as one big program (pure-checker speedup). npm-dep
  version-bump fanout (catalog 1 line vs per-consumer pin) → `bench/lib-rev-bench.json`.
  The gate wall-clock ratio is build-diluted (both gates share the tsc `^build`) and
  labeled as such; the npm-dep re-resolve/lockfile churn and registry publish are measured
  by install-modes-bench, lockfile-merge-bench, and registry-resolution-demo.
- `node scripts/optimal-gate-bench.mjs <apps>:<libs>` (default `4000:400`): the
  foundation-rev scenario on the single optimal toolchain only (no slower baseline: bun
  install, tsgo typecheck, oxlint, turbo). Generates `--universal 1 --tsgo-task`, decatalogs
  (bun ignores pnpm `catalog:`), writes a bun workspace root (`packageManager: bun@…` +
  toolchain devDeps), then measures: bun warm-store install; the **optimal type-error gate**
  for a universal rev, a single tsgo process over the whole workspace from source
  (`tsgo --noEmit -p tsconfig.whole.json`, `@demo/*`→`packages/*/src`, so it parses each
  lib once and shares it across all apps, skipping the tsc dist builds; typecheck-only,
  peak RSS recorded); a breaking foundation signature caught as **every** dependent app
  turning red (the `caught` flag requires `appsWithErrors === APPS` + a `TS2554` sample,
  not only a non-zero exit); for context the turbo build+tsgo gate (`--filter=...@demo/lib-001`,
  O(repo), 4,800 tasks cold; **not** like-for-like, it also emits dist); a leaf rev via
  `turbo --filter` (O(closure), asserted smaller); oxlint across the tree →
  `bench/optimal-gate-bench.json`, writeup in OPTIMAL-STACK.md. The whole-program gate runs
  a throwaway warmup first (excludes binary load / first-touch fs) and asserts RSS was
  captured; the turbo gate runs after a daemon warmup and is asserted cold (zero cached).
  **Destructive** (overwrites the root `package.json`, regenerates the tree) so it refuses
  to run outside a linked git worktree, and restores everything it mutates (package.json,
  revved source, `tsconfig.whole.json`) on exit via an idempotent `process.on("exit")`
  handler. Lib `dist` is tsc-emitted via `^build` in the turbo path; the whole-program gate
  sidesteps it (labeled in the doc).
- `node scripts/typecheck-parity-bench.mjs <apps>:<libs>:<modules>` (default `300:80:8`):
  vets the two properties the optimal gate depends on, on **real** type complexity (not the
  16-line re-exports the optimal-gate tree uses): the libs carry recursive conditional +
  mapped types, 48-member unions, recursive path-flattening, and cross-lib intersections.
  **Self-contained and non-destructive**: it scaffolds a throwaway workspace under the OS
  temp dir (never the repo tree, so no worktree needed), bun-installs the pinned typescript@7
  (the native checker) + the typescript6 alias (the JS oracle), resolves both by direct path
  via `scripts/_ts.mjs` with version asserts,
  runs both checkers over one `tsconfig.whole.json` (`@demo/*`→lib source), and removes the
  workspace on exit. Measures (1) **cost**: the one tsgo program over the type-heavy tree
  (time + peak RSS), each checker run as the median of `PARITY_SAMPLES` (default 3) timed
  runs after a warmup; (2) **parity vs tsc** (the oracle): clean baseline both 0, then 5
  apps × 5 injected error sites; reports locations missed by tsgo, tsgo-only locations, and
  same-location-different-code (with a sample of the differing codes). **Hard-fails** if the
  clean baseline isn't 0/0 (the generated heavy types must be valid), if tsgo misses or adds
  any location vs tsc (location parity is enforced both ways), if the tsc injected count
  drifts from 25, or if a checker is killed by a signal. The speed ratio is core-bound (tsgo
  is parallel), so it **refuses to run on a loaded box** (1-min load > half the cores) unless
  `PARITY_ALLOW_BUSY=1`, and records `cores`/`preRunLoadAvg1`/per-run `sampleMs` so a
  contended run is visible → `bench/typecheck-parity-bench.json`, results folded into
  OPTIMAL-STACK.md.
- `node scripts/dev-loop-bench.mjs <apps>:<libs>` (default `4000:400`; `APP_LOOP_TARGET` /
  `LIB_LOOP_TARGET` pick the targets): the **developer inner loops** on the optimal stack,
  the O(closure) counterpart to the optimal-gate O(repo) lib-owner gate, for the two day-to-day
  roles (**app developer**: one app + the libs it imports; **lib developer**: one leaf lib +
  the libs it imports), each reported **fresh (first time) vs subsequent (repeat)**. Per role:
  (A) **typecheck-on-save**: tsgo over the package + its closure from source; (B)
  **lint-on-save**: oxlint over the one package dir; (C) **focused gate**: `turbo
  typecheck:tsgo` over the closure (app: `app...`) or dependents (lib: `...lib`), COLD then
  WARM, under `enterSourceVisible` so input hashing is representative, asserted cold (0 cached)
  / warm (all cached). Plus the one-time onboarding `bun install`, fresh (cold `node_modules`)
  vs subsequent (warm). Direct-tool steps run `APP_LOOP_SAMPLES`+1 times (run #1 = fresh, median
  of the rest = subsequent) and hard-fail unless the package exits clean (a valid package must
  typecheck and lint 0). **Destructive** (regenerates the tree, overwrites the root
  `package.json`) so it refuses to run outside a git worktree and on exit restores the tracked
  files it overwrites (`package.json`, `.gitignore`, temp tsconfigs, lockfiles); the
  regenerated tree is left as gitignored scratch; **core-bound**, so it refuses on a loaded box
  unless `APP_LOOP_ALLOW_BUSY=1` and records
  `cores`/`preRunLoadAvg1` → `bench/dev-loop-bench.json`, results folded into OPTIMAL-STACK.md.
  The workspace-author core-package (universal) gate is the O(repo) case and lives in
  `optimal-gate-bench.mjs`.
- `node scripts/real-app-bench.mjs` (`REAL_APP_ONLY=<name>` to run one): the **real-app vet**:
  does the per-app inner loop hold on real, larger product code, not only the synthetic tiny apps?
  Clones real open-source Next.js App Router apps at pinned commits (vercel/commerce ~3.9k LOC,
  shadcn/taxonomy ~7.5k LOC) and runs the bench's pinned toolchain (oxlint 1.71.0) on each: bun install (cold
  node_modules, warm store), tsgo `--noEmit`, oxlint, and the two checks orchestrated by turbo
  (cold then warm cache hit). Records the **adaptation friction**: tsgo (TypeScript 7) rejects a real
  tsconfig's removed options (`baseUrl`/`moduleResolution:node`/`target:es5`/`downlevelIteration`)
  before type-checking, so the bench modernizes the config and adds an ambient `*.css` decl, then
  measures the real typecheck (time/RSS/error count + code histogram). A checker exiting non-zero on
  TYPE errors is **data, not a bench failure** (real apps surface missing codegen + dependency
  drift); only a signal/panic is a crash (detected numerically, a 128+signo exit rather than the
  shell's wording, across `run()`, the sampled tool runs, and the turbo runner alike). The adapted program
  checks hand-written source only (not the app's `next build`-generated `.next/types`/`next-env.d.ts`
  or contentlayer codegen), so it is the inner-loop source check, not the app's full `tsc` surface.
  The cold turbo run is asserted cold (0 cached); a kept clone is reused only if it is exactly at the
  pinned sha with a clean tree, else re-cloned, and the **measured** HEAD is recorded; the adaptation's
  config-reject time, a per-code diagnostic sample, and the inherited `skipLibCheck` are recorded so
  the doc attributions trace to data. A partial run (`REAL_APP_ONLY` or a non-default
  `REAL_APP_SAMPLES`) writes `bench/real-app-bench.partial.json` and never overwrites the canonical
  two-app dataset. **Self-contained and non-destructive to the repo**: clones to a btrfs work dir
  (`REAL_APP_WORK`, default `/mnt/fcvm-btrfs/real-app-bench`) and removes each clone on exit unless
  `REAL_APP_KEEP=1`, so it needs no worktree; core-bound, refuses on a loaded box unless
  `REAL_APP_ALLOW_BUSY=1` → `bench/real-app-bench.json`, folded into OPTIMAL-STACK.md + SUMMARY.md.
- `node scripts/decl-emit-caveat.mjs`: the **declaration-emit caveat vet**, demonstrating the
  declaration-emit coverage gap, one place the fast type-error gate is not equivalent to the build.
  The optimal gate runs `declaration:false` (to avoid TS2883 noise on JSX return types), so it
  validates the code but not the published `.d.ts`. Scaffolds a throwaway workspace (an app importing
  a `@demo/foundation` package whose source re-exports a value whose inferred type comes from a
  transitive dep nested under another package's `node_modules`, the pnpm geometry that trips the
  "inferred type cannot be named" portability error) and runs it through: the gate (`declaration:false`,
  `--noEmit`) stays clean under both tsgo and tsc; a `declaration:true` `--noEmit` check (NO emit)
  flags it (`TS2883` under both checkers — TypeScript 6 adopted the native compiler's code; tsc 5.9
  reported `TS2742`); the dist-emitting build (`tsc --declaration`) flags it;
  promoting the transitive type to a directly-resolvable dependency clears it; and the explicit
  annotation `TS2883` suggests is shown insufficient alone (without promoting the dep it can't even
  resolve the nested type, `TS2307`). The boundary is `declaration` off-vs-on, not check-vs-emit.
  **Hard-fails** if the divergence doesn't reproduce: it asserts the exact per-tool code, so a
  toolchain change that closes the gap (or renames the code again) turns the bench red. **Self-contained
  and non-destructive**: scaffolds under the OS temp dir (never the repo tree), removes it on exit,
  needs no worktree → `bench/decl-emit-caveat.json`, folded into OPTIMAL-STACK.md.
- `node scripts/wave-rollout-bench.mjs`: the **rollout-mechanics vet**, the load-bearing facts for
  advancing an internal core lib through a hermetic, wave-based rollout, measured as a **bun-vs-pnpm-12
  head-to-head** (writeup in ROLLOUT.md, which recommends bun for the native mechanics). The bench
  measures no install speed: the record's `speedContext` and the speed sentence of its `claim` are
  derived from `bench/install-bench.json` + `bench/container-install-bench.json` by
  `scripts/_install-speed-context.mjs` (which tool is faster depends on scale and install state; every
  direction is stated), and `comparison-chart.mjs` asserts in CI that the committed record equals the
  derivation — when either install record changes, run
  `node scripts/_install-speed-context.mjs --write`. Five rungs on
  self-contained temp scaffolds recording measured facts (hard-asserting where the fact is stable); the
  bun behaviors are cross-checked against bun's source at `bun-v1.3.14`
  (and the script asserts it is running 1.3.14). Every root-manifest rewrite preserves the scaffold's
  `packageManager` pin — pnpm 12's launcher writes the pin into `pnpm-lock.yaml` as a two-document
  stream (`packageManagerDependencies` preamble document) that pnpm rejects with
  ERR_PNPM_BROKEN_LOCKFILE if the field is later removed, MEASURED by the 1c negative control
  (seed-with-pin → preamble asserted present; pin dropped → frozen-install rejection observed; recorded
  as `determinism.pnpm.lockfilePortability`). (1) **Determinism**: the lockfile, not the range, is the
  boundary. bun with a committed `bunfig.toml [install] frozenLockfile=true` FAILS CLOSED on drift (bare
  `bun install` exit 1, lock unchanged); bun does not auto-enable frozen in CI (pnpm does, and yarn 4
  does per `yarn-rollout-bench.mjs`), so that
  one committed line is how you get it; pnpm `--frozen-lockfile` is byte-identical across runs and fails
  closed (`ERR_PNPM_OUTDATED_LOCKFILE`). (2) **Named-catalog lanes**: `catalog:stable`/`catalog:next`
  route two cohorts to two versions in one lockfile and a repoint edits 0 consumer manifests, natively on
  both (bun in `package.json` `workspaces.catalogs`, pnpm in `pnpm-workspace.yaml`). (3) **workspace: as a
  catalog value**: bun ACCEPTS it and links the local package; pnpm is a TWO-SIDED per-form record with
  derived claim text — pnpm 12 accepts and links every form (sentinel-proved), where pnpm 10 rejected them
  all (`ERR_PNPM_CATALOG_ENTRY_INVALID_WORKSPACE_SPEC`); only an unclassifiable outcome hard-fails.
  (4) **Publish bakes a CONCRETE range**:
  `bun pm pack` / `pnpm pack` rewrite a lib's internal `workspace:^`→`^2.5.0`, so a lib every other lib
  re-exports advances by republishing its dependents, not a one-line flip. (5) **Cross-tool gotcha**: bun
  does not read catalogs from `pnpm-workspace.yaml`, so author them in `package.json`. **Self-contained and
  non-destructive**: scaffolds throwaway workspaces under the OS temp dir, pins each to public npm for one
  tiny real dep, removes them on exit, needs no worktree → `bench/wave-rollout-bench.json`, writeup in
  ROLLOUT.md.
- `node scripts/bun-safety-bench.mjs` (`BUN_SAFETY_NO_CA=1` to skip the CodeArtifact rung): the
  **bun-adoption-safety vet**: de-risks ROLLOUT.md's bun recommendation by measuring whether a bun install
  is as SAFE as pnpm's (not as fast; speed stays in `install-bench.json`), as a **bun-1.3.14-vs-pnpm-12
  head-to-head** built to surface where bun is WORSE. Behaviors are MEASURED and recorded (booleans / exit
  codes / signal strings); measurement-validity invariants are asserted (the tool ran without a crash, the
  install resolved), and the lifecycle rung additionally hard-asserts each tool's measured contract (bun
  blocked + exit 0; pnpm fail-closed ERR_PNPM_IGNORED_BUILDS), so an unplanned behavior flip elsewhere
  becomes data, not a red bench. Four rungs on
  self-contained temp scaffolds (no worktree): (A) **lifecycle scripts**: a local `file:` dep's postinstall
  is BLOCKED by default on both (mainProbe: the generated file is absent), each printing a remediation hint;
  the asymmetry is bun's built-in trusted ALLOWLIST, which runs esbuild's postinstall (each tool's own
  self-report, pnpm "Ignored build scripts" / bun `bun pm untrusted`, since esbuild ships its binary via a
  platform optionalDependency, so a binary-presence proof can't tell run from blocked) where pnpm 12 blocks
  it and fails the install (ERR_PNPM_IGNORED_BUILDS). (C) **peer resolution**: both warn on a version
  mismatch (bun on stderr; `run()` merges `2>&1` so the
  stderr-only warning is captured) and both auto-install a missing peer at their defaults (pnpm
  `auto-install-peers` defaults to true), probed via whether the PLUGIN resolves its peer, not root
  visibility (which is the hoist-vs-isolation layout, = rung D); parity. The fail-closed strict-peer knob
  is measured on BOTH of pnpm's config surfaces and the record's claim/note/downsides strings DERIVE from
  one shared condition table: pnpm 12 fails closed via its NATIVE surface
  (`--config.strict-peer-dependencies=true` → exit 1, ERR_PNPM_PEER_DEP_ISSUES) while IGNORING the
  npm-style `npm_config_` env surface pnpm 10 honored (recorded as `pnpmStrict.npmStyleSurface`); none of
  bun's three knobs (env / `.npmrc` / `bunfig.toml`) flips its exit — still a bun gap.
  (D) **phantom dependency**: an undeclared transitive import, probed from a
  single-package project (resolves under bun's hoist, fails under pnpm's isolation; pnpm's edge)
  AND from a workspace member (bun 1.3 workspaces default to the isolated linker: fails on both,
  parity, so the edge is single-package only), each behind a declared-dep positive control
  and an ancestry-clean guard. (B) **CodeArtifact auth**: a publish + install
  round-trip against the real `@ejc3` registry, host-verified (absent package → 404 from the CA host, not
  401); the install is bun vs pnpm, the publish is bun vs npm (pnpm has no native publisher, disclosed via
  `publishCmd`); `sameAuthPathAsPnpm` requires both round-trips + host-verify + the 404 proof; self-cleaning
  (deletes only this run's FIXED version, re-listed to confirm; tri-state so a list failure never reads as
  clean); skips to `bun-safety-bench.partial.json` without AWS creds. Net: two genuine bun gaps, one pnpm
  advantage, the rest parity → `bench/bun-safety-bench.json`, folded into ROLLOUT.md
  ("[Adoption Safety](ROLLOUT.md#adoption-safety)") + SUMMARY.md.
- `node scripts/ci-cache-bench.mjs` (`CI_CACHE_SCALES`/`BUILD_SCALE`/`PARTIAL_SCALE`, `CI_CACHE_PORT`,
  `CI_CACHE_ALLOW_BUSY=1`): the **centralized (remote) cache economics vet**: does a shared Turborepo
  cache bring the CI cold start down? Every CI runner starts with an empty local cache, so without a
  shared cache each pays the full cold compute. The bench starts its own pinned `turborepo-remote-cache`
  server (on localhost, so restore is the protocol + decompress floor with NO network latency;
  `bytesTransferred` is recorded so network cost is estimable) and measures, per task and scale, four
  distinct columns: **coldNoRemote** (pure compute, no remote: the no-cache cost every runner pays, the
  baseline the speedup is taken against), **coldSeed** (the first runner: compute + upload to populate
  the cache; the seed overhead vs coldNoRemote is within compute noise on localhost), **warmLocal**
  (same-machine floor), **remote-restore** (a fresh runner restoring). Plus the **partial-invalidation**
  rung (`--universal 1`): after proving a clean restore is complete, a leaf edit vs a universal-foundation
  edit, reported as restored-from-cache vs recomputed task COUNTS (a remote cache only helps the tasks an
  edit did not touch); and the **fleet amortization** arithmetic (R runners: 1 seeds, R−1 restore →
  per-runner cost converges to the restore time). Discipline: cold means cold (daemon stopped,
  local + .turbo + outputs + remote store wiped per cold sample), source made visible to Turbo
  (enterSourceVisible), coldNoRemote/coldSeed assert 0 cached and warmLocal/restore assert all cached,
  the partial prime is proven complete (clean restore = all cached) and the leaf/foundation contrast is
  structurally asserted; true median; load-guarded (refuses on a loaded box unless `CI_CACHE_ALLOW_BUSY=1`).
  Self-contained: starts/tears down its own server, regenerates the tree per scale, pins
  `TURBO_CACHE_DIR`, keeps all scratch under gitignored `.ci-cache/` removed on every exit path; run in a
  linked git worktree → `bench/ci-cache-bench.json`, writeup in LIMITS.md
  ("[Remote Cache: Amortizing the O(repo) Cold Start](LIMITS.md#remote-cache-amortizing-the-orepo-cold-start)")
  + SUMMARY.md.
- `node scripts/ci-cache-network-bench.mjs` (`NET_SCALE`/`NET_TASKS`/`NET_SAMPLES`/`NET_COLD_SAMPLES`/
  `NET_BUILD_COLD_SAMPLES`/`NET_CONC`, `NET_PORT`, `NET_KEEP=1`, `NET_ALLOW_BUSY=1`) — the **network
  dimension ci-cache-bench leaves at the localhost floor**: ci-cache-bench runs the remote cache on
  localhost, so its restore time is the protocol+decompress floor with no network in the path (it records
  the store size so the network cost is "estimable"). This bench MEASURES that cost — it shapes the
  loopback between turbo and the pinned `turborepo-remote-cache@2.11.2` server with `tc netem` (added RTT +
  a bandwidth cap) and times the REAL `turbo run <task> --cache=remote:rw` restore across profiles
  (localhost floor · same-region 1 Gbps/2 ms · cross-region 500 Mbps/30 ms — loopback egress is traversed
  once per direction, so RTT = 2×delay, validated) for two tasks whose caches bracket the range: typecheck
  (sub-MB) and build (a few-hundred-MB). The finding (192-core record): every restore is 4.5–7.1× faster
  than cold compute; same-region both restores sit inside the localhost floor's own sample spread, and
  the cross-region profile (500 Mbps + 30 ms RTT, varied together) adds 0.2s to the 0.2 MB typecheck
  restore and 1.8s to the 247 MB build restore. The record's `finding` sentence and the chart headline are DERIVED from
  the measured cells by `scripts/_net-cache-finding.mjs` (ratio range + per-task restore-vs-floor deltas;
  a restore inside the floor's sample range is not called a cost), never hard-coded. Discipline: every
  restore asserted all-cached-from-remote (a partial restore can't read fast), cold asserted 0-cached and
  medianed (build cold, the slowest step, takes 1 sample, matching ci-cache-bench), restore = median of 3;
  for the big artifact the cross-region link is asserted measurably slower than the floor (a silently-no-op
  tc leaves the download cost visible, not free); a stale qdisc from a prior killed run is detected +
  cleared before measuring; the canonical gate covers every number-moving knob (scale/samples/conc/tasks)
  so a non-default run diverts to `.partial.json`. **Requires passwordless `sudo`** (tc); the shaping is
  removed on EVERY exit path incl. uncaught throw (a left-behind qdisc slows all localhost traffic), with a
  loud warning if teardown can't (expired creds). Destructive (regenerates the tree, pins `TURBO_CACHE_DIR`,
  scratch under gitignored `.ci-cache-net/`) → run in a linked git worktree; load-guarded →
  `bench/ci-cache-network-bench.json`, charted by `scripts/net-cache-chart.mjs`
  (`bench/charts/cache-network.svg`), writeup in LIMITS.md ("Remote cache: amortizing the O(repo) cold
  start", the network-cost subsection).
- `node scripts/editor-loop-bench.mjs` (`EDITOR_APPS_SCALES`/`EDITOR_CLOSURE_SCALES`/`EDITOR_TARGET_INDEX`/
  `EDITOR_COLD_SAMPLES`/`EDITOR_SAMPLES`, `EDITOR_ALLOW_BUSY=1`): the **editor inner-loop vet**: the
  language-server cost the build benches miss. Races `tsserver` (`node typescript6/lib/tsserver.js` —
  the TypeScript 6 alias; typescript@7 ships no tsserver — Content-Length command protocol) vs the native
  binary's `--lsp --stdio` (LSP JSON-RPC), opening ONE app's
  `page.tsx` on the generated workspace. Cross-package nav resolves to SOURCE build-free: it patches
  `tsconfig.base.json` `paths` `@demo/*`→`packages/*/src` (relative, no `baseUrl`, which tsgo removed), so
  opening the app pulls its real dependency closure (65 libs / 1,123 files at 4,000:300) into the server, not
  dist stubs. Measures coldOpenMs (spawn→first def, startup-inclusive for both: tsgo = initMs + didOpen→def),
  peak RSS (continuous sampler), and the warm keystroke loop (def / completion / hover, median of
  `EDITOR_SAMPLES`). Two sweeps establish O(closure) from both sides: APPS (libs fixed, apps 500→4,000 →
  closure byte-identical, asserted; cost flat ⇒ not O(repo)) and CLOSURE (apps fixed, libs 100→300 → closure
  grows; cost rises ⇒ O(closure)). Discipline: a fresh server per cold sample; the cold def must resolve to
  the EXACT `packages/<lib>/src/index.ts` (an unresolved import resolves to the import line, the bug a "0
  locations" check misses) with 0 fatal diagnostics fetched via each server's REAL channel (tsserver
  `semanticDiagnosticsSync`; tsgo is a PULL-diagnostics server, so `textDocument/diagnostic`, since a
  publishDiagnostics push for the opened file would be vacuous); every warm hover must name the symbol;
  completion is reported with its item count, not scored (the servers return different set sizes). Load-guarded
  (tsgo is parallel; refuses unless `EDITOR_ALLOW_BUSY=1`); fewer samples / non-default scales →
  `editor-loop-bench.partial.json`. Destructive (regenerates the tree, patches the tracked `tsconfig.base.json`
  with a validated `.bench.bak` self-heal) so it runs in a linked git worktree → `bench/editor-loop-bench.json`,
  writeup in LIMITS.md ("[Editor and Language Server](LIMITS.md#editor-and-language-server)") + SUMMARY.md.

### Deploy / Publish
- `make deploy-vercel`: prune one `APP` to a minimal subtree, deploy to Vercel, time it.
- `make diamond`: publish to AWS CodeArtifact; show diamond deps + `workspace:` override collapse.
- `make per-app`: the per-app-workspace model (each app its own workspace + lockfile,
  libs consumed from the registry). Live on CodeArtifact: a transitive lib resolving
  local in one app and from the registry in another (which one shared root cannot do
  per-app), plus the `workspace:^` → `^x.y.z` publish rewrite. Writeup in
  [WORKSPACE-VS-SEMVER.md §7](WORKSPACE-VS-SEMVER.md#7-per-app-workspaces).

### Environment
- `node scripts/env.mjs`: capture CPU/RAM/OS/tool versions → `bench/env.json` (the dedicated 64-core box's capture; that box and its records are listed under Data of Record and in the README's "The 64-Core Machine"; a bench JSON's own machine/cores fields take precedence where present, and the 192-core records without such fields are listed under Data of Record).

### Shared Internals

Shared helpers the bench scripts import rather than run directly:

- `scripts/_source-visible.mjs`: `enterSourceVisible(root)` makes generated source
  visible to Turbo's hashing for a run (see lessons). Imported by `measure.mjs`,
  `axis-bench.mjs`, `dev-sim.mjs`, `dev-loop-bench.mjs`, `lib-rev-bench.mjs`,
  `optimal-gate-bench.mjs`, `test-axis-bench.mjs`, `vite-task-bench.mjs`,
  `ci-cache-bench.mjs`, `ci-cache-network-bench.mjs` (`sweep.mjs` shells out to
  `measure.mjs`).
- `scripts/generate.mjs`, `scripts/rewrite-protocols.mjs`: workspace scaffolding.
- `scripts/_chartstyle.mjs`: the shared chart/figure visual system (diagram-style-spec.md)
  — palette + box tints, the `TYPE` scale, `TOOL_COLORS` (the stable per-tool hues, see the
  chart conventions), the in-SVG dark-mode `<style>` block, `svgDoc` (explicit background,
  aria label, system-ui, tabular numerals), `box`/`txt`/`arrow`/`dashes`/`footer` (a dashed
  edge is explicit segments, not `stroke-dasharray`, which ImageMagick's internal renderer
  underlines with a hairline), the ×1/×2/×10/×100
  heat ramp (`rampRGB`/`fmtMult`) with the `heatChart` renderer and its cell, header,
  section and legend painters, the chart text-alternative writers
  (`mdTable`/`mdDetails`/`writeDocBlock`), the one near-tie rule (`isFastest`/`isNearTie`, within 5% inclusive), `assertComparable`
  (the guard a two-record figure calls before drawing the records as one contrast: named
  fields deep-equal, named `versions` equal strings, missing fields throw), `bareVer` (the one
  strip of a recorded version banner — "Version 7.0.2", "v22.23.3" — to the bare version for
  display), and `emitChart` (SVG + 300 DPI PNG in one step). Imported by every chart
  generator: `figures.mjs`, `route-planner-figures.mjs`, `comparison-chart.mjs`, `scale-chart.mjs`,
  `net-cache-chart.mjs`, `fleet-chart.mjs`, `chart.mjs`.
- `scripts/chartstyle-selftest.mjs`: the kit's self-test (`node scripts/chartstyle-selftest.mjs`,
  run by `charts.yml` before rendering): text fits at the 9px floor or throws, row labels
  wrap inside their column, headers clear the section rule, the key lists only states the
  chart shows, the markdown twin carries the context line and the SVG's standings,
  secondary text clears AA on every tint, `writeDocBlock` refuses a doc without markers,
  log domains contain every point. It also runs `scripts/_svg-audit.mjs` over EVERY
  committed `bench/charts/*.svg` in both themes (the SVG's own dark rules applied): text at
  the 9px floor and 11px inside a figure box (any rect, painted before or after the text,
  filled or `fill="none"`, with a visible border, that holds its glyph box, whatever its
  size: a 20px chip is a box, an unbordered heat cell is not), 4.5:1 for every text against what is drawn
  behind it, taken over its glyph box rather than its anchor point (a fill under part of the
  box, or drawn after the text over any of it, is reported), 3:1 for every series mark as
  drawn: against the page and the fills painted under it that hold it, and under any fill
  painted after it that holds it (an opaque one hides it, reported). A fill or stroke in its
  backdrop's colour is exempt only when the element's other channel is painted and passes as
  a mark (the page-coloured halo around a filled dot, the centre of a hollow ring). A stroke
  of width 0 paints nothing: beside a fill it is no stroke, and a mark with nothing else
  painted is reported as invisible. Every check reads a shape's geometry through one primitive, `shapeOf`: a rect's fill less its
  rounded corners (rx, and ry following it, each clamped to half the side), a circle's disk,
  a filled path's subpaths (nonzero), the region inside a stroke's inner edge, and the
  stroke's ring. The page is the first painted element when its fill covers the whole canvas
  and is opaque in both themes (a canvas-sized rect with rounded corners is not the page); a
  canvas-covering fill painted later is ordinary paint. No text box may meet a stroke
  painted before or after it (read as the stroke's ring or widened segments, so the shape
  that frames the text and a hollow ring around it are clear), a 3px stripe's fill, or a
  text drawn after it, or leave the canvas (exempt: GRID hairlines). The audit refuses
  (throws "unsupported" on) any SVG construct outside the subset it models, including a
  nested `<svg>`, a viewBox other than the canvas, a rect, circle or path without a fill,
  an `rgb()`/`rgba()` channel above 255, and a dark rule that sets a property other than the one its selector reads. Every chart is
  in the matrix; the test's `LEGACY` set is empty and a new chart joins as is. It also
  asserts the figures' `FIG` scale is `TYPE`'s, and that `charts.yml` lists every module the
  chart scripts reach through their imports.
- `scripts/_text-width.mjs`: the one text-width estimate. Per glyph the wider of Arial's
  advance × 1.1 and DejaVu Sans' (regular or bold; DejaVu Sans is the system-ui face on many
  Linux desktops and the widest the charts allow for). The kit's `approxW`/`wrapPx`/`fitSize`
  lay text out with it and `_svg-audit.mjs` builds each text's box from it, so a layout
  derived from the kit is what the audit verifies. A figure that places text at fixed
  coordinates derives the space next to it from `approxW`/`wrapPx`, never from a constant.
- `scripts/_net-cache-finding.mjs`: the derived claim text for
  `bench/ci-cache-network-bench.json`. `netCacheSummary(rec)` computes the restore-vs-cold
  ratio range and, per task, each shaped profile's restore time against the localhost
  floor, marking a shaped restore inside the floor's own [min, max] sample range
  `withinSpread` (never with a single-sample floor); `netCacheFinding(rec)` renders that
  as the record's `finding` sentence. Imported by `ci-cache-network-bench.mjs` (writes
  `finding`; a failed derivation diverts the run to `.partial.json`) and
  `net-cache-chart.mjs` (headline; asserts the record's `finding` equals the derivation).
- `scripts/_install-speed-context.mjs`: the derived install-speed text in
  `bench/wave-rollout-bench.json`, the same pattern as `_net-cache-finding.mjs`.
  `installSpeedSummary(install, container)` reads the bun / pnpm-isolated / pnpm-hoisted cold
  and warm cells per scale, the truly-cold pair, and the container bench's fresh and
  cache-restored bun/pnpm medians, and names the faster side of each from the cells (equal
  cells are reported as tied; a margin is worded by `_chartstyle.mjs`'s near-tie rule, the
  same rule the comparison chart applies to that cell, in sentence form: "+3% vs fastest",
  "×1.6 slower"); `installSpeedContext()` renders the
  record's `speedContext` and `claimSpeedSentence()` the speed sentence of its `claim`, each
  clause labelled with its own record's tool versions. Imported by `wave-rollout-bench.mjs`
  (writes both, into its own checkout) and `comparison-chart.mjs`
  (`assertWaveRolloutSpeedText`: the whole `speedContext` object and the claim's one speed
  sentence must equal the derivation exactly, so the charts.yml gate fails on a stale or
  hand-edited quote). As a CLI,
  `node scripts/_install-speed-context.mjs --write` re-derives those two texts in the
  committed record and nothing else (it refuses unless the record round-trips byte-identically).
- `scripts/_ts.mjs`: the single TypeScript-toolchain resolver. typescript@7 is the
  native compiler (formerly tsgo; its only bin is `tsc`) and the `typescript6` alias
  is the last JS release (the tsc oracle + tsserver), so `node_modules/.bin/tsc` is a
  bin-name collision — nothing resolves tsc via `.bin`/PATH. `tsNativeShim(root)` (the
  node shim, spawned as `node <shim>` — the geometry the old `.bin/tsgo` records were
  measured through), `tsNativeExe`/`tsNativeExeSync` (the raw native binary via
  typescript@7's official `lib/getExePath.js` resolution, for the LSP/scale probes),
  `ts6Tsc`/`ts6Tsserver`, and `assertTs7`/`assertTs6` (every bench asserts the resolved
  binary's version once, untimed, before timing it). The generated `typecheck:tsgo`
  task keeps its NAME (turbo.json, benches, and docs reference it) but runs the native
  tsc via the relative `node ../../node_modules/typescript/bin/tsc` command (portable across
  checkouts; `generate.mjs` hard-fails unless it resolves; a temp scaffold that installs after
  generating passes `--defer-install` and asserts typescript@7 itself after its install).
- `scripts/_wyhash11.mjs`: bit-exact port of bun's legacy Wyhash11;
  `bunWorkspaceNameKey(name)` is the u32-truncated key behind bun's workspace-name
  duplicate check (oven-sh/bun#36386). Imported by `generate.mjs` for its
  collision pre-scan.
- `scripts/_app-name.mjs`: `appPkgFromDisk(root, dir)` — a generated app's package
  name read from its manifest, rename-safe under the pre-scan above. Imported by
  the single-app-targeting benches (`measure`, `axis-bench`, `dev-sim`,
  `dev-loop-bench`, `test-axis-bench`, `focus-install-bench`, `turbopack-bench`).
- `scripts/clean-state.mjs`: the worktree reset + the startup guard the
  generate-and-measure benches share. `ensureCleanState(root)`: restores any tracked file left
  patched (from its `*.bench.bak`) AFTER refusing if another bench is already running in this
  worktree (the anti-concurrency rule, enforced in code). As a CLI (`make clean`):
  `node scripts/clean-state.mjs [--wipe] [--kill]` reports/kills stray bench procs, restores
  baks, and with `--wipe` removes the generated tree + bench scratch (never `node_modules`, never a
  committed `bench/*.json`). Imported by `editor-loop-bench.mjs` and `vite-task-bench.mjs`.
- `scripts/diamond-demo.sh` (the `make diamond` driver) → `scripts/diamond-scaffold.mjs`:
  CodeArtifact publish + diamond-deps / `workspace:`-override demo.
- `scripts/per-app-workspace-demo.sh` (the `make per-app` driver): scaffolds two
  sibling app workspaces + a libs workspace into `examples/per-app-workspace`
  (gitignored) and asserts (hard fail on mismatch) transitive per-app divergence
  via a per-app root override, plus the `workspace:^`→`^1.0.0` rewrite (proven
  locally with `pnpm pack`). For its own resolution proof it publishes
  `@ejc3/util`+`@ejc3/ui` at a fixed version, fresh each run, and deletes them on
  exit (self-cleaning). Removes the local example tree on exit; touches no `bench/*.json`.
- `scripts/registry-resolution-demo.sh` (the `make registry-resolution` driver):
  the sibling demo for the three direct-spec cases (a registry / b override /
  c `workspace:*`); publishes `@ejc3/reslib` fresh and deletes it on exit.
- **CodeArtifact:** the dev-server role can publish AND delete versions
  (`codeartifact:DeletePackageVersions` granted), so the publishing demos
  (`make diamond`, `make registry-resolution`, `make per-app`) self-clean: they
  publish a fixed version fresh (pre-deleting any leftover) and delete it on exit.

## Data of Record

`bench/*.json` is the source of truth; the docs must not contain a number that
isn't backed by one of these. The 64-core records `install-bench.json`,
`install-modes-bench.json`, `lockfile-bench.json`, `focus-install-bench.json`,
`lockfile-merge-bench.json`, `pnpm12-bench.json`, `container-install-bench.json`,
`perf-matrix.json`, `fs-bench.json`, `fs-iops-bench.json`, `typecheck-bench.json`,
`typecheck-parity-bench.json`, `tsgo-scale-bench.json`, `lsp-scale-bench.json`,
`tsgo-pnp-bench.json`, `real-app-bench.json`, `rspack-turbopack-speed-bench.json`,
`rspack-pnp-bench.json`, `pnp-compat-bench.json`, `vite-plus-tools-bench.json`,
`build-bench.json`, `turbopack-bench.json`, `test-axis-bench.json`,
`fleet-gate-bench.json`, `sliced-gate-bench.json`, `fleet-flow-bench.json`, and
`yarn-fleet-bench.json` are canonical on the dedicated 64-core box, and `bench/env.json`
is that box's capture. Its hardware, storage, host toolchain, and pre-bench protocol are
stated in the README's "The 64-Core Machine" and not restated here; no record carries the
instance type, the root volume's provisioning, podman's storage location or that
protocol, and a record carries its core count, tool versions, and in places memory or
filesystem fields only where its bench writes them. The other 64-core records are runs on
a shared dev box of the same instance type with other users' processes running:
`wave-rollout-bench.json`, `bun-safety-bench.json`, `yarn-rollout-bench.json`, and
`decl-emit-caveat.json` record tool behavior and no timing (`wave-rollout-bench.json`'s
install-speed text is derived from the two dedicated-box install records), `fleet-shape.json` records
graph metrics of the generated tree, and `flow-wedge-retest.json` records a crash
reproduction with the recheck times of the two Flow builds it compares. `deploy.json`
records one Vercel cloud build's wall time and no local machine. No doc draws a
ratio between a dedicated-box record and a shared-box one. The
TS7-toolchain records — `relay-codegen-bench.json`,
`tsgo-scale-table.json`, `optimal-gate-bench.json`, `dev-loop-bench.json`,
`lib-rev-bench.json`, `dev-sim.json`, `editor-loop-bench.json`, `lint-bench.json`,
`results.json`, `axis-bench.json`, `ci-cache-bench.json`, `ci-cache-network-bench.json`,
`vite-task-bench.json` — are canonical on a 192-core c8g.48xlarge. Of those,
`dev-sim.json`, `lib-rev-bench.json`, `results.json`, and `axis-bench.json` carry no
machine fields (`results.json` rows carry only `versions.pnpm`; `axis-bench.json` is a bare
array of scale points); the rest record cores in the JSON (`ci-cache-bench.json` and
`ci-cache-network-bench.json` as `env.cores` + `env.preRunLoadAvg1`, `vite-task-bench.json`
as top-level `cores` + `preRunLoadAvg1`); none of the five records the instance type,
which the README's Results section states. `results.json` contains one sweep: one row per
scale, every row recording the same `versions.pnpm`, and `chart.mjs` enforces both (it
refuses an empty dataset, an un-versioned or differently-versioned row, and a second row
for a scale label). The Turbopack graph records `turbopack-graph-ab.json` and
`turbopack-graph-scaling.json` (TURBOPACK-GRAPH.md) are canonical on a dedicated 192-core
c8g.48xlarge (two NUMA nodes) and come from one canonical run (`tag`). Each carries one
`machine` (arch, cpuModel, cores, numaNodes, memGiB, instanceType, node, sharedBox; every
run is checked to share one machine boot), the app's shape and tree hash, and the patches
(with hashes) inside every binding, which each run's source head and diff hash are checked
against. The A/B record ran its rows one at a time, A and B concurrently on two lanes of
one NUMA node; the scaling record ran one build at a time holding every CPU.
`bench/turbopack-graph-vizdash.json` (the vizdash app, TURBOPACK-GRAPH.md) and
`bench/turbopack-graph-52.json` (candidate 52's A/Bs, `record.mjs ab --labels`) ran on a
dedicated 192-core c8g.48xlarge, one A/B at a time on lanes of 24 CPUs, written there with
`record.mjs ab --host <name> --out <file>`. `bench/turbopack-graph-drift.json` (the
persistent cache against changed files, base and candidate 55, `drift.mjs record`, run on
the host) ran on a dedicated 192-core c8gd.48xlarge whose gym root is btrfs on its local
NVMe disks (`drift.mjs` needs reflink copies), as did `bench/turbopack-graph-drift-56.json`
(candidate 56 alone and stacked, `import` edits) and `bench/turbopack-gym/ab56-cold.json`
(candidate 56's paired cold A/Bs, `ab.mjs`), `bench/turbopack-graph-drift-52w.json` and
`bench/turbopack-graph-drift-57.json` (candidates 52 and 57 on 15 + 22 + 55 + 56, `import`
edits) and `bench/turbopack-gym/ab57-cold.json` (candidate 57's paired cold A/B);
`bench/turbopack-graph-drift-58.json`, `-59.json` and `-61.json` (candidates 58, 59 and 61,
each stacked, `import` edits) likewise. `bench/turbopack-gym/route-stats-60.json` times
Next.js's route bundle stats step alone (`route-stats.mjs`, candidate 60) on one build's
output, on such an instance. The scaling and larger-app sweeps are drift records too:
`bench/turbopack-graph-drift-cores-{24,48,96,192}.json` (base against the stack at four CPU
counts), `-2x-24.json` (a monolith with twice the routes), `-52s-192.json` and `-52s-24.json`
(52 on the stack), `-4142-2x.json` and `-4142.json` (41 + 42 on the stack) and
`-full-24.json` / `-full-192.json` (base against everything), `-64-{24,192}.json`,
`-65-{24,192}.json` and `-6667-{24,192}.json` (candidates 64, 65, and 66 / 66 + 67, each on
the stack before it), `-up-{24,192}.json`, `-up68-{24,192}.json`, `-up70-{24,192}.json`, `-up71-{24,192}.json`, `-up71c-24.json`, `-up72-{24,192}.json`, `-up72r-{24,192}.json`, `-up72c-24.json`, `-lab72-24.json`, `-up73-{24,8,192}.json`, `-up73c-{24,8,192}.json`, `-up74-{24,192}.json`, `-up74c-{24,192}.json`, `-up75-{24,192}.json`, `-up75c-{24,192}.json`, `-up75b-{24,192}.json` and `-up75bc-{24,192}.json` (upstream's u1, and candidates 68, 69, 70, 71, 72, 73, 74, 75 and 75b on it), each on a dedicated c8gd or c9gd.48xlarge named in the record. `-upmb-192.json` and `-upmbc-192.json` (warm and cold: vercel/next.js#100280 and #100281 each in place of 52 on the 75b stack, against 52 and against no stripes) come from a dedicated i8g.48xlarge, all 192 CPUs; compare them only within themselves. `bench/turbopack-gym/next-ab-62.json` (candidate 62) and
`next-ab-node-{192,24}.json` (Node with libuv's `posix_spawn`) are whole-build A/Bs from
`next-ab.mjs`; `cache-drift-probes.json` adds the process-start and NUMA-balancing probes. `bench/turbopack-gym/cache-read-probes.json`
holds the single warm builds, profiles and cold A/B that locate where a warm start waits,
from four such dedicated instances (c8gd.48xlarge and m8gd.48xlarge, named A to D in the
record; the same build's time differed between them, so its sets compare only within
themselves); `cache-drift-probes.json` holds the operation-counter probes.
`bench/turbopack-gym/profiles-warm1.json` (CPU profiles of one warm build each, by task function),
`profiles-effects75.json` (`take_effects`' samples in profiles of warm and cold builds)
and `task-stats-warm1.json` (task executions and invalidations per function, with the counters
of `tools/task-exec-stats.patch`) and `worker-threads-probe.json` (`experimental.workerThreads`
against forked page-data workers) come from dedicated c8gd.48xlarge instances.
bench/turbopack-gym/cache-drift.md explains them.
`bench/route-planner-bench.json` and `bench/route-planner-fixes.json` (ROUTE-PLANNER.md) come
from one dedicated arm64 box, the instance type in each record's `machine`; the figures assert
the two share it, its core count, Node, rustc, Scriptc and cc, and the area pack. `bench/route-planner-scriptc.json` records
Scriptc's verdicts on the engine's source and no timing, so it carries no machine.
Nothing measured on a shared box is published: other users' processes there move the
numbers. `make gym-canonical` re-measures the canonical two; `report.mjs --check` verifies
the Turbopack numbers in TURBOPACK-GRAPH.md, README.md, SUMMARY.md and
bench/turbopack-gym/cache-drift.md against the records.
`bench/turbopack-gym/upstream-readiness.json` (bench/turbopack-gym/upstream-readiness.md)
records the upstream checks of patches 11 and 22 against v16.4.0 (Rust checks, Turbopack
integration runs, a `next dev` correctness check) and whether the heap tie-break flip changes
the output; their timings ran on a shared box and are left out.
`bench/turbopack-canary-union.json` and `bench/turbopack-canary-graph.json` are the gym on
v16.6.0-canary.1 (`setup.mjs --tag`), each from one boot of a dedicated 96-vCPU i8g.24xlarge
and assembled from the raw logs by a one-off script, since `record.mjs` checks v16.4.0's
binding names: canary against the six un-landed patches ported onto it (candidates 80 to 84),
and candidates 85 and 86 on those six, with warm profiles and, in the second, a sweep with
task counts. `bench/turbopack-canary-upstream.json` is a third boot, a dedicated 192-vCPU
i8g.48xlarge (two NUMA nodes), in four sweeps: on 24 CPUs at 1, 10 and 1,000 imports, canary,
82, 83, 84, 86 each alone, 82 + 84 + 86 and all six; on all 192 CPUs at 1 and 1,000 imports,
canary, 81, 82 + 84 + 86 and all six; on 24 CPUs at 1 and 10 imports, 87 (the first half of
82) against 82; and on 192 CPUs at 1,000 imports, 83 alone and on 82 + 84 + 86.
`bench/turbopack-canary-close.json` (`canary-record.mjs`) is a fourth boot of that machine
type: on 192 CPUs at 1,000 imports, 82 + 84 + 86 with 83, with 81 and with both; on 24 CPUs,
candidate 85 against 85 with a delay (88) under task counters, and vercel/next.js#101627 as
posted (89) against canary; and cold profiles of canary on 24 and on 192 CPUs.
`bench/turbopack-canary-cascade.json` holds no timings: it is the file-by-file comparison of
the app's build output before and after one import edit (the stock `next@16.6.0-canary.1`
package), with three controls (small-chunk merging off, a label-only edit, and the gym's
canary binding with and without #101627); the scripts that made it are in
`bench/turbopack-gym/tools/cascade/`. `bench/turbopack-canary-close2.json` (`canary-record.mjs`,
a fifth boot of that machine type) holds: the persistent cache off against on, cold, for
canary and 82 + 84 + 86; warm profiles on 192 CPUs after 1,000 imports of 82 + 84 + 86 with 81
and with 81 + 83; a warm profile with scheduler switches and its off-CPU wait sites; the
chunk group count before and after one import (candidate 93); and the gym's second app
(vizdash) generated for canary on the box, with a cold profile of canary and paired A/Bs of
canary against 82 + 84 + 86 and against the six. `bench/turbopack-canary-layer.json`
(`canary-record.mjs`, one boot of a dedicated 96-vCPU i8g.24xlarge) is candidate 85 with and
without 91 (`ModuleGraphLayer::new` read strongly consistently), with task counts per build,
and timings of the six and of 85 with and without 91; `bench/turbopack-canary-layer-log.json`
is `tools/layer-log.py` over the same sweep's builds of the bindings with the layer log (90):
which layers each warm build built with the seed build's unused reference edges. `bench/turbopack-canary-fixture.json` is one boot of a dedicated
96-vCPU i8g.24xlarge, 24 CPUs, canary against 82 + 84 + 86: vercel/next.js's own
`bench/large-app-router` at its default size (5,000 page routes), built standalone (its
`package.json` given the release and the gym app's React and TypeScript; nothing else changed),
cold, warm, and warm after one page imports an already-used client component; and three other
edits of the gym's monolith (a client import in a page, a new route, a section layout's body),
each with the changed-file counts of a cold pair. `bench/turbopack-gym/tools/fixture/` holds its
runner (`fixture-bench.mjs`, the gym's `bench()` on the app's default `.next` with a snapshot
restored for warm builds and the build id replaced in the output fingerprint), the edits, the
fixture's standalone setup and the record assembler, which refuses a sweep whose builds are
not exactly its plan's (the runner logs a plan line and a completion line; a sweep logged before
it did has its plan inferred from the builds, and its `completion` says so). `bench/turbopack-canary-fix91.json`
(`canary-record.mjs`) and `bench/turbopack-canary-fix91-edits.json` (`fixture-record.mjs`) are one
further boot of a dedicated 96-vCPU i8g.24xlarge, 24 CPUs: canary, 91, 82 + 84 + 86 and
82 + 84 + 86 + 91 (91 without 85) at 1 and 10 imports, warm and cold; the same on the monolith
cold, warm, and warm after a client import and after a new route, and without 82 + 84 + 86 alone
on the fixture; two rounds of the monolith's client import with task counters, each with its own
seed caches; chains of six successive client-import edits, each built on the previous build's
`.next` (`fixture-bench.mjs --chain`), without task counters; and vercel/next.js#101627
as posted (89) against canary on the fixture and on the monolith's new route and client import.
`bench/turbopack-canary-ship.json` (`canary-record.mjs`) and `bench/turbopack-canary-ship-fixture.json`
(`fixture-record.mjs`) are one boot of a dedicated 96-vCPU i8g.24xlarge and compare the gym's
binding build (LTO off, 16 codegen units) with next.js's own release profile (thin LTO, one
codegen unit; a binding named `<name>-ship`, `build.mjs`). The first holds, on 24 CPUs: canary,
91, 86, 82 + 84 + 86 and #101627 (89) in both profiles and 82 + 84 + 86 + 91 in the release
profile, at 1 and 10 imports, warm and cold; the six alone and with 85, with 91, with 85 + 91, with 86 and with 85 + 86, at 1 import;
canary against candidate 94 (the cache restore wait in `block_in_place`) on 24 and on 96 CPUs;
and task counts of canary and #101627 in the release profile, warm, at 1 and 10 imports. The
second holds canary in both profiles through chains of six client-import edits as restored, with
the restored cache read once before the build (`--preread`), with `.next` replaced by a reflink
copy of itself before each step (`--fresh-inodes`) and with the chain's pages in reverse order
(`--chain-reverse`); the monolith's three edits as restored and with the pre-read; and #101627
against canary in the release profile on those three edits.
`bench/turbopack-canary-101627-one-import.json` is assembled by hand from that boot's logs and
holds no timings: for canary and #101627 in the release profile, the executions of twelve task
functions in the warm builds after 1 and 10 imports (the task-count sweep's files), the chunk
group list of a cold build before and after one import (`TURBOPACK_PRINT_CHUNK_GROUPS=1`:
identical on each side, one module in four more groups), and `tools/cascade/compare.py` over
those two outputs.
`bench/turbopack-canary-batch-order.json` (`canary-record.mjs`) and
`bench/turbopack-canary-new-route.json` (`tools/new-route/record.py`) are one further boot of a
dedicated 96-vCPU i8g.24xlarge, 24 CPUs, release profile. The first holds canary and
vercel/next.js#101627 (89), each alone and with candidate 95 (the items of every batch group
sorted by ident before `ModuleBatchGroup::new`), at 1 and 10 imports, warm and cold: a timing
sweep, and a task-count sweep with the executions of `AppEndpoint::output`,
`ModuleBatchGroup::new` and `make_chunks`. The second explains the warm build after one new
route on canary, one build each:
- task counts of the cold, the unchanged warm and the new-route warm build of a
  `fixture-bench.mjs` sweep. Per function they give the tasks created in the build and the
  other executions, which run a task again; the counters do not tell a task restored from the
  cache from one created in the same build, and a cold build has 189 such executions.
- the dirty marks of the chunking functions with their causes, from a build with
  `tools/task-log.patch` (binding `basetl`, `tools/new-route/tasklog.mjs`,
  `TURBO_TASKS_LOG_FNS`: every execution and dirty mark of the named functions, with
  turbo-tasks-backend's `task_dirty_cause`). A mark on a clean task is an invalidation; most
  marks reach a task that is already dirty. The printing slows the build several times, so the
  record keeps counts and order, not times.
- perf profiles of the warm build and of a cold build of the edited tree
  (`tools/new-route/profile.mjs`), from a frame-pointer build of canary with the release
  profile (`base-ship-fp`, `tools/new-route/fp-binding.mjs`).
`record.py` refuses a sweep with more than one build of a state, runs of more than one boot, a
binding that is not the source `canary-bindings.json` lists, and a logged or profiled build of
another tree than the sweep's edited one. The three scripts write under `NEW_ROUTE_OUT`.
`bench/turbopack-canary-batch-groups.json` (`tools/batch-groups/compare.py`) is from the same
boot: `tools/batch-groups/dump.patch` (`TURBOPACK_DUMP_BATCH_GROUPS`, bindings `basedump` and
`cgdump`, builds by `tools/batch-groups/dump.mjs`) writes every batch group's chunk groups and
ordered items (a batch as its size and first module), and the record compares a cold build's groups with those of the warm build after
one import, on canary and with 89: which groups are equal, which hold the same items in
another order, and the item that moved farthest in each. The patch applies to canary and to 89, not on top of 95, which changes the same
lines.
`bench/turbopack-canary-new-route-fix.json` (`tools/fixture/fixture-record.mjs`),
`bench/turbopack-canary-new-route-profiles.json` (`tools/new-route/profiles-record.py`) and
`bench/turbopack-canary-new-route-outputs.json` (`tools/new-route/outdiff.mjs`) are one boot of
a dedicated 96-vCPU i8g.24xlarge, 24 CPUs, release profile, and measure candidates 95, 96 and 98
to 102 (the new-route changes) on canary. The first holds nine sweeps, each with one output
per state and tree across its bindings:
- `timed` and `counted`: the generated app, canary, the new-route changes, the three changes
  (82 + 84 + 86; `timed` only) and both; cold, unchanged warm, warm after a new route (also one whose route
  path sorts after, and one before, that of every other static page) and after one util import.
  Medians of 3, and one counted build each.
- `steps` and `stepsNewRoute`: the changes added one at a time (95; 95 + 96 + 97, which 98
  replaces; 95 + 96 + 98; + 99; + 100), timed on the cold, unchanged warm and util-import builds,
  and one counted build each of the new-route builds.
- `fixture` and `fixtureCounted`: next.js's `bench/large-app-router`, cold, unchanged warm and
  warm after one client import; canary, 102 alone, the changes without 102, and all of them
  (`fixtureCounted`: canary and all of them).
- `fixtureWithout101`: the same app, the changes without 101 and without 102 against those
  without 102.
- `fixtureSortAlone`: the same app, canary, 95 alone and all of them.
- `chunkingAlone`: 102 alone on canary on the generated app, one build each.
A sweep's warm builds restore that sweep's own cold build, and the same binding's warm build
after the client import differs by 2.6s between `fixture` and `fixtureWithout101`: compare a
sweep's cells only with each other.
A counted cell gives the build's task executions (`executionsTotalRuns`) and the tasks it
created (`tasksCreatedTotalRuns`, the counters' cache misses). The profiles record holds one
perf profile each of the cold and the warm build after an edit, canary against the changes
(without 101 and 102 on the generated app's util import; without 102, and all of them, on
the maintainers' app's client import): CPU seconds per task function and the stretches under 2.5 cores. The outputs
record counts, per kind of emitted file, what one new route changes between two cold builds of
canary, leaving out the files that differ between two builds of the unedited tree (its
`control`), and holds no timings. The unit tests the candidates' descriptions name are one
diff, `bench/turbopack-gym/upstream/new-route-tests.patch`, against 95, 96 and 98 to 102 applied
in order.
`bench/turbopack-canary-new-route-cold.json` (`tools/fixture/fixture-record.mjs`) is one boot of
a dedicated 96-vCPU i8g.24xlarge, 24 CPUs, release profile, and measures candidates 103 to 106
(the cold-build and memory recovery on top of 95, 96 and 98 to 102) across six sweeps, each with
one output per state and tree across its bindings:
- `fixture`: next.js's `bench/large-app-router`, cold and unchanged warm, medians of 3; canary,
  95, 96 and 98 to 102 (`nr8-ship`), + 103 (`c103-ship`), + 104 (`c104-ship`), + 103 + 104
  (`c105-ship`), + 103 + 104 + 106 (`c110-ship`), all of 103 to 106 (`c109-ship`), and the
  unstable dense-rank diagnostic (`nr8d-ship`, `tools/new-route/cold/dense-rank.patch`).
- `monolith`, `monolithSeedB`, `monolithSeedC`, `monolithSeedD`: the generated app, cold,
  unchanged warm, warm after one util import and warm after one new route; canary, `nr8-ship`,
  `c105-ship`, `c109-ship` and `c110-ship` (medians of 3 in `monolith`, one build each in the
  three extra seed rounds).
- `counted`: the generated app with task counters (`GYM_TASK_STATS=1`), one build each of cold,
  unchanged warm, three new-route positions (`new-route`, `new-route-last`, `new-route-first`)
  and `util-import`, for canary, `nr8-ship` and `c110-ship`.
Candidate 106's unit test is `bench/turbopack-gym/upstream/new-route-cold-tests.patch`, on top of
`new-route-tests.patch` and 103, 104 and 106 (with or without 105).
A sweep's warm builds of one binding all start from one seed cache, so their range understates
the spread between sweeps; the seed rounds of the records that have them give that spread. No doc cites these records yet, and
numbers from different boots are not compared with each other.
`chart.mjs`
(re)generates its three scaling charts (`typecheck-cold-vs-warm`, `focus-vs-full`,
`lockfile-vs-scale`: SVG + 300 DPI PNG each, real axes, log-log with domains derived from
the plotted points so no record can draw past the frame, the shared grey data footer,
a mechanism caption per chart in the README), their README chart-data tables, and `bench/summary.md` from `results.json`
(+ `tsgo-scale-table.json` for the typecheck chart's subtitle when it has the charted
scale point — committed inputs, so the output stays deterministic; summary.md's header
names the rows' pnpm version and points at the README for the machine, since the record
carries none). Its typecheck chart uses the largest scale that ran the whole-workspace
typecheck (`sweep.mjs` omits that phase at its top scale);
it keeps and warns about a doc-linked chart it can't regenerate this run rather than
deleting it (`CHART_STRICT=1`, set in CI, turns that into a hard failure so a kept
stale chart can't pass the byte-gate; it exempts charts owned by another generator
from that warning + cleanup). `comparison-chart.mjs` renders the
`bench/charts/tool-comparison.svg` tool head-to-head heatmap (install, CI-runner frozen
install from `bench/container-install-bench.json`, the pnpm 12 Rust-CLI vs pnpm 10 JS
section from `bench/pnpm12-bench.json`, typecheck, build, pnpm
install-situations, lint) from the comparison benches, embedded in the README (it also asserts
that `bench/wave-rollout-bench.json`'s install-speed text equals the
`_install-speed-context.mjs` derivation from the two install records it reads), and in the same step
rasterizes `bench/charts/tool-comparison.png` (300 DPI, via ImageMagick `convert`; the high-res render
linked below the SVG) so a chart regeneration regenerates both; `make comparison-chart` regenerates both.
`route-planner-figures.mjs` renders the seven route-planner figures (`make
route-planner-figures`; SVG + `.png`, same contract, same `charts.yml` byte-gate):
`fig-route-graph`, `fig-route-plan`, `fig-route-curve`, `fig-route-workload`, `fig-route-astar`,
`fig-route-engines` and `fig-route-parity`, from the two route-planner records, each with its
chart-data block in ROUTE-PLANNER.md; they assert a canonical, dedicated-box run, the same answer
from every A* version and the bench's, and the shapes they draw (a monotone curve crossing the
goal, at most one ulp per Math row).
`scale-chart.mjs` renders `bench/charts/checker-scale.svg` (+ `.png`, same contract; `make scale-chart`),
the million-module checker heat chart (whole-program check, red-vs-green, the save loop by mechanic,
completion with counts, the flow wedge A/B) from `bench/tsgo-scale-bench.json` +
`bench/lsp-scale-bench.json` + `bench/flow-wedge-retest.json` (`assertComparable` on
cores/layers/tsgo version/invocation across the first two), embedded in TYPECHECKERS.md.
`net-cache-chart.mjs` renders `bench/charts/cache-network.svg` (+ `.png`, same contract; `make
net-cache-chart`) — the remote-cache network-cost heat table (rows = tasks with their cache size, columns
= cold-compute + each shaped restore profile; per row the fastest cell is green and the rest are ×N of it)
from `bench/ci-cache-network-bench.json`, embedded in LIMITS.md. All four heat charts —
and `chart.mjs`'s own SVGs + `bench/summary.md` — ride the same
`.github/workflows/charts.yml` byte-gate.
`bench/fleet-shape.json` records the measured production-fleet shape targets vs the
generated tree's recomputed metrics plus the `fleetContext` divergence numbers FLEET.md
cites (`fleet-shape-verify.mjs --expect fleet` regenerates it); `bench/fleet-gate-bench.json`
is the optimal-stack gate run at that shape (`optimal-gate-bench.mjs fleet` — the 4000:400
`bench/optimal-gate-bench.json` stays the canonical layered record) and
`bench/fleet-gate-bench.pbox.json` the same run on a 192-core c8gb.48xlarge (the
one-program-vs-cores contrast FLEET.md reads; it ran bun 1.4.2 where the 64-core record
ran 1.3.14 — bun is on the path of the install and turbo rows — the other recorded versions
equal). `fleet-chart.mjs` renders
`bench/charts/fleet-gate.svg` (+ `.png`, same contract; `make fleet-chart`) — the worst
case on two machines (one command vs the per-package turbo path, 64 vs 192 cores, one
linear axis, neutral per-machine colours, bun labeled per record) from those two gate
records + `fleet-shape.json`, embedded in FLEET.md and riding the same `charts.yml`
byte-gate.
`bench/sliced-gate-bench.json` + `bench/sliced-gate-bench.pbox.json` record the sliced-closure K sweeps (64- and 192-core, the latter also
on a c8gb.48xlarge with `SLICE_KS="2 4 8 16 24 32 48"`) FLEET.md's "The Sliced Gate" section reads.
`figures.mjs` renders the eight mechanism figures (`make figures`; SVG + `.png`, same
contract, same `charts.yml` byte-gate; `node scripts/figures.mjs <name>…` renders only
the named ones): `bench/charts/fig-sliced-gate.svg` (one-program
gate vs the K-slice fan vs the union check, from the two sliced-gate records; asserts
`unionCheck.matchesWholeProgram`) and `bench/charts/fig-blast-radius.svg` (foundation rev
turns the 30,000-app grid rust vs a leaf edit, from `fleet-gate-bench.json` +
`sliced-gate-bench.json` + `dev-sim.json`'s `blast` rung), both embedded in FLEET.md, and
`bench/charts/fig-orepo-oclosure.svg` (the thesis: a whole-repo selection vs one app's closure,
from `fleet-gate-bench.json` `turboGate` + `results.json`'s largest scale), embedded in
the README; `bench/charts/fig-save-loop.svg` (one edit to a verdict at the 1,000,000-module
point, a lane per mechanic on a log axis: tsgo CLI incremental, `--watch`, the LSP squiggle,
Flow's server, each with its one-time entry cost; from `tsgo-scale-bench.json` +
`lsp-scale-bench.json`, `assertComparable` on cores/layers/tsgo version/invocation — the
lsp record carries no arch, mount or node version to compare — asserts the flow-main
provenance and the resident-servers < watch < CLI ordering) and
`bench/charts/fig-freshness-gate.svg` (codegen → `git status` → the green/red fork with
the 10,000-component gate cost and the 30,000-component fleet anchor, from
`relay-codegen-bench.json`; asserts `byteStable` + `driftDetected`, that the fleet
split sums to its total, and the bench's canonical knob tuple — 10,000 components, 3
samples, 100 schema types, 30,000 fleet components), both embedded in TYPECHECKERS.md; `bench/charts/fig-linker-layouts.svg`
(hoisted vs pnpm-isolated vs yarn-PnP layouts with the `nmEntries` counts at
`install-bench.json`'s largest scale; asserts the canonical scale matrix, PnP the fewest
entries, and isolated more than hoisted) and `bench/charts/fig-next-pnp-node.svg` (the builder × linker/node outcome
matrix from `rspack-pnp-bench.json`; every cell is classified from its recorded evidence
and asserted to be the outcome the figure draws, with `treeUnchanged` required for the
same-trees column), both embedded in TOOLING.md; and
`bench/charts/fig-remote-cache.svg` (seed → shared cache → restore fan, cold compute vs
restore per `headline` row, and the `partialInvalidation` leaf-vs-foundation split, from
`ci-cache-bench.json`; asserts the default row set, sample counts and concurrency,
restore < cold, the recorded speedup, and that a foundation edit restores nothing; the
core count is read and labeled, not pinned), embedded in LIMITS.md. `install-bench.json`,
`relay-codegen-bench.json` and `ci-cache-bench.json` carry no canonical flag, so those
three figures pin the knobs named above and throw on a record run at other values. Under
each figure's embed the generator writes its chart-data block: the values the figure shows
and the fields it reads. Mechanism figures in the diagram-style visual language (tinted boxes, arrow
edges, in-SVG dark-mode recolors + the shared grey data footer; diagram-style-spec.md), not heat
tables — the ×N cell grammar does not apply; determinism, need()-asserted fields, and the
no-marketing rule do. They are laid out on a 660 grid placed at the shared 20px margin, on the
shared type scale, with box text at 11px and secondary box text in `CELL_INK2`. A figure that
contrasts unlike things (different trees, an open-file verdict next to whole-program ones, two
machines) carries its caveat as a muted line inside the SVG and in its aria-label, because the
PNG is linked and shared on its own; the doc caption carries the mechanism.
`bench/fleet-flow-bench.json` / `bench/fleet-flow-bench.pbox.json` (Flow on the fleet shape,
batch + server rows, both boxes; the 192-core one on a c8g.48xlarge) and
`bench/yarn-fleet-bench.json` (yarn 4 installs under both linkers + the native-PnP tsgo gate)
extend the fleet record set; TYPECHECKERS.md and TOOLING.md carry their writeups. The three
192-core fleet companions record the core count (the gate and sliced records also the arch),
not the instance type, and each ran with a deliberate 12-thread nice-19 CPU keep-warm on the
box; FLEET.md and TYPECHECKERS.md state both where they describe the machine.

**Comparison-chart conventions (every chart generator follows these):**

- **One column order.** Across sections and charts alike, the typically-fastest /
  recommended tool sits leftmost and the alternatives keep one fixed order (bun, pnpm,
  yarn, npm · tsgo, tsc, Flow · Vite, Next · oxlint, ESLint); the recommended column must
  not flip sides between sections.
- **One visual grammar.** Heat-table sections drawn by the kit's `heatChart` renderer. Each
  cell's headline is the measured value; its second line is its standing against the row's
  fastest ("fastest", "+N%", "×N"). The cell is a light `rgba()` tint of the ramp colour
  (ImageMagick's SVG renderer ignores `fill-opacity`) whose strength grows with the
  multiple, with a full-strength stripe at its left edge, so the same fill reads on light
  and dark and the text is plain ink; secondary and status text clear WCAG AA on the
  strongest tint. One green→amber→orange→red ramp anchored at ×1/×2/×10/×100 in
  log-multiple space, so ×12 is the same colour in every chart. Sections are a heading and
  a hairline, not tinted panels. Every chart and figure shares one type scale (`TYPE`;
  the figures' `FIG` uses its sizes) with a 9px floor (`MIN_TEXT`) and an 11px floor
  inside a figure box, any bordered rect holding text (`MIN_BOX_TEXT`): heat-chart text
  that does not fit its space at the floor fails the generator rather than shrinking. The
  key lists only the states a chart shows.
  `scripts/chartstyle-selftest.mjs` pins these layout and legibility contracts in CI.
- **One shared skin: `scripts/_chartstyle.mjs`.** Every generator imports the shared kit
  (see Shared Internals) — palette, box tints, system-ui type, the in-SVG dark-mode
  `<style>` block with an explicit light background it retargets (a transparent SVG with
  dark text is unreadable on GitHub dark), the heat ramp + cell painters, and the
  SVG+PNG emit step. No generator redefines a palette constant or ramp anchor locally.
  One outer margin (`MARGIN`) and one grey "data: bench/…" footer (`footer`) for every
  chart without per-section source links.
- **Whole repo vs one closure has one colour pair.** `REPO` (charcoal) and `SCOPE` (cyan),
  each as a `mark` for lines, bars and dots and a `tint` for areas behind text. They sit
  off the heat ramp's hues, so a whole-repo series never reads as a ×100 cell, and off
  every tool hue; they separate by lightness as well as hue. A neutral single series is
  `SLATE`, which also draws the warm bar of `typecheck-cold-vs-warm` beside the `REPO` cold
  bar (a warm run is still the whole workspace, so it never takes the closure cyan).
- **Stable tool colors.** A tool keeps ONE hue in every chart (the short rule under its
  column header, a series, a legend swatch) — `TOOL_COLORS` in `_chartstyle.mjs`: bun `#0e8f7e` · pnpm `#cb711f` ·
  yarn `#6f56c4` · npm `#c0453b` · tsgo `#1a73e8` · tsc (and tsserver, its daemon)
  `#b2538f` · Flow `#b28a2f` · Vite `#5865c0` · Next `#a86b32` · oxlint `#2e9e57` ·
  ESLint `#9a6ade`. Validated per co-occurring group for CVD separation and contrast on
  the light and dark surfaces.
- **Version-scoped labels.** Where a dataset is version-specific the label says so
  ("pnpm 10" vs "pnpm 12", "yarn 4"), backed by the JSON's recorded versions and
  asserted where the dataset records them, so a re-run under a different major must
  change the label, not silently keep it.
- **Timeouts render at the ceiling.** A request that outran its budget renders AT that
  real ceiling with a ≥ ("≥2m", "timed out") and, when the row has a measured best, the ≥×
  computed from the floor.
- **Crashes render as status only.** A CRASH (wedge, panic) never shows a time or
  multiplier; a wedge is not a measurement and a pseudo-number would read as one.
- **Near-ties render as a percent.** A cell within 5% of the row's fastest shows "+N%" as
  its standing, never "×1.0", and keeps the fastest tint. "—" cells carry a short reason
  ("anchor ≤100k").
- **Deterministic from the cited bench JSONs**: no hand numbers, no Date; missing fields
  throw (a stale dataset can't render a plausible cell); recorded outcome shapes are
  asserted (e.g. the chart REQUIRES the dataset's flow column to be the flow-main build
  and fails if the provenance changes, forcing a deliberate chart update). A figure that
  draws two records as one contrast (64- vs 192-core, batch vs sliced) calls
  `assertComparable` on the tree identity and on every tool version the records carry for
  the timed path (the fleet-gate records do not carry the lib `^build`s' package-local tsc
  version); a version that legitimately differs (bun between the two fleet-gate records) is
  labeled per record in the figure instead.
- **SVG + PNG in one step, gated in CI.** The generator writes the SVG and rasterizes the
  300 DPI PNG together; `charts.yml` byte-gates every SVG against the data and
  delete-and-re-renders the PNGs (a convert failure fails the job; on main the fresh PNGs
  are committed back). The doc embeds the SVG with the PNG linked below it.
- **Charts carry a text alternative.** A chart scaled to a phone screen is unreadable,
  and GitHub's mobile views ignore width media queries, so the heat charts
  (`comparison-chart`, `scale-chart`, `net-cache-chart`), `chart.mjs`'s scaling charts,
  the mechanism figures (`figures.mjs`) and `fleet-chart.mjs` all write the chart's context
  line and numbers as markdown (`writeDocBlock`, inside a collapsed `<details>`) between
  `<!-- chart-data:<id> -->` and `<!-- /chart-data:<id> -->` markers under the embed. The
  block comes from the same data as the SVG; `charts.yml` byte-gates it with the SVGs, and
  a doc missing its markers fails the generator. Edit the prose around a block, never the
  block.
- **New chart generator checklist:** register it here; wire `charts.yml` (paths + render +
  gate + PNG commit-back); add its SVG to `chart.mjs`'s `external` set (else `make chart`
  deletes it as an orphan); add a Makefile target; embed in its doc with the PNG link and
  the chart-data markers; add the doc to `charts.yml`'s paths and byte-gate list.
- **The commit-back races open PRs.** After any chart run on main, the pushed-back PNG
  binary-conflicts with every open PR that also touches it, and GitHub SILENTLY creates no
  `pull_request` workflow runs for a conflicted PR ("no checks reported" + `mergeable:
  CONFLICTING` is the signature, not a queue delay). Rebase the PR onto main keeping the
  PR's render; checks fire on the push.
The `.github/workflows/charts.yml` CI job re-renders every chart from the committed bench data and
byte-gates the SVGs (deterministic) against drift; for the PNGs (whose bytes are ImageMagick-version
dependent, so not byte-gated) it deletes the committed PNGs before re-rendering (a `convert` failure then
leaves one absent and fails the validation step rather than passing a stale raster) and, on a push to
`main`, commits the freshly-rendered PNGs back (staged on a side branch and marked `review-gate` success, which main requires of every commit), so the committed rasters track the gated SVGs instead of
relying on a contributor to re-render them. Docs: [README.md](README.md) (overview +
scaling table + dev-sim), [TOOLING.md](TOOLING.md)
(install / build / lint comparisons, incl. the pnpm-12 Rust-rewrite head-to-head from `bench/pnpm12-bench.json`, ESLint-vs-oxlint from `bench/lint-bench.json`
and the five-way CI-runner frozen install from `bench/container-install-bench.json` and the PnP
toolchain-compat pricing from `bench/pnp-compat-bench.json` (and the native-PnP-for-tsgo
matrix that closes it from `bench/tsgo-pnp-bench.json`, plus the Next-under-PnP builder × node-version matrix and the
Turbopack-vs-rspack-vs-webpack build-speed numbers from `bench/rspack-pnp-bench.json` +
`bench/rspack-turbopack-speed-bench.json`) and the Vite+ task-runner + tool-layer pricing from `bench/vite-task-bench.json` + `bench/vite-plus-tools-bench.json`, and "yarn 4 at fleet scale" from `bench/yarn-fleet-bench.json`), [LIMITS.md](LIMITS.md) (what stays O(repo),
incl. the TEST-execution axis O(repo)-vs-O(closure) + foundation test blast radius
(`bench/test-axis-bench.json`), plus
"[Remote Cache: Amortizing the O(repo) Cold Start](LIMITS.md#remote-cache-amortizing-the-orepo-cold-start)",
the centralized-cache CI economics from `bench/ci-cache-bench.json`: cold-compute vs remote-restore per
task/scale, fleet amortization, and the leaf-vs-foundation partial-invalidation boundary; plus
"[Editor and Language Server](LIMITS.md#editor-and-language-server)", the editor inner-loop project-load + RSS from
`bench/editor-loop-bench.json`: tsserver vs tsgo LSP cold-open/warm-loop, O(closure) from both
sweeps),
[OPTIMIZATIONS.md](OPTIMIZATIONS.md) (incl. §1.2.1 the device layer under fs-bench, `bench/fs-iops-bench.json`),
[GROUNDING.md](GROUNDING.md) (industry-best-practice sourcing),
[TURBOPACK-GRAPH.md](TURBOPACK-GRAPH.md) (one large app instead of many small ones: Turbopack's
whole-app module graph phase on the #98043 shape, what bounds it, two patches to it, from
`bench/turbopack-graph-ab.json` + `bench/turbopack-graph-scaling.json`),
[OPTIMAL-STACK.md](OPTIMAL-STACK.md) (the bun + tsgo + oxlint + turbo gate at 4,000:400, with the
tsgo-vs-tsc parity vet on real types, the app + lib developer O(closure) inner loops, a
real-app vet running the stack on vercel/commerce + shadcn/taxonomy, and the
declaration-emit caveat where the gate's `declaration:false` misses a `.d.ts` portability error),
[SUMMARY.md](SUMMARY.md) (the shareable cross-role synthesis: the app and lib personas' fresh-vs-subsequent
inner loops plus the workspace-author core-package gate and the real-app results, every figure
traced to a `bench/*.json`), [ROLLOUT.md](ROLLOUT.md) (advancing an internal core lib through a hermetic,
wave-based rollout, driven with bun: the lockfile-not-the-range determinism boundary with frozen vs
not-frozen, the bun-native recipe (committed `bunfig` frozen, `package.json` named-catalog cohorts, the
`workspace:` HEAD-tracking partition, the concrete-range publish rewrite) measured against pnpm 12 as a
head-to-head whose install-speed story is scale-dependent (bun ~1.6× faster cold at 200 apps, ~1.7×
truly-cold; pnpm-hoisted faster at the measured 1,000- and 2,000-app points; pnpm 11% behind bun on the fresh CI
frozen container), the direct-clean vs
universal-republish-fanout
distinction, expand/migrate/contract for breaking changes, gating the artifact as well as the source,
the pnpm-12 lockfile-portability caveat measured as a negative control (packageManagerDependencies
preamble document; pin removed → frozen install ERR_PNPM_BROKEN_LOCKFILE),
the "[Adoption Safety](ROLLOUT.md#adoption-safety)" subsection (bun is adoptable but not a strict
safety superset; two real gaps: the built-in lifecycle-script allowlist runs scripts pnpm 12 blocks and
fails the install on, and no fail-closed strict-peer knob — pnpm 12 fails closed via its native config
surface while ignoring the npm-style env surface pnpm 10 honored; plus pnpm's phantom-isolation edge in
single-package projects, workspaces being parity; the
rest parity), the
"[yarn as a Driver](ROLLOUT.md#yarn-as-a-driver)" subsection (every mechanic native incl. the CI auto-immutable default,
`bench/yarn-rollout-bench.json`), and pnpm as the fallback; backed by
`bench/wave-rollout-bench.json` + `bench/bun-safety-bench.json` + `bench/install-bench.json` +
`bench/container-install-bench.json` + `bench/yarn-rollout-bench.json`),
[FLEET.md](FLEET.md) (the measured production-fleet shape: the skewed graph model, target-vs-generated metrics, the full-scale gate results on both boxes with the fleet-gate infographic, and the one-command pre-push gate; `bench/fleet-shape.json` + `bench/fleet-gate-bench.json` + `bench/fleet-gate-bench.pbox.json`),
[FEASIBILITY.md](FEASIBILITY.md) (when a shared workspace is worth it: the O(repo)-vs-O(closure) cost split and a
per-situation decision table), [TYPECHECKERS.md](TYPECHECKERS.md) (tsc vs tsgo whole-repo typecheck comparison, plus "Behavior at a
Million Files", tsgo vs tsc vs Flow swept to 1M modules, `bench/tsgo-scale-bench.json`,
and its daemon companion tsgo --lsp/tsserver/--watch at the same scales,
`bench/lsp-scale-bench.json`, plus "Codegen in Front of the Checkers", Relay feeding
both dialects, `bench/relay-codegen-bench.json`, and "Flow on the Fleet Shape", the fleet mirror with batch + server rows on both boxes, `bench/fleet-flow-bench.json` + `.pbox.json`),
[STORIES.md](STORIES.md) (the independently-published model as user stories: app-dev, lib-dev, and platform personas, plus a `file:`-dependency class; each mechanic pointing at its measured or demonstrated source),
[WORKSPACE-VS-SEMVER.md](WORKSPACE-VS-SEMVER.md) (semver-from-registry vs `workspace:` local linking: diamond deps, root-override
collapse, the `workspace:^`→concrete publish rewrite, and per-app transitive divergence on CodeArtifact),
[REVIEW.md](REVIEW.md) (the static-check / type-check / two-reviewer quality pipeline every change runs through),
[ROUTE-PLANNER.md](ROUTE-PLANNER.md) (one TypeScript workload, a trip planner, in Node, Rust native
and WebAssembly, Scriptc, Hermes 0.14.1 and V1, and Static Hermes untyped and typed; the algorithm,
each fix it needed, and parity; `bench/route-planner-bench.json` + `bench/route-planner-fixes.json`).

## Measurement Methodology

These rules prevent measurement bias. Each is implemented per-script where it applies:

- **Never let a failure read as success.** The tool-comparison benches
  (`install-bench`, `lockfile-bench`, `axis-bench`, `perf-matrix`, `build-bench`)
  throw on any failed step. `measure.mjs` instead records `ok: false` per phase and
  skips dependent phases. Either way a failed step never silently becomes a `0` or a
  clean time. Stat helpers run under `set -o pipefail` and reject non-numeric output.
- **Cold means cold.** Before a measured cold turbo run (typecheck/build):
  clear `.turbo` + the pinned `TURBO_CACHE_DIR` (and `node_modules/.cache/turbo`).
  Before a measured cold *install*: wipe `node_modules` (full-tree where the
  workspace isn't regenerated between runs; via `generate --clean` where it is).
  `measure.mjs` records a daemon/graph warmup (`warmupOk`) so the cold typecheck
  excludes turbo daemon spin-up.
- **Warm-store, comparable installs.** The install-comparison benches
  (`install-bench`, `lockfile-bench`, `axis-bench`, `perf-matrix`) pre-warm the
  package store before measuring, so "warm" means warm-store; `install-bench`'s
  "truly-cold" pass redirects each tool's content store AND registry metadata to a
  fresh scratch dir (asserted populated afterward) + network. `install-bench` also
  scrubs each tool's ambient config env (`YARN_*`, `BUN_*`, `PNPM_*`, `npm_config_*`)
  per timed run; ambient env overrides even explicit rc files and would silently
  flip one tool into a different cache state.
- **Source must be visible to Turbo.** The generated apps/packages are gitignored,
  and Turbo respects `.gitignore` for input hashing, so without intervention it
  hashes nothing, making warm-cache and edit-rebuild numbers false cache hits and
  understating hashing cost (a cache-cleared cold run still executes, but its input
  hashing is unrepresentative). `enterSourceVisible()` (used by `measure`,
  `axis-bench`, `dev-sim`) drops the
  source-ignore lines for the run and restores them after; it **asserts** via
  `git check-ignore` that source became visible and throws otherwise.
- **Verify completeness where it matters.** A `pnpm install` that exits 0 can still
  be partial. `install-bench` and `axis-bench` verify every package resolves all its
  deps (incl. devDependencies) *after the timed install* (so the check isn't counted)
  and abort if any are missing, so a silently-partial install can't be recorded as an
  artificially low number.
- **Report honestly.** True median (not min); lockfile size as `wc -l`; apparent
  size labeled as apparent; charts plot measured counts, not estimates; confounded
  datapoints are skipped/marked, not presented as clean.
- **Every doc number traces to a bench JSON.** Extrapolations beyond the measured
  ceiling are labeled as extrapolations.

## Lessons

Gotchas found the hard way:

- **Turbo caches in the PRIMARY worktree.** In a git worktree, Turbo writes its
  cache to the *primary* worktree's `.turbo`, so a worktree-local `rm .turbo` does
  **not** clear it and "cold" runs become stale cache hits. Pin
  `TURBO_CACHE_DIR=<tree>/.turbo/cache` in every turbo-running bench. This was the
  central correctness bug: a "cold" typecheck read 1.4s when the real cold was ~19s.
- **`turbo --force` can't combine with `--cache`.** To force local-only execution
  use `--cache=local:rw` (disables remote cache) and clear `.turbo` first.
- **`turbo prune` respects `.gitignore`,** so it skips generated source. Either pass
  `--use-gitignore=false` (and strip build outputs first, since that also un-ignores
  `.next`/`dist`/`.turbo`/`*.tsbuildinfo`) or run under `enterSourceVisible`.
- **Don't run benches concurrently in the same working tree.** They share `.turbo`,
  `.gitignore`, and `node_modules` and corrupt each other's measurements; use
  separate git worktrees for parallel runs.
- **`generate.mjs --clean` deletes per-package `node_modules`,** so a root-only
  cleanup is enough when you regenerate each iteration; benches that don't
  regenerate between cold/warm must wipe the full tree explicitly.
- **A single synthetic probe can't detect every `.gitignore` form.** Check a real
  generated `apps/<name>/package.json` path (matches `/apps/`, `apps/**`,
  `/apps/app-*/`, …), and use `execFileSync` (no shell) so a probe path is never
  interpreted as a command or flag.
- **bun dedups workspace names by a truncated hash.** bun (through 1.4.0-canary;
  oven-sh/bun#36386) keys workspace-name duplicate detection on a u32-truncated
  Wyhash11 of the package name, so two distinct names can collide (~10% odds at
  30k packages) and fail the install with a false "Workspace name already
  exists". `generate.mjs` pre-scans its name universe with `scripts/_wyhash11.mjs`
  (a bit-exact port of bun's hash) and renames a colliding app package
  (`bunNameHashRenames` in the generator summary); two libs colliding is a hard
  error since lib names are tied to their directories via tsconfig `paths`. The
  full fleet universe (30,000:460) hits exactly one pair
  (`@demo/app-03511`/`@demo/app-13215`). Corollary: benches resolve a target
  app's package name from its on-disk manifest (`scripts/_app-name.mjs`), never
  by index formula — a reconstructed name silently misses the rename.
- **pnpm 12 takes its settings from `pnpm-workspace.yaml`, not `.npmrc`.** From
  `.npmrc` it reads registry and auth keys, and network settings (proxy, TLS,
  `local-address`; pnpm's 11.0 release notes); pnpm's own settings there, such as
  `node-linker`, `link-workspace-packages`, `auto-install-peers` and
  `strict-peer-dependencies`, are dropped without a warning. It also ignores the `package.json` `pnpm`
  field (`overrides`, `onlyBuiltDependencies`; it warns) and
  `npm_config_strict_peer_dependencies`, while `--config.*` flags and
  `PNPM_CONFIG_*` env apply. `confirmModulesPurge` is not a pnpm 12 setting: it
  purges a stale `node_modules` without prompting. Put a pnpm setting in
  `pnpm-workspace.yaml` (or on the command line) and check it by its effect, not by
  `pnpm config get`. The root `.npmrc` keeps `node-linker=isolated` for bun, which
  reads it.

## Writing Style

Plain technical prose. This is the house style; match it in new docs, comments,
commit messages, and replies.

- **No marketing or promotional language.** No "blazing fast", "powerful",
  "seamless", "effortless", "game-changing". (Plain technical uses are fine,
  e.g. "resilient to X".) Describe what something does and what it costs.
- **State results plainly; do not hedge.** Report what was measured and what it
  means. A real limitation is stated as a fact, not softened into an apologetic
  caveat. Avoid filler ("it's worth noting", "of course", "simply", "just").
- **Every claim is backed by data.** A number must trace to a `bench/*.json`;
  extrapolations beyond the measured range are labeled as extrapolations. No
  unbacked superlatives.
- **Lead with the result,** then the detail. Be terse.

## Reviewing Each Commit

Every commit goes through this loop before it lands, no exceptions, docs included:

1. **Gather the diff** (`git diff` / the change under review).
2. **Run the `/code-review` skill** on it (multi-angle finders → verify → gap sweep).
   It is self-runnable here; the cloud `ultra` variant is the separate
   user-triggered/billed one.
3. **Run a `codex` adversarial pass** (`codex exec -s read-only`) as an independent
   second reviewer; run both this and `/code-review`. For docs,
   have codex fact-check every claim against the scripts and `bench/*.json`.
4. **For substantive code changes,** add an adversarial verification pass: skeptic
   agents (or codex) that try to *refute* each fix, plus a regression check that no
   published number moved.
5. **Fix the root cause of every finding** and re-review until it comes back clean.
   Never skip, suppress, or rationalize a finding.
6. **`prettier --check` clean,** then commit. The message describes what's
   in the diff (see the global `~/.claude/CLAUDE.md` commit conventions).
7. **On the PR, the merge gate.** The two local reviewers above do not replace the bot
   reviews on the PR; the gate below requires the Codex review.

### Merge Gate

No PR merges into `main` until every review finding on it is adjudicated and its head
commit has been reviewed by Codex. The ruleset on `main` ("main: review gate") requires the
commit status **`review-gate`** to be `success` on every commit main takes: a PR head, or
charts.yml's PNG commit-back, which CI marks itself. It has no bypass, admins included;
disable it in the repository settings only if the gate itself breaks. `make merge-pr` is
the merge path.
`.github/workflows/review-gate.yml` posts it from
`.claude/skills/pr-review-gate/check-review-threads.sh`, a port of ejc3/fcvm's gate (fixes
go upstream first; this copy adds `EXPECT_HEAD`, `REQUIRE_HEAD_REVIEW_FROM` and the
`GITHUB_REPOSITORY` default, judges an APPROVED review's body like any other, and adds the
bot-traffic rules below). The status is `failure`
while the gate blocks and `error` when it cannot evaluate, or when a run ended without a
verdict; both block the merge. The classic branch protection on `main` keeps GitHub's own
"require conversation resolution" on, which blocks an unresolved thread at once, without
waiting for a re-run of the gate.

The gate blocks on:

- an unresolved review thread (outdated ones included);
- a resolved thread with no reply that opens with a disposition and was written after the
  finding's last edit (a finding edited after its disposition needs a new one, unless its
  edit history shows only the CodeRabbit Bot acknowledging the answer);
- a PR-level finding (a review body from anyone but the PR author, whatever the review's
  state, or a top-level PR comment, the author's included) with no disposition posted
  after it;
- a head commit nobody but the author reviewed (an empty review object is a reply
  container, not a review);
- a head commit not reviewed by each login in `REQUIRE_HEAD_REVIEW_FROM` (here
  `chatgpt-codex-connector`): a covering review object from that bot on the head, its
  no-findings result naming the head and dated after the head arrived, or a
  `HEAD-REVIEW-OVERRIDE` for that login and head (below).

Dispositions open a reply of their own and are newer than the claim they answer. A claim
(an inline finding, a review body, a top-level comment) is dated by when its current text
was written: the later of its creation and its last edit. An answer is dated by its
creation only; editing an old disposition does not make it answer a newer claim.

| Disposition | Use for |
|---|---|
| `RED-VERIFIED: <test>` | a defect claim, closed by a test watched failing without the fix |
| `NOT-A-DEFECT: <reason>` | naming, docs, style, bot summaries; say what was done |
| `DISAGREE: <reason>` | a defect claim rejected, with the reasoning |

Answer a PR-level finding with a review from the author (`gh pr review <n> --comment -b
"NOT-A-DEFECT: ..."`); the author's review bodies are answers, never claims. These need no
answer, each only from the bot's own account and only in the shape the gate knows: a bot
command (`@codex review`); Codex's no-findings comment ("Didn't find any major issues.",
a sign-off from the list of ones Codex has posted, then the reviewed commit); the Codex review that only holds its inline comments (heading, one fixed
sentence, reviewed commit); CodeRabbit's command acknowledgements and its notices that a
review did not run; and CodeRabbit's summary comment when every region in it is one the
gate has seen CodeRabbit emit, nothing sits outside those regions, and the regions that
report a result report a clean one (no actionable comments, no failed or warning
pre-merge check, merge risk Minimal or Low, no failed review). Any other sign-off or
summary is a claim. Findings from either bot arrive as review bodies and inline threads,
and those are claims. Treating a clean CodeRabbit summary as no claim is this
repository's choice; the upstream gate in ejc3/fcvm treats it as one.

Get a Codex review after every push, and a CodeRabbit review where useful (its findings
are answered like any other; its review is not required on each head), by PR comment:

```bash
gh pr comment <n> --body "@codex review"
gh pr comment <n> --body "@coderabbitai review"
```

CodeRabbit does not review this repository automatically: its summary comment says the
repository has fewer than 10 stars and offers a "Trigger review" checkbox. The comment
command or the checkbox starts a review.

When a required reviewer cannot review the head (Codex out of quota, with its usage-limit
notice on the PR), record what was done instead with an override rather than merging
around the gate:

```bash
gh pr comment <n> --body "HEAD-REVIEW-OVERRIDE: chatgpt-codex-connector <sha>: local \`codex exec -s read-only\` review of <base>..<head>, no findings"
```

The first line of a top-level comment or a review body is
`HEAD-REVIEW-OVERRIDE: <reviewer-login> <sha>: <what was done instead>`, from anyone, the
PR author included. It covers that one login on that one head: `<sha>` names the current
head (the full sha, or a prefix of 7 or more characters no other commit on the PR shares),
the comment is written after the head arrived (dated like a claim, by its last edit), and
the text states concretely what replaced the review, at least 20 letters or digits, not a
placeholder such as `n/a` or `skip`, and with no `TODO`, `TBD`, `FIXME`, `XXX` or `<words>` placeholder left
in it. A review whose body is only the override line is not its author's review of the
head. It answers no thread or review-body finding, counts
only for a login `REQUIRE_HEAD_REVIEW_FROM` lists, and a push needs a new one. The gate
prints `HEAD OVERRIDDEN  <login> on <sha>: <text> (by <commenter>, <date>)`, prints an
override it does not accept as `OVERRIDE REJECTED` with the reason, and ends with
`verdict: CLEAR (with N head-review override(s))`; the `review-gate` status description
names the override too. A comment that is the override line alone needs no disposition;
text below that line is an ordinary comment and does.

Merge through the gate, not around it:

```bash
make merge-pr PR=<n>        # gate the exact head, then squash-merge that head only
make review-gate PR=<n>     # the gate alone, with the same required reviewers
make test-review-gate       # the gate's harness; CI runs it (review-gate-tests.yml)
```

`make merge-pr` is the merge path and the final authority: it reads the PR head, runs the
gate for that commit (`EXPECT_HEAD`) with the required reviewers, and only on CLEAR runs
`gh pr merge <n> --squash --match-head-commit <sha>`, which GitHub refuses if the branch
moved. The `review-gate` status is defense in depth for a merge from the web UI. What it
cannot see is activity in the seconds between the gate reading the PR and the merge call;
run it immediately before merging, never on an earlier verdict.

The status is re-evaluated on PR open, push, reopen, ready-for-review and edit
(`pull_request_target`); on every PR comment (`issue_comment`); on every review and inline
comment (relayed by `review-gate-events.yml` through `workflow_run`); and every 10 minutes
for every open PR. Resolving or unresolving a thread triggers no workflow; the sweep picks
it up, or `gh workflow run review-gate -f pr=<n>` does at once. Every path runs the gate
from `main`, never from the PR, and posts through `post-status.sh`. A `success` is posted
only when, read right before the POST, nothing changed since the evaluation began: the
statuses read cleanly, no other run posted a blocking status since, no newer review-gate
run exists, and each PR is still on that commit with no comment, review or thread
activity newer than the snapshot. A failed read posts `error` and a newer signal posts
`pending`; nothing is skipped. Statuses are posted only on change (GitHub caps a commit at
1000 per context, and anyone can fire the events that re-run the gate), `error` replaces
`success` near that cap, and an event turns a `success` to `pending` before its
evaluation queues. A run that cannot evaluate the heads it answers for (a sweep included)
marks them `error`.

Threat model: the gate stops an accidental or careless merge. It is not a boundary against
someone holding push access or the owner's token, who can add a workflow on a branch that
posts a `review-gate` success, post one with the API, or edit the ruleset. The ruleset
names GitHub Actions as the status's expected source, which rules out a status posted
with a personal token; a forged success from another workflow is replaced by the gate's
verdict the next time it evaluates that head (an event or the 10-minute sweep). A
"require workflows to pass" rule, which would close that gap, is an organization ruleset
feature and is not available to this user-owned repository.

## Mandatory Doc-Sync Pass

Whenever a doc lands or a `bench/*.json` it cites changes, run a doc-sync pass before the
work is "done", no exceptions. It is the doc analogue of the per-commit review, and it is
**mandatory**: docs drift out of sync with the benches and with each other,
and the AI failure mode is leaving process-vs-result sloppiness in the prose. Fan the pass
out across the affected docs (parallel agents / a workflow, per the worktree guidance below),
each doc getting all four lenses, then verify every finding and fix the root cause:

1. **Fairness / no-bias.** Every tool-vs-tool comparison is like-for-like (same scale, same
   install state). Flag any contrast that pits one tool's best case against another's worst, any
   claim stronger than the data, any superlative not backed by a `bench/*.json`. State both
   sides; a real advantage of the non-recommended option is reported, not buried.
2. **State results, not the path to them.** No "assumed vs
   verified", "measured vs not measured", "honest limitations", apologetic caveats, or
   internal-iteration narration. A plain sourced limitation stated as a fact is fine.
3. **Number-tracing.** Every figure traces to a `bench/*.json` field; extrapolations beyond
   the measured ceiling are labeled as such. Read the cited JSON and confirm, don't trust.
4. **Loose ends + cross-doc sync.** No dangling/stale references; no internal contradictions.
   Keep the cross-doc spine in sync: the **README "Findings by Area" front-door index** links
   every current companion doc, the new finding is folded into `SUMMARY.md`/`OPTIMAL-STACK.md`
   where it belongs, and the **`## Data of Record`** doc list above names the new doc + bench.

Run `codex exec -s read-only` as the independent second reviewer on each doc (fact-check every
claim against the scripts and `bench/*.json`), same as the per-commit loop. Gather any
genuinely open questions (decisions only the owner can make, or unmeasured extensions) into a
short list and surface them rather than silently resolving them.

## Working in This Repo

- **Under `/effort` ultracode, parallelize with git worktrees.** Fan independent
  benches or edit streams out into separate worktrees (e.g. `~/src/<name>`, per the
  global `~/.claude/CLAUDE.md` layout) and run them concurrently. This is
  required: benches in the *same* tree share `.turbo`, `.gitignore`,
  and `node_modules` and corrupt each other (see the concurrency lesson). Pin
  `TURBO_CACHE_DIR` per worktree, and remove each worktree once its work merges.
- **`.prettierignore`** skips `*.md`, `pnpm-workspace.yaml`, `bench/`. Keep a large
  formatting sweep as its own mechanical commit, separate from logic changes.
- **Re-running benches is expensive;** get the code reviewed and correct first, then
  run once.
- **Code someone else owns is not a reason to stop.** When the next bottleneck is in
  Next.js, Turbopack or any other dependency (including a part outside the crates the gym
  has patched so far), write the change there as a candidate, in a gym worktree or a
  personal fork, and measure it like any other. Don't park it as a question for the
  maintainers. What may be sent upstream (issues, pull requests, comments) is still the
  owner's call.
- **Session values stay out of the repository.** A value copied from a working
  session (a shell, an environment variable, a launch command or a transcript) is
  not useful to the repository and goes stale: profile names, account names,
  one-off paths, model names, local ports. Don't put one in a file, a comment, a
  commit message, or a pull request title, description or review comment. Use a
  variable or a made-up placeholder (`example-profile`, `example-name`). Where
  something specific has to be named, use its publicly documented identifier.
  Check the diff, the commit messages and the PR text before every push.
