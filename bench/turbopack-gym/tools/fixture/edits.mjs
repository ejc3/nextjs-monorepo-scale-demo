// The source edits fixture-bench.mjs measures. Each returns { files: [[relative path, new content | null]], what }:
// content replaces or creates the file; the runner journals the originals and restores them.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { editTargets, editText, utilsOf } from "../../../../scripts/turbopack-gym/drift.mjs";

const read = (app, rel) => readFileSync(join(app, rel), "utf8");
const once = (text, from, to, rel) => {
  if (text.split(from).length !== 2) throw new Error(`${rel}: expected one "${from}"`);
  return text.replace(from, to);
};
function pages(app) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name === "page.tsx") out.push(relative(app, join(dir, e.name)));
    }
  };
  walk(join(app, "app"));
  return out.sort();
}

// vercel/next.js bench/large-app-router: a page that is not a [slug] page gains an import of a 'use client'
// component of the shared library that other pages already import and it does not, and renders it. The edit
// vercel/next.js#101627 calls "one page imports an already-used 'use client' component".
function fixtureClientImport(app) {
  const all = pages(app).filter((p) => !p.includes("["));
  const page = all.find((p) => p.split("/").length === 4); // app/<section>/<route>/page.tsx
  const text = read(app, page);
  const imp = /import \{ (C\d+) \} from '@\/components\/(c\d+)\/C\d+'/g;
  const own = new Set([...text.matchAll(imp)].map((m) => m[1]));
  const used = new Map();
  for (const p of all)
    if (p !== page) for (const m of read(app, p).matchAll(imp)) used.set(m[1], m[2]);
  const pick = [...used.keys()]
    .filter((c) => !own.has(c))
    .sort((x, y) => Number(x.slice(1)) - Number(y.slice(1)))
    .find((c) => read(app, `components/${used.get(c)}/${c}.tsx`).startsWith("'use client'"));
  if (!pick) throw new Error("no already-used client component to import");
  let out = once(
    text,
    "import { Widget } from './widget'\n",
    `import { Widget } from './widget'\nimport { ${pick} } from '@/components/${used.get(pick)}/${pick}'\n`,
    page,
  );
  out = once(
    out,
    "      <Widget initial=",
    `      <${pick} title="fixture edit" count={1} />\n      <Widget initial=`,
    page,
  );
  return {
    files: [[page, out]],
    what: `${page} imports and renders ${pick}, a 'use client' component other pages already import`,
  };
}

// The gym's monolith. (a) a page gains an import of an already-used 'use client' UI component through the UI
// barrel and renders it; (b) one new route: a copy of an existing page under a new directory; (c) the body of a
// shared section layout changes, with no change to its imports.
const MONO_PAGE = "app/(g1)/g1s1/p192/page.tsx";
function monoClientImport(app) {
  const text = read(app, MONO_PAGE);
  if (!read(app, "src/ui/C001.tsx").startsWith('"use client"'))
    throw new Error("C001 is not a client component");
  if (text.includes("@/ui")) throw new Error(`${MONO_PAGE} already imports the UI kit`);
  let out = once(
    text,
    "\nexport const metadata",
    `import { C001 } from "@/ui";\n\nexport const metadata`,
    MONO_PAGE,
  );
  out = once(out, "    <main>\n", `    <main>\n      <C001 label="fixture-edit" />\n`, MONO_PAGE);
  return {
    files: [[MONO_PAGE, out]],
    what: `${MONO_PAGE} imports C001 from "@/ui" (a 'use client' component used across the app) and renders it`,
  };
}
function monoNewRoute(app) {
  const to = "app/(g1)/g1s1/p192x/page.tsx";
  if (existsSync(join(app, to))) throw new Error(`${to} exists`);
  const text = once(read(app, MONO_PAGE), 'title: "p192"', 'title: "p192x"', MONO_PAGE);
  return {
    files: [[to, text]],
    created: ["app/(g1)/g1s1/p192x"],
    what: `new route ${to}, a copy of ${MONO_PAGE} with another title`,
  };
}
// Controls for the new route: the same kind of copy, placed where its route path sorts after that of every
// other static page below the root, or before them (the root page, pages under [id] and route handlers are
// not compared). Chunk groups are numbered in route order.
const routePath = (page) =>
  page
    .split("/")
    .slice(1, -1)
    .filter((seg) => !/^\(.*\)$/.test(seg))
    .join("/");
function monoNewRouteAt(app, last) {
  const sorted = pages(app)
    .filter((p) => p.split("/").length > 2 && !p.includes("["))
    .sort((x, y) => (routePath(x) < routePath(y) ? -1 : routePath(x) > routePath(y) ? 1 : 0));
  const from = last ? sorted.at(-1) : sorted[0];
  const dir = from.split("/").slice(0, -1);
  const name = dir.at(-1);
  const copy = last ? `${name}zz` : `0${name}`;
  const to = [...dir.slice(0, -1), copy, "page.tsx"].join("/");
  if (existsSync(join(app, to))) throw new Error(`${to} exists`);
  const text = once(read(app, from), `title: "${name}"`, `title: "${copy}"`, from);
  return {
    files: [[to, text]],
    created: [to.split("/").slice(0, -1).join("/")],
    what: `new route ${to}, a copy of ${from} with another title; its route path sorts ${last ? "after" : "before"} that of every other static page below the root`,
  };
}
function monoLayoutBody(app) {
  const rel = "app/(g1)/g1s11/layout.tsx";
  const text = read(app, rel);
  const m = text.match(/Entry id=\{(\d+)\} \/>/);
  if (!m) throw new Error(`${rel}: no entry to edit`);
  return {
    files: [[rel, text.replace(m[0], m[0].replace(m[1], String(Number(m[1]) + 1)))]],
    what: `${rel}: one prop value in the section layout's body changes (${m[1]} to ${Number(m[1]) + 1}); its imports do not`,
  };
}

// drift.mjs's import edit at N = 1: its first feature module gains an import of a util it did not import, used
// by a new export, and its label changes.
function monoUtilImport(app) {
  const [target] = editTargets(app, 1);
  const rel = relative(app, target.path);
  return {
    files: [[rel, editText(read(app, rel), target, "import", utilsOf(app))]],
    what: `${rel} gains an import of a util it did not import, used by a new export (drift.mjs's import edit, N = 1)`,
  };
}

// A chain of edits for successive builds: step i gives one more page of the monolith's first section the client
// import above. Each step edits its own file, so the steps apply on top of each other.
export function chainEdits(app, k) {
  const dir = "app/(g1)/g1s1";
  const steps = [];
  for (const p of pages(app).filter((x) => x.startsWith(dir + "/"))) {
    const text = read(app, p);
    if (text.includes("@/ui") || text.split("\nexport const metadata").length !== 2) continue;
    if (text.split("    <main>\n").length !== 2) continue;
    const out = text
      .replace("\nexport const metadata", `import { C001 } from "@/ui";\n\nexport const metadata`)
      .replace("    <main>\n", `    <main>\n      <C001 label="chain-edit" />\n`);
    steps.push({ files: [[p, out]], what: `${p} imports C001 from "@/ui" and renders it` });
    if (steps.length === k) return steps;
  }
  throw new Error(`${dir} has ${steps.length} pages to edit, ${k} asked`);
}

export const EDITS = {
  "fixture-client-import": fixtureClientImport,
  "client-import": monoClientImport,
  "new-route": monoNewRoute,
  "new-route-last": (app) => monoNewRouteAt(app, true),
  "new-route-first": (app) => monoNewRouteAt(app, false),
  "layout-body": monoLayoutBody,
  "util-import": monoUtilImport,
};
