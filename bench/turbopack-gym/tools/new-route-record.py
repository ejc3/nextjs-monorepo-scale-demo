#!/usr/bin/env python3
"""Assemble bench/turbopack-canary-new-route.json: why a warm build after one new route takes longer than a cold
build, on canary with next.js's release profile.

  new-route-record.py --fixture <fixture.jsonl> --tag <tag> --runs <runs dir> \\
      --tasklog <warm build.log> --tasklog-run <its run.json> \\
      --prof-warm <dir> --prof-cold <dir> --out <file>

--fixture/--tag: a fixture-bench.mjs sweep run with GYM_TASK_STATS=1 (cold, warm, warm:new-route), whose runs hold
                 task-stats.json under --runs.
--tasklog:       the build log of a warm build after the same edit with tools/task-log.patch
                 (TURBO_TASKS_LOG_FNS): which invalidations reached the chunking functions, and their causes.
--prof-*:        directories with run.json and perf-attrib.py's attrib.json of one profiled build each
                 (a frame-pointer binding), the warm build after the edit and a cold build of the edited tree.
Machine fields come from the runs; a boot id or host name is never written. Every run must be of one instance type.
"""
import argparse, collections, json, os, re

ap = argparse.ArgumentParser()
for k in ("fixture", "tag", "runs", "tasklog", "tasklog-run", "prof-warm", "prof-cold", "out"):
    ap.add_argument("--" + k, required=True)
a = ap.parse_args()

rows = [json.loads(l) for l in open(a.fixture) if l.strip()]
rows = [r for r in rows if r.get("tag") == a.tag and "state" in r]
by_state = {r["state"]: r for r in rows}
for s in ("cold", "warm", "warm:new-route"):
    if s not in by_state:
        raise SystemExit(f"sweep {a.tag} has no {s} build")
machines = []


def machine(run):
    m = {k: v for k, v in run["machine"].items() if k not in ("boot", "buildNode")}
    machines.append(m)
    return m


def source(run):
    # a binding installed without build.mjs (the frame-pointer one) has no profile field
    return {k: run["bindingSource"][k] for k in ("head", "diffSha256", "profile") if run["bindingSource"].get(k) is not None}


def stats(run_id):
    return json.load(open(os.path.join(a.runs, run_id, "task-stats.json")))


def build(row):
    run = json.load(open(os.path.join(a.runs, row["id"], "run.json")))
    machine(run)
    st = stats(row["id"])
    return {
        "binding": run["binding"],
        "bindingSource": source(run),
        "turbopackS": run["turbopack"]["s"],
        "cores": run["turbopack"]["cores"],
        "wallS": run["wall"],
        "memPeakGiB": run["memPeakGiB"],
        "outputFiles": run["output"]["files"],
        "output": run["output"]["sha"],
        "taskExecutions": sum(v["executions"] for v in st.values()),
        "newTasks": sum(v["cache_miss"] for v in st.values()),
    }


cold, warm = stats(by_state["cold"]["id"]), stats(by_state["warm:new-route"]["id"])
fns = []
for k in set(cold) | set(warm):
    c, w = cold.get(k, {}), warm.get(k, {})
    we, wn = w.get("executions", 0), w.get("cache_miss", 0)
    fns.append({"function": k, "cold": c.get("executions", 0), "warm": we, "warmNew": wn, "warmRerun": we - wn})
more = [f for f in fns if f["warm"] > f["cold"]]
task_executions = {
    "note": "NEXT_TURBOPACK_TASK_STATISTICS (GYM_TASK_STATS=1) is on, which costs time; compare these builds only "
    "with each other. cold is the cold build of the unedited tree (one route fewer). warmNew: executions of tasks "
    "that did not exist in the cache (the counter's cache misses); warmRerun: the other executions, of tasks "
    "that existed",
    "functionsRunMoreOftenThanCold": len(more),
    "extraExecutionsInThose": sum(f["warm"] - f["cold"] for f in more),
    "warmReruns": sum(f["warmRerun"] for f in fns),
    "byRerun": sorted(fns, key=lambda f: -f["warmRerun"])[:30],
    "byNew": sorted(fns, key=lambda f: -f["warmNew"])[:30],
    "chunkLevel": {
        name: next(({k: f[k] for k in ("cold", "warm", "warmNew", "warmRerun")} for f in fns if f["function"] == fn), None)
        for name, fn in {
            "moduleBatchGroupNew": "turbopack_core::module_graph::module_batch::ModuleBatchGroup::new",
            "moduleBatchNew": "turbopack_core::module_graph::module_batch::ModuleBatch::new",
            "chunkGroupsForModule": "turbopack_core::module_graph::chunk_group_info::ChunkGroupInfo::get_chunk_groups_for_module",
            "chunkGroupContent": "turbopack_core::chunk::chunk_group::chunk_group_content_operation",
            "makeChunks": "turbopack_core::chunk::chunking::make_chunks",
            "ecmascriptChunkNew": "turbopack_ecmascript::chunk::EcmascriptChunk::new",
            "appClientReferencesChunks": "next_core::next_app::app_client_references_chunks::get_app_client_references_chunks",
            "buildManifest": "next_core::next_manifests::client_reference_manifest::build_manifest",
            "appEndpointOutput": "next_api::app::AppEndpoint::output",
        }.items()
    },
}

