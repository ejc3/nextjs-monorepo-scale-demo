#!/usr/bin/env python3
"""Attribute a warm-profile.mjs / profile.mjs perf.data to phases, analyses and task functions.

  perf script -i perf.data -F comm,tid,cpu,time,event,ip,sym | \
    python3 perf-attrib.py --freq 999 --windows windows.json [--cpus 24] > attrib.json

Reads `perf script` text on stdin (cpu-clock samples with frame-pointer call chains; a
sched_switch event, if recorded, is ignored here). Each cpu-clock sample is 1/freq CPU-seconds.
Reports, for the run-turbopack window:
  - phases: CPU-seconds and cores busy per trace-build window;
  - groups: samples whose call chain contains a named analysis (regexes below): CPU-seconds,
    first and last sample time, the wall span between them and the cores busy in that span
    (all of the build's threads, and the group's own);
  - byTaskFunction / byLeaf: the innermost turbo-tasks function frame and the leaf frame;
  - serial: stretches of at least --min-serial seconds where the build keeps fewer than
    --serial-cores cores busy, with what runs in them.
"""
import argparse, json, re, sys
from collections import Counter, defaultdict

GROUPS = [
    ("module graph construction", r"SingleModuleGraph.*new_inner|module_graph::.*SingleModuleGraph.*new_with_entr"),
    ("binding usage", r"compute_binding_usage_info|binding_usage_info::"),
    ("chunk group info", r"compute_chunk_group_info|chunk_group_info::"),
    ("merged modules", r"compute_merged_modules|merged_modules::"),
    ("module batches", r"compute_module_batches|module_batches::"),
    ("async module info", r"compute_async_module_info|async_module_info::"),
    ("style groups", r"compute_style_groups|style_groups::"),
    ("module ids", r"module_id_strategy|global_module_id"),
    ("client reference manifests", r"client_reference_manifest::"),
    ("whole-app graph traversals (any)", r"module_graph::.*traverse|ModuleGraphSnapshot"),
    ("persistent cache restore", r"restore_task_data|batch_lookup|kv_backing_storage|turbo_persistence::"),
    ("aggregation updates", r"aggregation_update|AggregatedDataUpdate|AggregationUpdateQueue"),
    ("chunking (make chunks)", r"make_production_chunks|chunking::|make_chunk_group|chunk_group_content"),
    ("code generation", r"code_generation|EcmascriptChunkItemContent|chunk_item::.*content"),
    ("minify", r"swc_ecma_minifier|minify"),
    ("parse / analyze", r"swc_ecma_parser|analyze_ecmascript_module|turbopack_ecmascript::analyzer"),
    ("resolve", r"turbopack_resolve|turbopack_core::resolve"),
    ("source maps", r"source_map|sourcemap"),
    ("hashing", r"xxh|sha2|turbo_tasks_hash|content_hash"),
]
TASK = re.compile(r"_turbo_tasks_function_inline")
HEAD = re.compile(r"^(.*?)\s+(\d+)\s+\[(\d+)\]\s+([\d.]+):\s+([\w:\-]+):")


def samples(stream):
    cur = None
    for line in stream:
        if not line.strip():
            if cur:
                yield cur
            cur = None
            continue
        if not line[0].isspace():
            m = HEAD.match(line)
            cur = None
            if m:
                cur = {"comm": m.group(1).strip(), "tid": int(m.group(2)), "t": float(m.group(4)), "ev": m.group(5), "stack": []}
        elif cur is not None:
            parts = line.strip().split(None, 1)
            cur["stack"].append(parts[1] if len(parts) > 1 else parts[0])
    if cur:
        yield cur


