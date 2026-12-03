#!/usr/bin/env python3
"""Second pass over two outputs: for the kinds given, how many same-path files differ, and of those how many hold the
same lines (or the same JSON "files" list) in another order, raw and after applying a rename map (old chunk token ->
new) taken from compare.py's result.
  extra.py <out-a> <out-b> [--result result.json] """
import sys, os, re, json, collections, argparse
SKIP_TOP = {"cache", "trace", "trace-build", "trace-turbopack"}
TOKEN_AT = re.compile(rb"[0-9a-z_-]{13}(?=(?:\._)?\.(?:js|css))")
NAME_TOKEN = re.compile(r"([0-9a-z_-]{13})((?:\._)?\.(?:js|css))$")
ap = argparse.ArgumentParser(); ap.add_argument("a"); ap.add_argument("b"); ap.add_argument("--result")
o = ap.parse_args()
mp = {}
if o.result:
    for s in json.load(open(o.result))["reallyChanged"]:
        if s.get("a") and s.get("b") and s["a"] != s["b"]:
            mp[NAME_TOKEN.search(s["a"]).group(1).encode()] = NAME_TOKEN.search(s["b"]).group(1).encode()
def kind(rel):
    if rel.endswith(".map"): return "source map"
    if rel.endswith("_client-reference-manifest.js"): return "client reference manifest"
    if rel.startswith("static/chunks/"): return "client chunk"
    if rel.startswith("server/chunks/") and rel.endswith(".js"): return "server chunk"
    if rel.endswith(".nft.json"): return "file trace (nft.json)"
    if rel.endswith(".json") or rel.startswith("static/"): return "other manifest"
    if rel.startswith("server/") and rel.endswith(".js"): return "server entry (page.js, route.js)"
    return "rest"
def walk(root):
    out = set()
    for top in os.listdir(root):
        if top in SKIP_TOP: continue
        p = os.path.join(root, top)
        if os.path.isfile(p): out.add(top); continue
        for d, _, fs in os.walk(p):
            for f in fs: out.add(os.path.relpath(os.path.join(d, f), root))
    return out
fa, fb = walk(o.a), walk(o.b)
c = collections.defaultdict(collections.Counter); samples = collections.defaultdict(list)
def units(b, rel):
    if rel.endswith(".nft.json"):
        try: return sorted(json.loads(b)["files"])
        except Exception: pass
    return sorted(b.split(b"\n"))
for rel in sorted(fa | fb):
    k = kind(rel)
    if rel not in fb: c[k]["onlyInA"] += 1; continue
    if rel not in fa: c[k]["onlyInB"] += 1; continue
    a = open(os.path.join(o.a, rel), "rb").read(); b = open(os.path.join(o.b, rel), "rb").read()
    if a == b: c[k]["same"] += 1; continue
    c[k]["different"] += 1
    if len(samples[k]) < 8: samples[k].append(rel)
    if k in ("source map", "client chunk", "server chunk"): continue
    if units(a, rel) == units(b, rel): c[k]["sameLinesInAnotherOrder"] += 1; continue
    am = TOKEN_AT.sub(lambda m: mp.get(m.group(0), m.group(0)), a)
    if am == b: c[k]["equalAfterRenameMap"] += 1
    elif units(am, rel) == units(b, rel): c[k]["sameLinesInAnotherOrderAfterRenameMap"] += 1
    else:
        ua, ub = collections.Counter(units(am, rel)), collections.Counter(units(b, rel))
        gone, new = sum((ua - ub).values()), sum((ub - ua).values())
        c[k]["otherwiseDifferent"] += 1; c[k][f"otherwise:-{gone}+{new}"] += 1
json.dump({"counts": {k: dict(v) for k, v in sorted(c.items())}, "samples": samples, "renameMapSize": len(mp)}, sys.stdout, indent=1); print()
