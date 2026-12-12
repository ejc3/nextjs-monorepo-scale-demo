#!/usr/bin/env node
// Generates ONE large Next.js App Router app shaped like a production API-heavy product app:
// most routes are route handlers, every route reaches into one large shared server library,
// modules are as long as hand-written product code (a heavy-tailed size distribution, not a
// few lines each), a job registry loads its jobs with `import()`, and the build turns on the
// features such an app ships with (React Compiler, source maps, standalone output, nested
// async chunking, a content-gated Babel loader). Where monolith-gen.mjs is the shape of
// vercel/next.js#98043 (many pages, many layouts, a module graph phase that dominates), this
// app's compile time is in writing entrypoints and emitting.
//
//   node scripts/apiapp-gen.mjs --out /tmp/apiapp --clean
//   node scripts/apiapp-gen.mjs --out /tmp/apiapp-quick --routes 280 --modules 2600 --clean
//
// Defaults (measured from one production app, recorded in monolith.json's `options`):
// 1,385 routes, each a route handler with probability 77% (else a page), plus the root page,
// under 23 section layouts; 12,900 modules, median 144 lines, p90 614 (a file is at least
// about 50), plus catalog modules of several thousand lines; a route handler imports a
// median of 8 library modules (p90 17), a page 5 (p90 14), a library module 4 (p90 15); 13%
// of modules are 'use client'; 391 draws of an import() site (about 370 modules making about
// 1,170 import() calls to about 400 distinct targets of a pool of 437); a registry of 87
// jobs, each loaded with `import()`. Catalogs, import() sites and targets, and jobs scale with --modules.
//
// The tree:
//   app/layout.tsx, app/page.tsx              root
//   app/(app)/sN/layout.tsx                   one layout per section
//   app/(app)/sN/pR[/[id]]/page.tsx           pages (server components)
//   app/api/(v1)/dD/hR[/[id]]/route.ts        route handlers (GET + POST)
//   src/lib/dD/mNNNNN.ts                      server library modules in D domains
//   src/lib/catalog/cN.ts                     large generated tables
//   src/ui/kNNNN.tsx                          client components ('use client')
//   src/jobs/registry.ts + src/jobs/jNNN.ts   the job registry and its jobs
//   babel/marker-plugin.cjs                   the Babel plugin --babel-pct files run through
//
// Import rules: every static edge points to a lower index inside its tier, so static imports
// form a DAG; `import()` edges may point anywhere, as in a real app.
// A library module imports modules of its own domain and (40%) zipf picks over the whole
// library, which makes the low-index modules a shared core. Deterministic for a given seed.
// The app is standalone (its own package.json); install it with
// `pnpm install --ignore-workspace` in --out.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, dirname, resolve } from "node:path";

const argv = process.argv.slice(2);
// every option the generator reads: value options, then flags (checked once all are read)
const VALUE_OPTS = new Set();
const FLAGS = new Set(["clean"]);
const flag = (name) =>
  argv.includes(`--${name}`) ||
  process.env[`APIAPP_${name.toUpperCase().replace(/-/g, "_")}`] === "1";
const opt = (name, def) => {
  VALUE_OPTS.add(name);
  const i = argv.indexOf(`--${name}`);
  if (i !== -1) {
    if (!argv[i + 1] || argv[i + 1].startsWith("--")) {
      console.error(`--${name} needs a value`);
      process.exit(1);
    }
    return argv[i + 1];
  }
  return process.env[`APIAPP_${name.toUpperCase().replace(/-/g, "_")}`] ?? def;
};
const numOpt = (name, def, min, max = Infinity, int = true) => {
  const raw = opt(name, def);
  const n = Number(raw);
  if (!Number.isFinite(n) || (int && !Number.isInteger(n)) || n < min || n > max) {
    console.error(
      `--${name} must be ${int ? "an integer" : "a number"} in [${min}, ${max}] (got "${raw}")`,
    );
    process.exit(1);
  }
  return n;
};
const onOff = (name, def) => {
  const v = opt(name, def);
  if (v !== "on" && v !== "off") {
    console.error(`--${name} must be on or off (got "${v}")`);
    process.exit(1);
  }
  return v === "on";
};