# the task log: GYM_TASK ms=<unix ms> ev=exec|dirty [stale=.. was=..] fn=<name> [cause=<text>]
P = re.compile(r"GYM_TASK ms=(\d+) ev=(\w+)(?: stale=(\w+) was=(\w+))? fn=(.*?)(?: cause=(.*))?$")
execs, dirty, causes, order = collections.Counter(), collections.Counter(), collections.Counter(), {}
first_exec = {}
for line in open(a.tasklog, errors="replace"):
    i = line.find("GYM_TASK ")
    if i < 0:
        continue
    m = P.match(line[i:].rstrip("\n"))
    if not m:
        continue
    ms, fn = int(m.group(1)), m.group(5)
    if m.group(2) == "exec":
        execs[fn] += 1
        first_exec.setdefault(fn, ms)
    else:
        dirty[fn] += 1
        cause = re.sub(r"\(keys: .*", "(keyed)", m.group(6) or "")
        causes[(fn, cause)] += 1
        order.setdefault((fn, cause), ms)
t0 = min(list(first_exec.values()) + list(order.values()))
OUTPUT = "next_api::app::AppEndpoint::output"
CONTENT = "turbopack_core::chunk::chunk_group::chunk_group_content_operation"
CHUNKS = "turbopack_core::chunk::chunking::make_chunks"
REFS = "next_core::next_app::app_client_references_chunks::get_app_client_references_chunks"
tl_run = json.load(open(a.tasklog_run))
machine(tl_run)


invalidations = {
    "note": "one warm build after the edit with tools/task-log.patch, which prints every execution and "
    "invalidation of the named functions with the invalidation's cause (turbo-tasks-backend's task_dirty_cause). "
    "The printing slows the build several times: the counts and the order are the result, not the times",
    "binding": tl_run["binding"],
    "bindingSource": source(tl_run),
    "executions": {k: execs[v] for k, v in {"appEndpointOutput": OUTPUT, "chunkGroupContent": CONTENT, "makeChunks": CHUNKS, "appClientReferencesChunks": REFS}.items()},
    "invalidations": {k: dirty[v] for k, v in {"appEndpointOutput": OUTPUT, "chunkGroupContent": CONTENT, "makeChunks": CHUNKS, "appClientReferencesChunks": REFS}.items()},
    "chunkGroupContentInvalidatedByItsIndex": causes[
        (CONTENT, "turbopack_core::module_graph::chunk_group_info::ChunkGroupKeyToIndex cell changed (keyed)")
    ],
    "causes": [
        {"function": fn, "cause": cause, "count": n, "firstAtMs": order[(fn, cause)] - t0}
        for (fn, cause), n in causes.most_common(40)
    ],
}

prof = {}
for name, d in (("warm", a.prof_warm), ("cold", a.prof_cold)):
    run = json.load(open(os.path.join(d, "run.json")))
    machine(run)
    at = json.load(open(os.path.join(d, "attrib.json")))
    prof[name] = {
        "binding": run["binding"],
        "bindingSource": source(run),
        "turbopackS": run["turbopack"]["s"],
        "cores": run["turbopack"]["cores"],
        "output": run["output"]["sha"],
        "cpuS": at["cpuS"],
        "serialS": at.get("serialTotalS"),
        "groups": {g["name"]: g["cpuS"] for g in at["groups"]},
        "byTaskFunction": {x["name"]: x["cpuS"] for x in at["byTaskFunction"]},
    }
if prof["warm"]["output"] != prof["cold"]["output"]:
    raise SystemExit("the profiled warm and cold builds differ in output")
W, C = prof["warm"]["byTaskFunction"], prof["cold"]["byTaskFunction"]
profile = {
    "note": "perf cpu-clock at 999 Hz with frame-pointer call chains over the build's CPUs, one build each, of a "
    "build of canary with the release profile and -Cforce-frame-pointers=yes (base-ship-fp); attribution by scripts/turbopack-gym/perf-attrib.py "
    "inside the run-turbopack window. warm: the warm build after the edit; cold: a cold build of the edited tree. "
    "groups: samples whose call chain holds a frame of the named analysis (perf-attrib.py's patterns; a sample can "
    "be in more than one group). byTaskFunction: the innermost task function frame",
    "warm": {k: prof["warm"][k] for k in ("binding", "bindingSource", "turbopackS", "cores", "cpuS", "serialS", "output")},
    "cold": {k: prof["cold"][k] for k in ("binding", "bindingSource", "turbopackS", "cores", "cpuS", "serialS", "output")},
    "groups": [{"name": n, "warmCpuS": prof["warm"]["groups"][n], "coldCpuS": prof["cold"]["groups"].get(n, 0)} for n in prof["warm"]["groups"]],
    "byTaskFunction": [
        {"function": n, "warmCpuS": W.get(n, 0), "coldCpuS": C.get(n, 0)}
        for n in sorted(set(W) | set(C), key=lambda n: -abs(W.get(n, 0) - C.get(n, 0)))[:30]
    ],
}

types = {m["instanceType"] for m in machines}
if len(types) != 1 or any(m.get("sharedBox") for m in machines):
    raise SystemExit(f"runs of more than one instance type, or of a shared box: {types}")
m0 = machines[0]
if any(m != m0 for m in machines):
    raise SystemExit("the runs' machine fields differ")
rec = {
    "generator": "bench/turbopack-gym/tools/new-route-record.py",
    "what": "why a warm build after one new route takes longer than a cold build: vercel/next.js v16.6.0-canary.1, "
    "next.js's release profile, 24 CPUs",
    "next": "16.6.0-canary.1",
    "machine": m0,
    "app": by_state["cold"]["app"],
    "cpus": by_state["cold"]["cpus"],
    "edit": by_state["warm:new-route"]["what"],
    "builds": {
        "note": "one build each, task counters on",
        "cold": build(by_state["cold"]),
        "warmUnchanged": build(by_state["warm"]),
        "warmNewRoute": build(by_state["warm:new-route"]),
    },
    "taskExecutions": task_executions,
    "invalidations": invalidations,
    "profile": profile,
}
json.dump(rec, open(a.out, "w"), indent=1)
open(a.out, "a").write("\n")
print(a.out, os.path.getsize(a.out))
