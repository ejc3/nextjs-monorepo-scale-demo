#!/usr/bin/env node
// The one edit of `drift.mjs --edit import --points 1` (scripts/turbopack-gym/drift.mjs: editTargets with n = 1,
// editText with kind "import"), reproduced standalone. Prints what it changed as JSON.
//   node edit.mjs <app dir>
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const app = process.argv[2];
const MARK = "-drift";
const fdir = join(app, "src", "features");
const features = readdirSync(fdir).filter((d) => /^f\d+$/.test(d)).sort();
const f = features[0];
const mod = readdirSync(join(fdir, f)).filter((m) => /^m\d+\.tsx?$/.test(m)).sort()[0];
const id = `${f}${mod.replace(/\.tsx?$/, "")}`;
const path = join(fdir, f, mod);
const from = `label: "${id}-0"`;
const utils = readdirSync(join(app, "src", "lib")).filter((x) => /^u\d+\.ts$/.test(x)).sort().map((x) => x.slice(0, -3));
const text = readFileSync(path, "utf8");
if (text.split(from).length !== 2 || text.includes("drift")) throw new Error(`${path} is not as generated`);
if (!text.includes(`export const ${id}_TABLE`)) throw new Error(`${path} has no ${id}_TABLE`);
let out = text.replace(from, from.slice(0, -1) + MARK + '"');
let j = 11 % utils.length; // k = 0: (k * 37 + 11) % utils.length
while (text.includes(`"@/lib/${utils[j]}"`)) j = (j + 1) % utils.length;
const u = utils[j];
out += `\nimport { ${u}_fn0 as ${id}_drift_fn } from "@/lib/${u}";\n` + `export const ${id}_drift = () => ${id}_drift_fn(${id}_TABLE);\n`;
writeFileSync(path, out);
console.log(JSON.stringify({ module: `src/features/${f}/${mod}`, id, labelFrom: `${id}-0`, labelTo: `${id}-0${MARK}`, newImport: `@/lib/${u}`, importedName: `${u}_fn0`, newExport: `${id}_drift` }));