const OUT = resolve(opt("out", "apiapp"));
// written into monolith.json; --clean deletes only a directory carrying it
const GENERATOR = "node-monorepo-perf scripts/apiapp-gen.mjs";
const ROUTES = numOpt("routes", "1385", 1);
const HANDLER_PCT = numOpt("handler-pct", "77", 0, 100);
const DYNAMIC_PCT = numOpt("dynamic-pct", "45", 0, 100); // routes under an [id] segment
const SECTIONS = numOpt("sections", "23", 1);
const MODULES = numOpt("modules", "12900", 20);
const DOMAINS = numOpt("domains", "60", 1);
const LINES_MEDIAN = numOpt("lines-median", "144", 10);
const LINES_P90 = numOpt("lines-p90", "614", 11);
// counts measured at 12,900 modules scale with --modules unless given
const scaled = (n, min = 0) => String(Math.max(min, Math.round((n * MODULES) / 12900)));
const CATALOGS = numOpt("catalogs", scaled(44), 0);
const CATALOG_LINES = numOpt("catalog-lines", "11000", 100);
const CLIENT_PCT = numOpt("client-pct", "13", 0, 90);
const HANDLER_IMPORTS = numOpt("handler-imports", "8", 1);
const PAGE_IMPORTS = numOpt("page-imports", "5", 1);
const LIB_IMPORTS = numOpt("lib-imports", "4", 0);
const IMPORTS_P90_RATIO = numOpt("imports-p90-ratio", "2.4", 1, 20, false);
// import(): LAZY_SITES draws of a site module, mostly near the top of the library (modules
// few routes reach statically; a module drawn twice keeps both draws' targets), each adding
// LAZY_PER_SITE targets from a pool of LAZY_TARGETS. Most targets are small: 55% come from
// the lowest tenth of the library and the rest from below the middle, except
// LAZY_FEATURE_PCT percent (default 0), which sit in the upper half and import a lognormal
// number of extra modules from anywhere below them (median LAZY_EXTRA_MEDIAN, p90
// LAZY_EXTRA_P90), like a lazily loaded feature. A lazy edge may point up the index order,
// so lazy loading knots the library into cycles, as a real app's does; static imports stay
// a DAG. monolith.json's `lazy` records the site modules, calls and distinct targets made.
const LAZY_SITES = numOpt("lazy-sites", scaled(391), 0);
const LAZY_PER_SITE = numOpt("lazy-per-site", "3", 1);
const LAZY_TARGETS = numOpt("lazy-targets", scaled(437, 1), 1);
const LAZY_FEATURE_PCT = numOpt("lazy-feature-pct", "0", 0, 45);
// LAZY_CORE_SITE_PCT percent of import() sites (default 0) are drawn from the shared core
// instead of the top of the library, so most routes reach them statically and each import()
// target is reached from many routes, as in an app whose shared services load features lazily.
const LAZY_CORE_SITE_PCT = numOpt("lazy-core-site-pct", "0", 0, 100);
const LAZY_EXTRA_MEDIAN = numOpt("lazy-extra-median", "15", 1);
const LAZY_EXTRA_P90 = numOpt("lazy-extra-p90", "60", 1);
const JOBS = numOpt("jobs", scaled(87), 0);
const BABEL_PCT = numOpt("babel-pct", "4", 0, 100); // modules the Babel rule matches
const REACT_COMPILER = onOff("react-compiler", "on");
const BROWSER_MAPS = onOff("browser-source-maps", "on");
const SERVER_MAPS = onOff("server-source-maps", "on");
const STANDALONE = onOff("standalone", "on");
const NESTED_ASYNC = onOff("nested-async", "on");
const SEED = numOpt("seed", "1385", 0);
const NEXT_VERSION = opt("next", "16.5.0");
const REACT_VERSION = opt("react", "19.2.7");
const given = new Set();
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const name = a.startsWith("--") ? a.slice(2) : null;
  const refuse = (why) => {
    console.error(why);
    process.exit(1);
  };
  if (name?.includes("=")) refuse(`${a}: pass --${name.split("=")[0]} <value>`);
  if (!name || !(FLAGS.has(name) || VALUE_OPTS.has(name)))
    refuse(name ? `unknown option ${a}` : `unexpected argument ${a}`);
  if (given.has(name)) refuse(`${a} is given twice`);
  given.add(name);
  if (VALUE_OPTS.has(name)) {
    if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) refuse(`${a} needs a value`);
    i++;
  }
}
if (LINES_P90 <= LINES_MEDIAN) {
  console.error("--lines-p90 must be above --lines-median");
  process.exit(1);
}

