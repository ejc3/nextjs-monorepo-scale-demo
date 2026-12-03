#!/usr/bin/env python3
"""Client JS chunks listed per route (client reference manifests), for one build output: how many and their bytes."""
import sys, os, re, json
B = sys.argv[1]; size = {f: os.path.getsize(os.path.join(B, "static", "chunks", f)) for f in os.listdir(os.path.join(B, "static", "chunks")) if f.endswith(".js")}
n = []; by = []
for root, _, files in os.walk(os.path.join(B, "server", "app")):
    for fn in files:
        if fn.endswith("_client-reference-manifest.js"):
            t = open(os.path.join(root, fn), "rb").read()
            cs = {m.group(1).decode() for m in re.finditer(rb'p[0-9]\+"([0-9a-z_-]{13}\.js)"', t)} & set(size)
            n.append(len(cs)); by.append(sum(size[c] for c in cs))
n.sort(); by.sort(); q = lambda v, p: v[int(len(v) * p)] if v else None
print(json.dumps({"manifests": len(n), "clientChunksPerRoute": {"min": n[0], "median": q(n, .5), "p90": q(n, .9), "max": n[-1]},
                  "clientBytesPerRoute": {"min": by[0], "median": q(by, .5), "p90": q(by, .9), "max": by[-1]},
                  "clientChunks": len(size), "clientBytes": sum(size.values())}))