def clean(sym):
    sym = re.sub(r"\+0x[0-9a-f]+$", "", sym)
    return re.sub(r"\s+\(.*\)$", "", sym)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--freq", type=float, default=999)
    ap.add_argument("--windows", required=True)
    ap.add_argument("--serial-cores", type=float, default=2.5)
    ap.add_argument("--min-serial", type=float, default=0.3)
    ap.add_argument("--bucket", type=float, default=0.05)
    a = ap.parse_args()
    # phase windows as [from, to], or "from,to" as profile.mjs prints them
    win = {k: [float(x) for x in v.split(",")] if isinstance(v, str) else v for k, v in json.load(open(a.windows)).items()}
    dt = 1.0 / a.freq
    lo, hi = win["run-turbopack"]
    groups = [(n, re.compile(r)) for n, r in GROUPS]
    g_cpu = Counter()
    g_first, g_last = {}, {}
    g_threads = defaultdict(set)
    g_times = defaultdict(list)
    by_task, by_leaf, by_comm = Counter(), Counter(), Counter()
    all_times = []
    phase_cpu = Counter()
    bucket_cores = Counter()
    bucket_what = defaultdict(Counter)
    n = 0
    for s in samples(sys.stdin):
        if s["ev"] != "cpu-clock" or s["comm"].startswith("swapper"):
            continue
        t = s["t"]
        for name, (wa, wb) in win.items():
            if wa <= t <= wb:
                phase_cpu[name] += dt
        if not (lo <= t <= hi):
            continue
        n += 1
        stack = [clean(f) for f in s["stack"]]
        by_comm[s["comm"]] += dt
        all_times.append(t)
        joined = "\n".join(stack)
        hit = []
        for name, rx in groups:
            if rx.search(joined):
                g_cpu[name] += dt
                g_first.setdefault(name, t)
                g_last[name] = t
                g_threads[name].add(s["tid"])
                g_times[name].append(t)
                hit.append(name)
        task = next((f for f in stack if TASK.search(f)), "(none)")
        task = re.sub(r"_turbo_tasks_function_inline.*$", "", task)
        by_task[task] += dt
        leaf = stack[0] if stack else "(no stack)"
        by_leaf[leaf] += dt
        b = int((t - lo) / a.bucket)
        bucket_cores[b] += dt
        bucket_what[b][task] += dt
    span = hi - lo
    if n == 0:
        sys.exit("perf-attrib: no cpu-clock sample inside the run-turbopack window (empty input, or windows of another recording)")
    out = {
        "window": {"run-turbopack": round(span, 3)},
        "samples": n,
        "cpuS": round(n * dt, 2),
        "coresBusy": round(n * dt / span, 2),
        "phases": {
            k: {"wallS": round(v[1] - v[0], 3), "cpuS": round(phase_cpu[k], 2), "cores": round(phase_cpu[k] / max(v[1] - v[0], 1e-9), 2), "atS": round(v[0] - lo, 3)}
            for k, v in sorted(win.items(), key=lambda kv: kv[1][0])
        },
        "byComm": {k: round(v, 2) for k, v in by_comm.most_common(8)},
        "groups": [],
    }
    all_times.sort()
    import bisect

    def cores_in(x, y):
        return (bisect.bisect_right(all_times, y) - bisect.bisect_left(all_times, x)) * dt / max(y - x, 1e-9)

    for name, _ in groups:
        if name not in g_first:
            continue
        ts = sorted(g_times[name])
        # the middle 98% of the group's samples: a stray early or late sample does not widen the span
        k = max(0, int(len(ts) * 0.01))
        x, y = ts[k], ts[len(ts) - 1 - k]
        out["groups"].append(
            {
                "name": name,
                "cpuS": round(g_cpu[name], 2),
                "threads": len(g_threads[name]),
                "fromS": round(x - lo, 2),
                "toS": round(y - lo, 2),
                "spanS": round(y - x, 2),
                # a group seen in too few samples to span one bucket has no core count
                "ownCoresInSpan": round(g_cpu[name] * 0.98 / (y - x), 2) if y - x >= a.bucket else None,
                "buildCoresInSpan": round(cores_in(x, y), 2) if y - x >= a.bucket else None,
            }
        )
    out["byTaskFunction"] = [{"name": k, "cpuS": round(v, 2), "share": round(v / (n * dt), 3)} for k, v in by_task.most_common(30)]
    out["byLeaf"] = [{"name": k, "cpuS": round(v, 2), "share": round(v / (n * dt), 3)} for k, v in by_leaf.most_common(25)]
    # serial stretches
    nb = int(span / a.bucket) + 1
    serial, start = [], None
    for b in range(nb + 1):
        cores = bucket_cores[b] / a.bucket if b < nb else 1e9
        if cores < a.serial_cores:
            start = b if start is None else start
        elif start is not None:
            if (b - start) * a.bucket >= a.min_serial:
                what = Counter()
                for i in range(start, b):
                    what.update(bucket_what[i])
                tot = sum(what.values()) or 1
                serial.append(
                    {
                        "fromS": round(start * a.bucket, 2),
                        "toS": round(b * a.bucket, 2),
                        "wallS": round((b - start) * a.bucket, 2),
                        "cores": round(sum(bucket_cores[i] for i in range(start, b)) / ((b - start) * a.bucket), 2),
                        "top": [{"name": k, "cpuS": round(v, 2), "share": round(v / tot, 2)} for k, v in what.most_common(4)],
                    }
                )
            start = None
    out["serial"] = sorted(serial, key=lambda s: -s["wallS"])
    out["serialTotalS"] = round(sum(s["wallS"] for s in serial), 2)
    out["timelineBucketS"] = a.bucket
    out["timeline"] = [round(bucket_cores[b] / a.bucket, 1) for b in range(nb)]
    json.dump(out, sys.stdout, indent=1)


main()