if (existsSync(OUT)) {
  if (!statSync(OUT).isDirectory()) {
    console.error(`${OUT} is not a directory`);
    process.exit(1);
  }
  if (!flag("clean")) {
    console.error(`${OUT} exists; pass --clean to replace it`);
    process.exit(1);
  }
  const isGenerated = () => {
    try {
      return JSON.parse(readFileSync(join(OUT, "monolith.json"), "utf8")).generator === GENERATOR;
    } catch {
      return false;
    }
  };
  if (readdirSync(OUT).length && !isGenerated()) {
    console.error(
      `${OUT} is not a generated app (no monolith.json with this generator's signature); refusing to delete it`,
    );
    process.exit(1);
  }
  rmSync(OUT, { recursive: true, force: true });
}
// the signature first, so --clean can replace a run that stopped part way
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "monolith.json"), JSON.stringify({ generator: GENERATOR }) + "\n");

// mulberry32: small, fast, deterministic across node versions
let state = SEED >>> 0;
const rand = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const randInt = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1)); // inclusive
const chance = (pct) => rand() * 100 < pct;
const zipf = (n) => Math.min(n, 1 + Math.floor(Math.pow(rand(), 2.2) * n));
// a standard normal draw (Box-Muller on two uniform draws)
const normal = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
// a lognormal count with the given median and 90th percentile
const logNormal = (median, p90) =>
  Math.round(median * Math.exp((normal() * Math.log(p90 / median)) / 1.2816));
const pickDistinct = (k, draw) => {
  const s = new Set();
  for (let guard = 0; s.size < k && guard < k * 8; guard++) s.add(draw());
  return [...s];
};

const pad = (n, w) => String(n).padStart(w, "0");
const wM = String(MODULES).length;
const wD = String(DOMAINS).length;
const lib = (i) => `m${pad(i, wM)}`;
const dom = (d) => `d${pad(d, wD)}`;
const clientCount = Math.round((MODULES * CLIENT_PCT) / 100);
const serverCount = MODULES - clientCount;
const ui = (i) => `k${pad(i, wM)}`;
const domainOf = (i) => ((i - 1) % DOMAINS) + 1;
const libPath = (i) => `src/lib/${dom(domainOf(i))}/${lib(i)}`;

