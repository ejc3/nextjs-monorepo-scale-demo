// The one change to the maintainers' fixture so it builds outside the next.js workspace: its `next` dependency is
// `workspace:*` there, and react comes from the workspace root. Pin next to the measured release and react /
// react-dom to the versions the gym's own app installs, with that app's devDependencies (TypeScript and types).
// Nothing else in the fixture is touched.
//   node fixture-setup.mjs <fixture dir> <an installed gym app>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [dir, gymApp] = process.argv.slice(2);
const v = (p) => JSON.parse(readFileSync(join(gymApp, "node_modules", p, "package.json"), "utf8")).version;
const f = join(dir, "package.json");
const pkg = JSON.parse(readFileSync(f, "utf8"));
if (pkg.dependencies.next !== "workspace:*") throw new Error(`unexpected next dependency ${pkg.dependencies.next}`);
pkg.dependencies.next = v("next");
pkg.dependencies.react = v("react");
pkg.dependencies["react-dom"] = v("react-dom");
// the workspace root also provides TypeScript and the React types that `next build` asks for when it finds .tsx files
const gymPkg = JSON.parse(readFileSync(join(gymApp, "package.json"), "utf8"));
Object.assign(pkg.devDependencies, gymPkg.devDependencies);
writeFileSync(f, JSON.stringify(pkg, null, 2) + "\n");
console.log(JSON.stringify({ ...pkg.dependencies, ...pkg.devDependencies }));
