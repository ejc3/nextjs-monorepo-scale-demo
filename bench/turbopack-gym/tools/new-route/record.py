#!/usr/bin/env python3
"""Assemble bench/turbopack-canary-new-route.json: why a warm build after one new route takes longer than a cold
build, on canary with next.js's release profile.

  record.py --fixture <fixture.jsonl> --tag <tag> --runs <runs dir> \\
      --tasklog <warm build.log> --tasklog-run <its run.json> \\
      --prof-warm <dir> --prof-cold <dir> --out <file>

--fixture/--tag: a fixture-bench.mjs sweep run with GYM_TASK_STATS=1 (cold, warm, warm:new-route), whose runs hold
                 task-stats.json under --runs.
--tasklog:       the build log of a warm build after the same edit with tools/task-log.patch
                 (TURBO_TASKS_LOG_FNS): which invalidations reached the chunking functions, and their causes.
--prof-*:        directories with run.json and perf-attrib.py's attrib.json of one profiled build each
                 (a frame-pointer binding), the warm build after the edit and a cold build of the edited tree.
Refused: a sweep with more than one build of a state or more than one binding; runs of more than one machine boot,
or of a shared box; a binding whose source is not the one bench/turbopack-gym/canary-bindings.json lists; a logged
or profiled build of another tree than the sweep's edited one; a task log with a line that does not parse.
Machine fields come from the runs; a boot id or host name is never written.
"""
import argparse, collections, json, os, re

ap = argparse.ArgumentParser()
for k in ("fixture", "tag", "runs", "tasklog", "tasklog-run", "prof-warm", "prof-cold", "out"):
    ap.add_argument("--" + k, required=True)
a = ap.parse_args()

rows = [json.loads(l) for l in open(a.fixture) if l.strip()]
rows = [r for r in rows if r.get("tag") == a.tag and "state" in r]
STATES = ("cold", "warm", "warm:new-route")
by_state = {}
for s in STATES:
    mine = [r for r in rows if r["state"] == s]
    if len(mine) != 1:
        raise SystemExit(f"sweep {a.tag} has {len(mine)} {s} builds; one is expected")
    by_state[s] = mine[0]
if len({by_state[s]["binding"] for s in STATES}) != 1:
    raise SystemExit(f"sweep {a.tag}: the three builds are of more than one binding")
MAP = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "canary-bindings.json")))
machines = []


def machine(run):
    machines.append(run["machine"])


def source(run):
    """The run's binding source, checked against canary-bindings.json. A binding installed without build.mjs
    (the frame-pointer one) has no head or profile field."""
    name = re.sub(r"-(ship|fp)\b", "", run["binding"])
    entry, src = MAP["bindings"].get(name), run["bindingSource"]
    if entry is None:
        raise SystemExit(f"binding {run['binding']} is not in canary-bindings.json")
    if src["diffSha256"] != entry["diffSha256"] or src.get("head") not in (None, MAP["head"]):
        raise SystemExit(f"binding {run['binding']} is not the source canary-bindings.json lists for it")
    return {**{k: src[k] for k in ("head", "diffSha256", "profile") if src.get(k) is not None}, "patches": entry["patches"]}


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
        "appTree": run["appHash"],
        "outputFiles": run["output"]["files"],
        "output": row["output"]["sha"],
        "taskExecutions": sum(v["executions"] for v in st.values()),
        "newTasks": sum(v["cache_miss"] for v in st.values()),
    }


def same_tree(run, what):
    edited = json.load(open(os.path.join(a.runs, by_state["warm:new-route"]["id"], "run.json")))
    if run["appHash"] != edited["appHash"] or run["output"]["files"] != edited["output"]["files"]:
        raise SystemExit(f"{what} is not a build of the sweep's edited tree")


cold, warm = stats(by_state["cold"]["id"]), stats(by_state["warm:new-route"]["id"])
fns = []
for k in set(cold) | set(warm):
    c, w = cold.get(k, {}), warm.get(k, {})
    we, wn = w.get("executions", 0), w.get("cache_miss", 0)
    fns.append({"function": k, "cold": c.get("executions", 0), "coldNew": c.get("cache_miss", 0), "warm": we, "warmNew": wn, "warmRerun": we - wn})