let files = 0;
let tsFiles = 0;
let lines = 0;
function emit(rel, text) {
  if (/\.tsx?$/.test(rel)) tsFiles++;
  const p = join(OUT, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  files++;
  lines += text.split("\n").length - 1;
}

// Code that reads like product code: interfaces, a constant table, async functions with
// branches, string templates and object spreads. `tag` makes identifiers unique; the body
// grows in whole functions to the count that brings the file nearest `target` lines, its
// entry and the caller's `overhead` lines (imports) included. A file has at least one
// function, so the shortest is about 50 lines.
function body(tag, target, { client = false, deps = "", overhead = 0 } = {}) {
  const out = [];
  out.push(`export interface ${tag}Record {
  id: string;
  kind: "draft" | "active" | "archived";
  owner: string;
  weight: number;
  tags: string[];
  meta?: Record<string, string | number>;
}
`);
  out.push(`export const ${tag}_DEFAULTS: ${tag}Record = {
  id: "${tag}-0",
  kind: "draft",
  owner: "system",
  weight: ${randInt(1, 99)},
  tags: ["${tag}", "seed-${randInt(1, 999)}"],
};
`);
  let n = out.join("\n").split("\n").length + overhead + (client ? 4 : 13);
  let f = 0;
  // at least one function: the entry below calls them all
  for (;;) {
    const k = randInt(2, 9);
    const fn = client
      ? `export function ${tag}_view${f}(records: ${tag}Record[], filter = "${tag}-${f}"): string[] {
  const seen = new Map<string, number>();
  for (const r of records) {
    if (!r.tags.includes(filter) && r.weight % ${k} !== 0) continue;
    seen.set(r.owner, (seen.get(r.owner) ?? 0) + r.weight);
  }
  return [...seen.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([owner, w]) => \`\${owner}:\${w.toFixed(${randInt(0, 3)})}\`);
}
`
      : `export async function ${tag}_step${f}(
  input: ${tag}Record[],
  opts: { limit?: number; kind?: ${tag}Record["kind"] } = {},
): Promise<{ total: number; picked: ${tag}Record[]; note: string }> {
  const limit = opts.limit ?? ${randInt(5, 500)};
  const picked: ${tag}Record[] = [];
  let total = ${randInt(0, 50)};
  for (const r of input) {
    if (opts.kind && r.kind !== opts.kind) continue;
    switch (r.kind) {
      case "draft":
        total += r.weight * ${k};
        break;
      case "active":
        total ^= r.weight + r.tags.length;
        break;
      default:
        total = (total + ${randInt(1, 9999)}) % ${randInt(10000, 99999)};
    }
    if (picked.length < limit) picked.push({ ...r, meta: { ...r.meta, step: ${f} } });
  }
  try {
    if (total < 0) throw new Error(\`${tag} step ${f}: negative total \${total}\`);
  } catch (e) {
    return { total: 0, picked: [], note: String(e) };
  }
  return { total, picked, note: \`${tag}:${f}:\${picked.length}\` };
}
`;
    const len = fn.split("\n").length;
    if (f > 0 && n + len / 2 > target) break;
    out.push(fn);
    n += len;
    f++;
  }
  // the entry importers call: it uses every function above, so a production build keeps the
  // whole module (product code is used; generated code that only exported would be shaken out).
  // A server entry runs its steps on the first call and returns that promise to every later
  // call, whatever its input, so a server process does each module's work once, not once per
  // import path to it.
  out.push(
    client
      ? `export function ${tag}_viewAll(records: ${tag}Record[], filter: string): string[] {
  return [${Array.from({ length: f }, (_, k) => `...${tag}_view${k}(records, filter)`).join(", ")}];
}
`
      : `let ${tag}_once: Promise<{ total: number; picked: ${tag}Record[]; note: string }> | undefined;
export function ${tag}_entry(input: ${tag}Record[]): Promise<{ total: number; picked: ${tag}Record[]; note: string }> {
  ${tag}_once ??= (async () => {
    const parts = await Promise.all([${Array.from({ length: f }, (_, k) => `${tag}_step${k}(input)`).join(", ")}]);
    return {
      total: parts.reduce((t, p) => t + p.total, 0)${deps ? ` + ${deps}` : ""},
      picked: parts.flatMap((p) => p.picked),
      note: parts.map((p) => p.note).join(","),
    };
  })();
  return ${tag}_once;
}
`,
  );
  return { text: out.join("\n"), fns: f };
}

// a module's import count: lognormal around the median, p90 at median * IMPORTS_P90_RATIO
const importCount = (median) =>
  median === 0 ? 0 : Math.max(0, logNormal(median, median * IMPORTS_P90_RATIO));
const sizeOf = () => Math.max(12, logNormal(LINES_MEDIAN, LINES_P90));
// Every server module exports `<lib>_entry` and every client module `<ui>_viewAll`.
const libCall = (i) => `${lib(i)}_entry`;
const uiName = (i) => `K${pad(i, wM)}`;

// --- src/lib: server library -------------------------------------------------------------
// module i imports lower-index modules: its own domain first, then zipf picks over the library
const libImports = (i, k) =>
  i <= 2
    ? []
    : pickDistinct(k, () => {
        if (chance(60)) {
          const d = domainOf(i);
          const sameDomain = Math.floor((i - d) / DOMAINS); // how many lower modules share d
          if (sameDomain > 0) return d + DOMAINS * randInt(0, sameDomain - 1);
        }
        return zipf(i - 1);
      }).filter((x) => x < i);
// each catalog is imported by one library module, a zipf pick (a core module)
const catalogsOf = new Map();
for (let c = 1; c <= CATALOGS; c++) {
  const owner = zipf(serverCount);
  catalogsOf.set(owner, [...(catalogsOf.get(owner) || []), c]);
}
// a module from the lowest tenth of the library (the core, whose closures are small)
const low = () => randInt(1, Math.ceil(serverCount / 10));
const extraOf = new Map(); // feature target -> how many extra modules it imports
const targetPool = pickDistinct(Math.min(LAZY_TARGETS, serverCount - 10), () => {
  if (chance(55)) return Math.max(11, low());
  if (!chance((LAZY_FEATURE_PCT * 100) / 45))
    return randInt(Math.ceil(serverCount / 10), Math.ceil(serverCount / 2));
  const t = randInt(Math.ceil(serverCount / 2), serverCount);
  extraOf.set(t, logNormal(LAZY_EXTRA_MEDIAN, LAZY_EXTRA_P90));
  return t;
});
const lazyOf = new Map();
// a small app (ten server modules or fewer) has no targets, and so no lazy sites
for (let k = 0; targetPool.length && k < LAZY_SITES; k++) {
  const site = LAZY_CORE_SITE_PCT > 0 && chance(LAZY_CORE_SITE_PCT) ? zipf(serverCount) : serverCount + 1 - zipf(serverCount);
  const picks = pickDistinct(LAZY_PER_SITE, () => targetPool[randInt(0, targetPool.length - 1)]);
  lazyOf.set(
    site,
    [...new Set([...(lazyOf.get(site) || []), ...picks])].filter((t) => t !== site),
  );
}
for (let i = 1; i <= serverCount; i++) {
  const extra = extraOf.get(i) || 0;
  const deps = [
    ...new Set([
      ...libImports(i, importCount(LIB_IMPORTS)),
      ...pickDistinct(Math.min(extra, i - 1), () => randInt(1, i - 1)),
    ]),
  ];
  const lazy = lazyOf.get(i) || [];
  const tag = lib(i);
  const from = (j) => {
    const rel = `../${dom(domainOf(j))}/${lib(j)}`;
    return domainOf(j) === domainOf(i) ? `./${lib(j)}` : rel;
  };
  const cats = catalogsOf.get(i) || [];
  const imports = [
    ...deps.map((d) => `import { ${libCall(d)} } from "${from(d)}";`),
    ...cats.map((c) => `import { catalog${c}Lookup } from "../catalog/c${c}";`),
  ].join("\n");
  // the entry calls every static dependency and loads every import() target (using its
  // namespace, so no export is shaken out), so the whole reachable library lands in the routes
  // that reach this module. It does not call a lazy target's entry: lazy edges form cycles.
  const uses = [
    ...deps.map((d) => `(await ${libCall(d)}([])).total`),
    ...lazy.map((d) => `Object.keys(await import("${from(d)}")).length`),
    ...cats.map((c) => `(catalog${c}Lookup("c${c}.${i}")?.weight ?? 0)`),
  ];
  const babel = chance(BABEL_PCT) ? `// @babel-marker\n` : "";
  const overhead = deps.length + cats.length + (babel ? 1 : 0) + 1;
  const { text } = body(tag, sizeOf(), { deps: uses.join(" + "), overhead });
  emit(`${libPath(i)}.ts`, `${babel}${imports}\n\n${text}`);
}

// --- src/lib/catalog: large generated tables ----------------------------------------------
for (let c = 1; c <= CATALOGS; c++) {
  const rows = Math.max(10, Math.round(CATALOG_LINES * (0.4 + rand() * 1.2)));
  const body_ = Array.from(
    { length: rows },
    (_, r) =>
      `  { key: "c${c}.${r}", module: "${lib(randInt(1, serverCount))}", depends: [${Array.from({ length: randInt(0, 4) }, () => `"${lib(randInt(1, serverCount))}"`).join(", ")}], weight: ${randInt(0, 9999)} },`,
  );
  emit(
    `src/lib/catalog/c${c}.ts`,
    `export interface CatalogRow { key: string; module: string; depends: string[]; weight: number }\n\nexport const CATALOG_${c}: CatalogRow[] = [\n${body_.join("\n")}\n];\n\nexport function catalog${c}Lookup(key: string): CatalogRow | undefined {\n  return CATALOG_${c}.find((r) => r.key === key);\n}\n`,
  );
}

// --- src/ui: client components --------------------------------------------------------------
for (let i = 1; i <= clientCount; i++) {
  const deps = i > 2 ? pickDistinct(Math.min(importCount(2), i - 1), () => zipf(i - 1)) : [];
  const tag = ui(i);
  const babel = chance(BABEL_PCT) ? `// @babel-marker\n` : "";
  const overhead = deps.length * 2 + (babel ? 1 : 0) + 13;
  const { text } = body(tag, sizeOf(), { client: true, overhead });
  emit(
    `src/ui/${tag}.tsx`,
    `${babel}"use client";
import { useMemo, useState } from "react";
${deps.map((d) => `import { ${uiName(d)} } from "./${ui(d)}";`).join("\n")}

${text}
export function ${uiName(i)}({ label, rows = [] }: { label: string; rows?: ${tag}Record[] }) {
  const [open, setOpen] = useState(false);
  const shown = useMemo(() => ${tag}_viewAll(rows, label), [rows, label]);
  return (
    <section data-k="${tag}" onClick={() => setOpen(!open)}>
      <h4>{label}</h4>
      {open && shown.map((s) => <p key={s}>{s}</p>)}
${deps.map((d) => `      <${uiName(d)} label={label + "-${d}"} />`).join("\n")}
    </section>
  );
}
`,
  );
}

// --- src/jobs: a registry that loads each job with import() ---------------------------------
const wJ = String(Math.max(JOBS, 1)).length;
const job = (j) => `j${pad(j, wJ)}`;
for (let j = 1; j <= JOBS; j++) {
  const deps = pickDistinct(randInt(2, 6), low);
  const { text } = body(job(j), sizeOf(), { overhead: deps.length + 6 });
  emit(
    `src/jobs/${job(j)}.ts`,
    `${deps.map((d) => `import { ${libCall(d)} } from "../lib/${dom(domainOf(d))}/${lib(d)}";`).join("\n")}

${text}
export async function run(payload: unknown): Promise<number> {
  void payload;
  return (await ${job(j)}_entry([])).total + ${deps.map((d) => `(await ${libCall(d)}([])).total`).join(" + ")};
}
`,
  );
}
if (JOBS)
  emit(
    "src/jobs/registry.ts",
    `export const JOBS: Record<string, () => Promise<{ run(payload: unknown): Promise<number> }>> = {
${Array.from({ length: JOBS }, (_, k) => `  ${job(k + 1)}: () => import("./${job(k + 1)}"),`).join("\n")}
};

export async function dispatch(name: string, payload: unknown): Promise<number> {
  const load = JOBS[name];
  if (!load) throw new Error(\`unknown job \${name}\`);
  return (await load()).run(payload);
}
`,
  );

// --- app/ -------------------------------------------------------------------------------------
emit(
  "app/layout.tsx",
  `${clientCount ? `import { ${uiName(1)} } from "@/ui/${ui(1)}";\n` : ""}
export const metadata = { title: "apiapp" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        ${clientCount ? `<${uiName(1)} label="root" />` : ""}
        {children}
      </body>
    </html>
  );
}
`,
);
emit(
  "app/page.tsx",
  `export default function Home() {
  return <main>apiapp</main>;
}
`,
);
for (let s = 1; s <= SECTIONS; s++) {
  const k = clientCount ? zipf(clientCount) : 0;
  emit(
    `app/(app)/s${s}/layout.tsx`,
    `${k ? `import { ${uiName(k)} } from "@/ui/${ui(k)}";\n` : ""}
export default function SectionLayout({ children }: { children: React.ReactNode }) {
  return (
    <div data-section="s${s}">
      ${k ? `<${uiName(k)} label="s${s}" />` : ""}
      {children}
    </div>
  );
}
`,
  );
}

let pages = 1; // app/page.tsx
let handlers = 0;
let registryRoutes = 0;
for (let r = 1; r <= ROUTES; r++) {
  const dynamic = chance(DYNAMIC_PCT);
  if (chance(HANDLER_PCT)) {
    handlers++;
    const d = (r % DOMAINS) + 1;
    const deps = pickDistinct(Math.max(1, importCount(HANDLER_IMPORTS)), () => {
      if (chance(50)) {
        const same = Math.floor((serverCount - d) / DOMAINS);
        if (same > 0) return d + DOMAINS * randInt(0, same);
      }
      return zipf(serverCount);
    }).filter((x) => x <= serverCount);
    const useJobs = JOBS && chance(10);
    if (useJobs) registryRoutes++;
    const imports = [
      ...deps.map((x) => `import { ${libCall(x)} } from "@/lib/${dom(domainOf(x))}/${lib(x)}";`),
      ...(useJobs ? [`import { dispatch } from "@/jobs/registry";`] : []),
    ].join("\n");
    const sum = deps.map((x) => `(await ${libCall(x)}([])).total`).join(" + ");
    const params = dynamic
      ? `_req: Request, { params }: { params: Promise<{ id: string }> }`
      : `_req: Request`;
    const id = dynamic ? `(await params).id` : `"h${r}"`;
    emit(
      `app/api/(v1)/${dom(d)}/h${r}/${dynamic ? "[id]/" : ""}route.ts`,
      `${imports}

export async function GET(${params}) {
  const id = ${id};
  return Response.json({ route: ${r}, id, total: ${sum} });
}

export async function POST(req: Request) {
  const body = (await req.json()) as { job?: string };
  ${useJobs ? `const ran = body.job ? await dispatch(body.job, body) : 0;` : "const ran = 0;"}
  return Response.json({ route: ${r}, ran, echo: body });
}
`,
    );
    continue;
  }
  pages++;
  const s = (r % SECTIONS) + 1;
  const n = Math.max(1, importCount(PAGE_IMPORTS));
  const serverDeps = pickDistinct(Math.ceil(n / 2), () => zipf(serverCount));
  const clientDeps = clientCount
    ? pickDistinct(Math.floor(n / 2) || 1, () => randInt(1, clientCount))
    : [];
  const imports = [
    ...serverDeps.map(
      (x) => `import { ${libCall(x)} } from "@/lib/${dom(domainOf(x))}/${lib(x)}";`,
    ),
    ...clientDeps.map((x) => `import { ${uiName(x)} } from "@/ui/${ui(x)}";`),
  ].join("\n");
  const sig = dynamic
    ? `export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id;`
    : `export default async function Page() {
  const id = "p${r}";`;
  emit(
    `app/(app)/s${s}/p${r}/${dynamic ? "[id]/" : ""}page.tsx`,
    `${imports}

export const metadata = { title: "p${r}" };

${sig}
  const total = ${serverDeps.map((x) => `(await ${libCall(x)}([])).total`).join(" + ") || "0"};
  return (
    <main data-id={id} data-total={total}>
${clientDeps.map((x) => `      <${uiName(x)} label={id} />`).join("\n")}
    </main>
  );
}
`,
  );
}

// --- the Babel plugin the content-gated rule runs --------------------------------------------
// Visits every node of a matched file and records the count in a leading comment, so the pass
// costs what a real per-file Babel transform costs (parse, traverse, generate).
emit(
  "babel/marker-plugin.cjs",
  `module.exports = function markerPlugin() {
  return {
    visitor: {
      Program: {
        exit(path) {
          let nodes = 0;
          path.traverse({ enter() { nodes++; } });
          path.addComment("leading", \` babel-marker nodes=\${nodes} \`);
        },
      },
    },
  };
};
`,
);

// --- project files ----------------------------------------------------------------------------
const devDependencies = {
  typescript: "6.0.3",
  "@types/react": "19.2.17",
  "@types/node": "25.9.12",
  ...(REACT_COMPILER ? { "babel-plugin-react-compiler": "1.0.0" } : {}),
  ...(BABEL_PCT
    ? { "babel-loader": "10.0.0", "@babel/core": "7.28.5", "@babel/preset-typescript": "7.28.5" }
    : {}),
};
emit(
  "package.json",
  JSON.stringify(
    {
      name: "@demo/apiapp",
      version: "0.0.0",
      private: true,
      scripts: {
        build: "next build",
        "build:compile": "next build --experimental-build-mode=compile",
      },
      dependencies: { next: NEXT_VERSION, react: REACT_VERSION, "react-dom": REACT_VERSION },
      devDependencies,
    },
    null,
    2,
  ) + "\n",
);
const babelRule = BABEL_PCT
  ? `
    rules: {
      ...Object.fromEntries(
        ["*.ts", "*.tsx"].map((glob) => [
          glob,
          [
            {
              condition: { all: [{ not: "foreign" }, { content: /@babel-marker/ }] },
              loaders: [
                {
                  loader: "babel-loader",
                  options: {
                    babelrc: false,
                    configFile: false,
                    presets: [["@babel/preset-typescript", { isTSX: glob === "*.tsx", allExtensions: true }]],
                    plugins: [path.join(__dirname, "babel/marker-plugin.cjs")],
                  },
                },
              ],
            },
          ],
        ]),
      ),
    },`
  : "";
emit(
  "next.config.ts",
  `import type { NextConfig } from "next";
import path from "node:path";

// MONOLITH_DIST_DIR lets parallel builds of one tree write separate outputs;
// MONOLITH_BUILD_ID pins the build id so two builds' outputs can be compared;
// MONOLITH_TP_FS_CACHE=0 turns off Turbopack's persistent cache for the build.
const config: NextConfig = {
  distDir: process.env.MONOLITH_DIST_DIR || ".next",
  generateBuildId: async () => process.env.MONOLITH_BUILD_ID || null,
  typescript: { ignoreBuildErrors: true },
${STANDALONE ? `  output: "standalone",\n` : ""}${REACT_COMPILER ? `  reactCompiler: true,\n` : ""}${BROWSER_MAPS ? `  productionBrowserSourceMaps: true,\n` : ""}  experimental: {
    turbopackFileSystemCacheForBuild: process.env.MONOLITH_TP_FS_CACHE !== "0",
${SERVER_MAPS ? `    serverSourceMaps: true,\n` : ""}${NESTED_ASYNC ? `    turbopackServerSideNestedAsyncChunking: true,\n` : ""}${BABEL_PCT ? `    turbopackUseBuiltinBabel: false,\n` : ""}  },
  turbopack: {
    root: __dirname,${babelRule}
  },
};

export default config;
`,
);
emit(
  "tsconfig.json",
  JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        lib: ["dom", "dom.iterable", "esnext"],
        strict: true,
        noEmit: true,
        module: "esnext",
        moduleResolution: "bundler",
        jsx: "react-jsx",
        skipLibCheck: true,
        isolatedModules: true,
        paths: { "@/*": ["./src/*"] },
        plugins: [{ name: "next" }],
      },
      include: ["**/*.ts", "**/*.tsx"],
      exclude: ["node_modules"],
    },
    null,
    2,
  ) + "\n",
);
emit(".gitignore", "node_modules/\n.next*/\nnext-env.d.ts\n");

