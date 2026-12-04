#!/usr/bin/env python3
"""Read the GYM_LAYER lines that candidate 90 prints (one per execution of ModuleGraphLayer::new, or of new_inner
with 92) from the build logs of one drift sweep, and say per warm build: how many layers of the new graph were built
with the seed build's unused reference edges, when the layers of graph 0 were built with the new edges and how many
per-endpoint client reference traversals had run by then, and how many of those traversals the build ran beyond one
per endpoint.

  layer-log.py <results dir with drift.jsonl and drift-sweeps.jsonl> <runs dir> <tag> > layer-log.json"""
import json, re, sys

results, runs, tag = sys.argv[1:4]
sweep = [json.loads(l) for l in open(f"{results}/drift-sweeps.jsonl") if json.loads(l)["tag"] == tag][-1]
rows = [json.loads(l) for l in open(f"{results}/drift.jsonl")]
rows = [r for r in rows if r["sweep"] == sweep["sweep"] and "id" in r]
PAT = re.compile(r"GYM_LAYER ms=(\d+) idx=(\d+) nodes=(\d+) edges=(\d+) unused=(-?\d+) unused_hash=(\w+) endpoint_runs=(\d+)")
FN = "next_api::module_graph::ClientReferencesGraph::get_client_references_for_endpoint"


def lines(run):
    out = []
    for l in open(f"{runs}/{run}/build.log", errors="replace"):
        m = PAT.search(l)
        if m:
            ms, idx, nodes, edges, unused, h, n = m.groups()
            out.append({"ms": int(ms), "idx": int(idx), "edges": int(edges), "unused": int(unused), "hash": h, "endpointRuns": int(n)})
    return out


out = {"sweep": sweep["sweep"], "tag": tag, "function": FN, "bindings": {}}
for b in sweep["bindings"]:
    seed = lines(next(r["id"] for r in rows if r["mode"] == "seed" and r["binding"] == b))
    if not seed:
        continue  # a binding without the log patch
    seed_hash = sorted({x["hash"] for x in seed if x["unused"] >= 0})
    seed_edges = sorted({x["edges"] for x in seed if x["idx"] == 0})
    builds = []
    for r in sorted((r for r in rows if r["mode"] == "warm" and r["binding"] == b), key=lambda r: (r["n"], r["rep"])):
        ls = lines(r["id"])
        t0 = min(x["ms"] for x in ls)
        execs = json.load(open(f"{runs}/{r['id']}/task-stats.json"))[FN]["executions"]
        fresh = [x for x in ls if x["idx"] == 0 and x["unused"] >= 0 and x["hash"] not in seed_hash]
        builds.append({
            "n": r["n"],
            "rep": r["rep"],
            "layerBuilds": len(ls),
            "newGraphLayersBuiltWithSeedEdges": sum(1 for x in ls if x["idx"] == 0 and x["edges"] not in seed_edges and x["hash"] in seed_hash),
            "graph0LayersWithNewEdges": [{"afterMs": x["ms"] - t0, "endpointRunsBefore": x["endpointRuns"]} for x in fresh],
            "traversalExecutions": execs,
        })
    out["bindings"][b] = {"seedUnusedEdgesHash": seed_hash, "seedGraph0Edges": seed_edges, "builds": builds}
json.dump(out, sys.stdout, indent=1)
print()
