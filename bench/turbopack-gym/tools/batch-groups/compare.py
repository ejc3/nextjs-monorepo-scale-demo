#!/usr/bin/env python3
"""Assemble bench/turbopack-canary-batch-groups.json: the batch groups of a cold build and of the warm build after
one util import, as dump.patch writes them (TURBOPACK_DUMP_BATCH_GROUPS), compared per binding.

  compare.py --runs <runs dir> --out <file> <binding>=<seed run id>,<seed dump>,<warm run id>,<warm dump> ...

A batch group is its chunk groups (the dump's hash of the bitset) and its items in order; the dump prints a batch
as its size and first module, and only groups of two items or more (a single item gets no group). Per binding the record
gives the groups that are equal before and after, and for each of the others whether a group with the same chunk
groups and the same set of items exists after the edit in another order. Refused: runs of more than one boot or
of a shared box, a binding whose source is not the one canary-bindings.json lists, a dump with more than one
compute_module_batches call. Machine fields come from the runs; a boot id is never written.
"""
import argparse, collections, json, os, re

ap = argparse.ArgumentParser()
ap.add_argument("--runs", required=True)
ap.add_argument("--out", required=True)
ap.add_argument("pairs", nargs="+")
a = ap.parse_args()
MAP = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "canary-bindings.json")))
machines = []


def run(run_id, binding):
    r = json.load(open(os.path.join(a.runs, run_id, "run.json")))
    entry, src = MAP["bindings"].get(re.sub(r"-(ship|fp)\b", "", binding)), r["bindingSource"]
    if r["binding"] != binding or entry is None or src["diffSha256"] != entry["diffSha256"] or src["head"] != MAP["head"]:
        raise SystemExit(f"run {run_id} is not a build of {binding} as canary-bindings.json lists it")
    machines.append(r["machine"])
    return r, {"head": src["head"], "diffSha256": src["diffSha256"], "profile": src.get("profile"), "patches": entry["patches"]}


def load(path):
    calls, group = [], None
    for line in open(path):
        line = line.rstrip("\n")
        if line.startswith("=== "):
            calls.append([])
        elif line.startswith("G "):
            _first, _items, n, bits = line[2:].rsplit(" ", 3)
            group = {"bits": bits.split("=", 1)[1], "chunkGroups": int(n.split("=", 1)[1]), "items": []}
            calls[-1].append(group)
        elif line.startswith("  "):
            group["items"].append(line[2:])
    if len(calls) != 1:
        raise SystemExit(f"{path}: {len(calls)} compute_module_batches calls; one is expected")
    return calls[0]


bindings = []
for pair in a.pairs:
    binding, rest = pair.split("=", 1)
    seed_id, seed_dump, warm_id, warm_dump = rest.split(",")
    seed_run, source = run(seed_id, binding)
    warm_run, _ = run(warm_id, binding)
    before, after = load(seed_dump), load(warm_dump)
    key = lambda g: (g["bits"], tuple(g["items"]))
    kb, ka = collections.Counter(map(key, before)), collections.Counter(map(key, after))
    lost, new = [g for g in before if key(g) not in ka], [g for g in after if key(g) not in kb]
    reordered = []
    for g in lost:
        h = next((h for h in new if h["bits"] == g["bits"] and sorted(h["items"]) == sorted(g["items"])), None)
        if h is None:
            continue
        new.remove(h)
        at = {x: i for i, x in enumerate(h["items"])}
        places, item = max((abs(at[x] - i), x) for i, x in enumerate(g["items"]))
        reordered.append(
            {
                "chunkGroups": g["chunkGroups"],
                "items": len(g["items"]),
                "positionsDiffering": sum(x != y for x, y in zip(g["items"], h["items"])),
                "itemMovedFarthest": re.sub(r"^\S+ ", "", item),
                "itsPlacesEarlier": g["items"].index(item) - at[item],
                "firstItem": re.sub(r"^\S+ ", "", g["items"][0]),
            }
        )
    bindings.append(
        {
            "binding": binding,
            "bindingSource": source,
            "coldBuild": {"appTree": seed_run["appHash"], "groups": len(before)},
            "warmBuildAfterOneImport": {"appTree": warm_run["appHash"], "groups": len(after)},
            "groupsEqual": sum((kb & ka).values()),
            "groupsWithTheSameItemsInAnotherOrder": reordered,
            "otherGroupsGone": len(lost) - len(reordered),
            "otherGroupsNew": len(new),
        }
    )
if any(m.get("sharedBox") for m in machines) or any(m != machines[0] for m in machines):
    raise SystemExit("the runs are not of one boot of one dedicated machine")
if len({b["coldBuild"]["appTree"] for b in bindings}) != 1 or len({b["warmBuildAfterOneImport"]["appTree"] for b in bindings}) != 1:
    raise SystemExit("the bindings did not build the same trees")
rec = {
    "generator": "bench/turbopack-gym/tools/batch-groups/compare.py",
    "what": "the batch groups (compute_module_batches) of a cold build and of the warm build after one util import, "
    "vercel/next.js v16.6.0-canary.1 with tools/batch-groups/dump.patch, next.js's release profile; one build each",
    "machine": {k: v for k, v in machines[0].items() if k not in ("boot", "buildNode")},
    "note": "a group is its chunk groups and its items in order; the dump prints both, for every ModuleBatchGroup that "
    "compute_module_batches creates (two items or more; a single item gets no group). It prints a batch as its "
    "size and first module, so two batches of one size and first module compare equal here; the task counts of "
    "bench/turbopack-canary-batch-order.json (ModuleBatchGroup::new executions in the warm build) are the check "
    "that does not depend on that. groupsWithTheSameItemsInAnotherOrder: "
    "a group of the cold build that has no equal after the edit, while a group with the same chunk groups and the "
    "same set of items exists there",
    "bindings": bindings,
}
json.dump(rec, open(a.out, "w"), indent=1)
open(a.out, "a").write("\n")
print(a.out, os.path.getsize(a.out))
