// One part of bench.mjs's outputFilesParallel: hashes the entries listed in a JSON file (paths
// relative to the output directory) and prints their tuples as JSON.
//
//   node scripts/turbopack-gym/fingerprint-worker.mjs <distDir> <entries.json>
import { readFileSync } from "node:fs";
import { hashEntry, normalizer } from "./bench.mjs";

const [distDir, list] = process.argv.slice(2);
const norm = normalizer(distDir.split("/").at(-1));
const entries = JSON.parse(readFileSync(list, "utf8"));
process.stdout.write(JSON.stringify(entries.map((e) => hashEntry(distDir, norm, e))));
