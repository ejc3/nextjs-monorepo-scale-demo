#!/usr/bin/env python3
"""Why does one import edit change 499 client chunks? For the client chunks that exist only after the edit:
what each contains (modules by id, feature/util labels), whether they hold the same module, how many routes list each
(client reference manifests), and how the changed module is spread over all client chunks.
  why499.py <out-a> <out-b> <inserted text, e.g. 'a.i(748732'>"""
import sys, os, re, json, collections
A, B, INS = sys.argv[1], sys.argv[2], sys.argv[3].encode()
def chunks(d):
    p = os.path.join(d, "static", "chunks"); return {f: os.path.join(p, f) for f in os.listdir(p) if f.endswith(".js")}
ca, cb = chunks(A), chunks(B)
new = sorted(set(cb) - set(ca)); gone = sorted(set(ca) - set(cb))
MOD = re.compile(rb"(?:^|[\[,}\)])(\d{3,7}),(?:\(?[a-z](?:,[a-z])*\)?=>|function)")
FEAT = re.compile(rb"\bf(\d{3})m(\d\d)-\d"); UTIL = re.compile(rb"\bu(\d{3})-\d"); UI = re.compile(rb"\bc(\d{3})-\d")
info = {}
owner = collections.Counter(); owner_labels = {}
for f in new:
    t = open(cb[f], "rb").read()
    mods = [(m.start(1), int(m.group(1))) for m in MOD.finditer(t)]
    i = t.find(INS)
    own = None
    if i >= 0:
        prev = [(p, m) for p, m in mods if p < i]
        if prev:
            own = prev[-1][1]
            nxt = [p for p, m in mods if p > i]
            body = t[prev[-1][0]:(nxt[0] if nxt else len(t))]
            owner_labels[own] = {"bytes": len(body), "features": sorted({x.decode() for x in FEAT.findall(body) and [m.group(1) for m in FEAT.finditer(body)]}),
                                 "featureModules": sorted({(m.group(1) + b"m" + m.group(2)).decode() for m in FEAT.finditer(body)})[:40],
                                 "utils": sorted({m.group(1).decode() for m in UTIL.finditer(body)})[:20], "head": body[:160].decode("utf8", "replace")}
    owner[own] += 1
    info[f] = {"bytes": len(t), "modules": [m for _, m in mods], "hasInsert": i >= 0, "owner": own,
               "features": sorted({m.group(1).decode() for m in FEAT.finditer(t)}), "useClient": t.count(b"use client")}
# how many of ALL client chunks in b hold the owner module id(s)
own_ids = [o for o in owner if o is not None]
hold = collections.Counter()
for f, p in cb.items():
    t = open(p, "rb").read()
    for o in own_ids:
        if re.search(rb"(?:^|[\[,}\)])%d,(?:\(?[a-z](?:,[a-z])*\)?=>|function)" % o, t): hold[o] += 1
# routes per chunk: client reference manifests under server/app
routes = collections.defaultdict(set); nman = 0
for root, _, files in os.walk(os.path.join(B, "server", "app")):
    for fn in files:
        if fn.endswith("_client-reference-manifest.js"):
            nman += 1; t = open(os.path.join(root, fn), "rb").read()
            for m in re.finditer(rb'p[0-9]\+"([0-9a-z_-]{13}\.js)"', t):
                routes[m.group(1).decode()].add(os.path.relpath(os.path.join(root, fn), B))
rc = [len(routes.get(f, ())) for f in new]
sizes = sorted(v["bytes"] for v in info.values()); nm = sorted(len(v["modules"]) for v in info.values())
modsets = collections.Counter(tuple(sorted(v["modules"])) for v in info.values())
# which module ids are shared by all the new chunks, and how many distinct other ids
allmods = collections.Counter(m for v in info.values() for m in set(v["modules"]))
common = sorted(m for m, c in allmods.items() if c == len(new))
featc = collections.Counter(x for v in info.values() for x in v["features"])
# the page a chunk belongs to: which page-specific feature labels sit beside f001
out = {
 "newClientChunks": len(new), "goneClientChunks": len(gone), "clientChunksInB": len(cb), "manifests": nman,
 "withTheInsert": sum(v["hasInsert"] for v in info.values()),
 "ownerModuleIds": {str(k): v for k, v in owner.items()}, "ownerModule": {str(k): v for k, v in owner_labels.items()},
 "clientChunksHoldingOwnerModule": {str(k): v for k, v in hold.items()},
 "bytes": {"min": sizes[0], "median": sizes[len(sizes)//2], "max": sizes[-1], "total": sum(sizes)},
 "modulesPerChunk": {"min": nm[0], "median": nm[len(nm)//2], "max": nm[-1]},
 "distinctModuleSets": len(modsets), "largestGroupWithSameModuleSet": max(modsets.values()),
 "moduleIdsInEveryNewChunk": common[:30], "distinctModuleIdsOverall": len(allmods),
 "routesListingAChunk": {"min": min(rc), "median": sorted(rc)[len(rc)//2], "max": max(rc), "chunksListedByOneRoute": sum(1 for x in rc if x == 1), "chunksListedByNoManifest": sum(1 for x in rc if x == 0)},
 "featuresPerChunk": {"median": sorted(len(v["features"]) for v in info.values())[len(info)//2], "max": max(len(v["features"]) for v in info.values())},
 "mostCommonFeatures": featc.most_common(8),
 "samples": {f: {**{k: (x if k != "modules" else x[:40]) for k, x in info[f].items()}, "routes": sorted(routes.get(f, ()))[:3]} for f in new[:3]},
}
print(json.dumps(out, indent=1))
