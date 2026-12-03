#!/usr/bin/env python3
"""Fast before/after comparison of two build outputs (no chunk pairing): per kind, files only in one side, files
that differ at the same path, and of those how many hold the same lines (or the same JSON "files" list) in another
order.   quick.py <out-a> <out-b>"""
import sys, os, json, hashlib, collections
A, B = sys.argv[1], sys.argv[2]
SKIP = {"cache", "trace", "trace-build", "trace-turbopack"}
def kind(p):
    if p.endswith(".map"): return "source map"
    if p.startswith("static/chunks/") and p.endswith(".js"): return "client JS chunk"
    if p.startswith("server/chunks/") and p.endswith(".js"): return "server chunk"
    if p.endswith("_client-reference-manifest.js"): return "client reference manifest"
    if p.endswith(".nft.json"): return "file trace (nft.json)"
    if p.startswith("server/app/") and (p.endswith("/page.js") or p.endswith("/route.js")): return "server entry (page.js, route.js)"
    return "other"
def walk(d):
    out = {}
    for root, dirs, files in os.walk(d):
        if root == d: dirs[:] = [x for x in dirs if x not in SKIP]; files = [f for f in files if f not in SKIP]
        for f in files:
            p = os.path.join(root, f); out[os.path.relpath(p, d)] = p
    return out
fa, fb = walk(A), walk(B)
c = collections.defaultdict(collections.Counter)
def units(p, t):
    if p.endswith(".nft.json"):
        try: return sorted(json.loads(t)["files"])
        except Exception: return None
    return sorted(t.split(b"\n"))
for p in sorted(set(fa) | set(fb)):
    k = kind(p); c[k]["inA" if p in fa else "x"] += p in fa; c[k]["inB"] += p in fb
    if p not in fb: c[k]["onlyInA"] += 1; continue
    if p not in fa: c[k]["onlyInB"] += 1; continue
    ta, tb = open(fa[p], "rb").read(), open(fb[p], "rb").read()
    if ta == tb: c[k]["same"] += 1; continue
    c[k]["samePathDifferent"] += 1
    if k in ("file trace (nft.json)", "server entry (page.js, route.js)") and units(p, ta) == units(p, tb): c[k]["sameLinesInAnotherOrder"] += 1
print(json.dumps({k: {a: b for a, b in v.items() if a != "x"} for k, v in sorted(c.items())}, indent=1))