more = [f for f in fns if f["warm"] > f["cold"]]
task_executions = {
    "note": "NEXT_TURBOPACK_TASK_STATISTICS (GYM_TASK_STATS=1) is on, which costs time; compare these builds only "
    "with each other. cold is the cold build of the unedited tree (one route fewer). warmNew: tasks created in "
    "this build (the counter's cache misses), each of which runs at least once; warmRerun: the other executions, "
    "which run a task again: one restored from the cache, or one created in this build that already ran. The "
    "counters do not tell those two apart (coldReruns: a cold build has such executions too)",
    "functionsRunMoreOftenThanCold": len(more),
    "extraExecutionsInThose": sum(f["warm"] - f["cold"] for f in more),
    "warmNew": sum(f["warmNew"] for f in fns),
    "warmReruns": sum(f["warmRerun"] for f in fns),
    "coldReruns": sum(f["cold"] - f["coldNew"] for f in fns),
    "byRerun": sorted(fns, key=lambda f: -f["warmRerun"])[:30],
    "byNew": sorted(fns, key=lambda f: -f["warmNew"])[:30],
    "chunkLevel": {
        name: next(({k: f[k] for k in ("cold", "coldNew", "warm", "warmNew", "warmRerun")} for f in fns if f["function"] == fn), None)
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
execs, first_exec = collections.Counter(), {}
# an invalidation: a clean task is marked dirty. The patch also prints the marks that reach a task that is already
# dirty. Its stale field is the caller's make_stale flag, not whether the task is executing, and is not used
inval, marks, causes = (collections.Counter() for _ in range(3))
order, lines = {}, 0
for line in open(a.tasklog, errors="replace"):
    i = line.find("GYM_TASK ")
    if i < 0:
        continue
    lines += 1
    m = P.match(line[i:].rstrip("\n"))
    if not m or (m.group(2) == "dirty") != (m.group(4) is not None) or m.group(2) not in ("exec", "dirty"):
        raise SystemExit(f"{a.tasklog}: a GYM_TASK line does not parse: {line[i:i + 200]!r}")
    ms, fn = int(m.group(1)), m.group(5)
    if m.group(2) == "exec":
        execs[fn] += 1
        first_exec.setdefault(fn, ms)
        continue
    marks[fn] += 1
    if m.group(4) not in ("clean", "dirty"):
        # a session-dependent task is neither: say so instead of counting it as one of the two
        raise SystemExit(f"{a.tasklog}: a mark on a task in state {m.group(4)!r}, which this record does not classify")
    kind = "invalidation" if m.group(4) == "clean" else "alreadyDirty"
    if kind == "invalidation":
        inval[fn] += 1
    cause = re.sub(r"\(keys: .*", "(keyed)", m.group(6) or "")
    causes[(fn, cause, kind)] += 1
    order.setdefault((fn, cause, kind), ms)
if not lines:
    raise SystemExit(f"{a.tasklog} has no GYM_TASK line: not a build of a binding with tools/task-log.patch")
t0 = min(list(first_exec.values()) + list(order.values()))
OUTPUT = "next_api::app::AppEndpoint::output"
CONTENT = "turbopack_core::chunk::chunk_group::chunk_group_content_operation"
CHUNKS = "turbopack_core::chunk::chunking::make_chunks"
REFS = "next_core::next_app::app_client_references_chunks::get_app_client_references_chunks"
tl_run = json.load(open(a.tasklog_run))
machine(tl_run)
same_tree(tl_run, "the logged build")
NAMED = {"appEndpointOutput": OUTPUT, "chunkGroupContent": CONTENT, "makeChunks": CHUNKS, "appClientReferencesChunks": REFS}


invalidations = {
    "note": "one warm build after the edit with tools/task-log.patch, which prints every execution and "
    "dirty mark of the named functions with the mark's cause (turbo-tasks-backend's task_dirty_cause). "
    "The printing slows the build several times: the counts and the order are the result, not the times. "
    "invalidations: a clean task is marked dirty. marks: all marks; the others reach a task that is already dirty "
    "(a mark made with make_stale on an executing task discards that execution; the log does not show which did). "
    "The counts are of marks, not of distinct tasks. causes: by function, cause and kind (invalidation, "
    "alreadyDirty), the forty most frequent",
    "binding": tl_run["binding"],
    "bindingSource": source(tl_run),
    "appTree": tl_run["appHash"],
    "logLines": lines,
    "executions": {k: execs[v] for k, v in NAMED.items()},
    "invalidations": {k: inval[v] for k, v in NAMED.items()},
    "marks": {k: marks[v] for k, v in NAMED.items()},
    "chunkGroupContent": {
        "note": "the invalidations of the chunk group content tasks by cause, and the marks that reach them "
        "when they are already dirty, by cause",
        "invalidatedBy": {c: n for (fn, c, kind), n in causes.items() if fn == CONTENT and kind == "invalidation"},
        "thenMarkedBy": dict(
            sum((collections.Counter({c: n}) for (fn, c, kind), n in causes.items() if fn == CONTENT and kind != "invalidation"), collections.Counter())
        ),
    },
    "causes": [
        {"function": fn, "cause": cause, "kind": kind, "count": n, "firstAtMs": order[(fn, cause, kind)] - t0}
        for (fn, cause, kind), n in causes.most_common(40)
    ],
}

prof = {}
for name, d in (("warm", a.prof_warm), ("cold", a.prof_cold)):
    run = json.load(open(os.path.join(d, "run.json")))
    machine(run)
    same_tree(run, f"the profiled {name} build")
    at = json.load(open(os.path.join(d, "attrib.json")))
    prof[name] = {
        "binding": run["binding"],
        "bindingSource": source(run),
        "turbopackS": run["turbopack"]["s"],
        "cores": run["turbopack"]["cores"],
        "appTree": run["appHash"],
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
    "build of canary with the release profile and -Cforce-frame-pointers=yes (base-ship-fp, built by fp-binding.mjs and "
    "installed without build.mjs, so its runs record no head or profile); attribution by scripts/turbopack-gym/perf-attrib.py "
    "inside the run-turbopack window. warm: the warm build after the edit; cold: a cold build of the edited tree. "
    "groups: samples whose call chain holds a frame of the named analysis (perf-attrib.py's patterns; a sample can "
    "be in more than one group). byTaskFunction: the innermost task function frame, for the thirty functions "
    "with the most CPU time in either build; null where a function is not among the other build's thirty. "
    "output: bench.mjs's fingerprint of the profiled builds' own dist directory, which is equal for the two and "
    "is not comparable with the sweep's (another dist directory, and the build id not replaced); appTree is",
    "warm": {k: prof["warm"][k] for k in ("binding", "bindingSource", "turbopackS", "cores", "cpuS", "serialS", "appTree", "output")},
    "cold": {k: prof["cold"][k] for k in ("binding", "bindingSource", "turbopackS", "cores", "cpuS", "serialS", "appTree", "output")},
    "groups": [{"name": n, "warmCpuS": prof["warm"]["groups"][n], "coldCpuS": prof["cold"]["groups"].get(n)} for n in prof["warm"]["groups"]],
    "byTaskFunction": [
        {"function": n, "warmCpuS": W.get(n), "coldCpuS": C.get(n)}
        for n in sorted(set(W) | set(C), key=lambda n: -max(W.get(n, 0), C.get(n, 0)))
    ],
}

builds = {name: build(by_state[s]) for name, s in (("cold", "cold"), ("warmUnchanged", "warm"), ("warmNewRoute", "warm:new-route"))}
if any(m.get("sharedBox") for m in machines):
    raise SystemExit("a run of a shared box")
if any(m != machines[0] for m in machines):
    raise SystemExit("the runs are not of one boot of one machine")
m0 = {k: v for k, v in machines[0].items() if k not in ("boot", "buildNode")}
ncpu = sum(int(hi or lo) - int(lo) + 1 for lo, hi in re.findall(r"(\d+)(?:-(\d+))?", by_state["cold"]["cpus"]))
rec = {
    "generator": "bench/turbopack-gym/tools/new-route/record.py",
    "what": "why a warm build after one new route takes longer than a cold build: vercel/next.js v16.6.0-canary.1, "
    f"next.js's release profile, {ncpu} CPUs",
    "next": "16.6.0-canary.1",
    "machine": m0,
    "app": by_state["cold"]["app"],
    "cpus": by_state["cold"]["cpus"],
    "edit": by_state["warm:new-route"]["what"],
    "builds": {
        "note": "one build each, task counters on; output: fixture-bench.mjs's fingerprint (the build id replaced)",
        **builds,
    },
    "taskExecutions": task_executions,
    "invalidations": invalidations,
    "profile": profile,
}
json.dump(rec, open(a.out, "w"), indent=1)
open(a.out, "a").write("\n")
print(a.out, os.path.getsize(a.out))