const summary = {
  generator: GENERATOR,
  out: OUT,
  files,
  tsFiles,
  lines,
  routes: pages + handlers,
  pages,
  handlers,
  registryRoutes,
  layouts: SECTIONS + 1,
  serverModules: serverCount,
  clientModules: clientCount,
  catalogs: CATALOGS,
  jobs: JOBS,
  lazy: {
    siteModules: lazyOf.size,
    calls: [...lazyOf.values()].reduce((t, v) => t + v.length, 0),
    distinctTargets: new Set([...lazyOf.values()].flat()).size,
  },
  options: {
    routes: ROUTES,
    handlerPct: HANDLER_PCT,
    dynamicPct: DYNAMIC_PCT,
    sections: SECTIONS,
    modules: MODULES,
    domains: DOMAINS,
    linesMedian: LINES_MEDIAN,
    linesP90: LINES_P90,
    catalogs: CATALOGS,
    catalogLines: CATALOG_LINES,
    clientPct: CLIENT_PCT,
    handlerImports: HANDLER_IMPORTS,
    pageImports: PAGE_IMPORTS,
    libImports: LIB_IMPORTS,
    importsP90Ratio: IMPORTS_P90_RATIO,
    lazySites: LAZY_SITES,
    lazyPerSite: LAZY_PER_SITE,
    lazyTargets: LAZY_TARGETS,
    lazyFeaturePct: LAZY_FEATURE_PCT,
    lazyCoreSitePct: LAZY_CORE_SITE_PCT,
    lazyExtraMedian: LAZY_EXTRA_MEDIAN,
    lazyExtraP90: LAZY_EXTRA_P90,
    jobs: JOBS,
    babelPct: BABEL_PCT,
    reactCompiler: REACT_COMPILER,
    browserSourceMaps: BROWSER_MAPS,
    serverSourceMaps: SERVER_MAPS,
    standalone: STANDALONE,
    nestedAsync: NESTED_ASYNC,
  },
  seed: SEED,
  next: NEXT_VERSION,
  react: REACT_VERSION,
};
writeFileSync(join(OUT, "monolith.json"), JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify(summary));
