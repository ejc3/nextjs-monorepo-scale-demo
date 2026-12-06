#!/usr/bin/env python3
"""Assemble a record of perf profiles made by profile.mjs and attributed by scripts/turbopack-gym/perf-attrib.py.
  profiles-record.py <dir> <out.json>
<dir> holds, per profile, <name>.run.json (the build's run.json) and <name>.attrib.json (perf-attrib.py's output).
The record keeps, per profile: the binding and its source, the app and tree, the build's state (a cold build of the
edited tree, or a warm one), compile time, CPU seconds in the compile window, and the CPU seconds per task function
and per group. Refuses profiles of more than one machine boot, of a shared machine, an attribution whose window is
not the build's compile span, and a binding whose source is not the one canary-bindings.json lists. One profiled build each: the profiler costs time, so compare a profile only with the
other profile of the same app and state."""
import json, os, re, sys
src, out = sys.argv[1:3]
here = os.path.dirname(os.path.abspath(__file__))
listed = json.load(open(os.path.join(here, "../../canary-bindings.json")))
head, bindings = listed["head"], listed["bindings"]
names = sorted(f[: -len(".attrib.json")] for f in os.listdir(src) if f.endswith(".attrib.json"))
if not names: sys.exit("profiles-record: no <name>.attrib.json in " + src)
profiles, boots, machine = [], set(), None
for n in names:
    run = json.load(open(os.path.join(src, n + ".run.json")))
    att = json.load(open(os.path.join(src, n + ".attrib.json")))
    b = run["binding"]
    m = re.fullmatch(r"(.+)-ship-fp", b)
    if not m: sys.exit(f"profiles-record: {n}: binding {b} is not a frame-pointer build with the release profile")
    want = "e3b0c44298fc1c14" if m.group(1) == "base" else bindings.get(m.group(1), {}).get("diffSha256")
    s = run["bindingSource"]
    if s["head"] != head or s["diffSha256"] != want or s.get("profile") != "ship":
        sys.exit(f"profiles-record: {n}: binding {b} was built from {s}, canary-bindings.json lists {want}")
    # the attribution is of this build: its window is the build's compile span
    if abs(att["window"]["run-turbopack"] - run["turbopack"]["s"]) > 0.01:
        sys.exit(f"profiles-record: {n}: the attribution's window is {att['window']['run-turbopack']}s, the build's compile {run['turbopack']['s']}s")
    if run["machine"]["sharedBox"] is not False: sys.exit(f"profiles-record: {n}: not a dedicated machine")
    lab = re.fullmatch(r"prof-(cold|warm)-(.+)", run["label"])
    if not lab: sys.exit(f"profiles-record: {n}: label {run['label']}")
    boots.add(run["machine"]["boot"])
    machine = {k: v for k, v in run["machine"].items() if k != "boot"}
    profiles.append({
        "name": n, "binding": b, "source": {"head": s["head"], "diffSha256": s["diffSha256"]},
        "app": run["app"], "appHash": run["appHash"], "edit": lab.group(2),
        "state": "cold build of the edited tree" if lab.group(1) == "cold" else "warm build after the edit",
        "cpus": run["cpus"], "turbopackS": run["turbopack"]["s"], "cpuS": att["cpuS"], "coresBusy": att["coresBusy"],
        "byTaskFunction": att["byTaskFunction"], "groups": att["groups"], "serial": att["serial"],
    })
if len(boots) != 1: sys.exit(f"profiles-record: profiles of {len(boots)} machine boots")
json.dump({
    "generator": "bench/turbopack-gym/tools/new-route/: profile.mjs (the builds, perf record), scripts/turbopack-gym/perf-attrib.py (CPU seconds per task function and group), profiles-record.py (this record)",
    "next": listed["release"], "machine": machine,
    "method": "one profiled build per entry, perf record -F 999 with call graphs by frame pointer on the build's CPUs; a sample belongs to the innermost turbo-tasks function on its stack, (none) when there is none. The profiler costs time: compare a profile only with the other profile of the same app, edit and state",
    "profiles": profiles,
}, open(out, "w"), indent=1)
print("wrote", out, len(profiles), "profiles")
