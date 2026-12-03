#!/usr/bin/env python3
"""Compare two Next.js (Turbopack) build outputs of the same app, before and after an edit: which emitted files
changed, and whether a changed file differs only in the chunk file names it embeds.

  compare.py <out-a> <out-b> [--edit edit.json] [--app monolith.json] [--versions "next react"] > result.json

Chunk names carry a 13-character hash right before `.js`, `._.js` or `.css` (static/chunks/0-1eufmswklfw.js,
server/chunks/ssr/src_features_f020_1kaf3wzkghiih._.js). A *token* is that hash of a chunk file that exists in
either output.
  normalized content   every token that stands right before such a suffix is replaced by one placeholder. Two files
                       with equal normalized content differ only in which chunk names they embed. It cannot tell a
                       renamed reference from a reference to a different chunk with the same name shape.
  mapped content       stricter: a rename map old token -> new token is built from the chunk pairs (below), applied
                       to the file of A, and the result compared byte for byte with the file of B. Equal means every
                       difference is a rename of the map, at the same place.
A chunk that exists only in A is paired with one that exists only in B when their names without the token and their
normalized contents are equal ("renamed, same content apart from embedded names"). What is left unpaired is paired by
name shape and closest content (difflib), and reported as really changed.
"""
import sys, os, re, json, hashlib, difflib, collections, argparse
from multiprocessing import Pool

SKIP_TOP = {"cache", "trace", "trace-build", "trace-turbopack"}
SUFFIX = rb"(?=(?:\._)?\.(?:js|css))"
TOKEN_AT = re.compile(rb"[0-9a-z_-]{13}" + SUFFIX)
NAME_TOKEN = re.compile(r"([0-9a-z_-]{13})((?:\._)?\.(?:js|css))$")

def kind(rel):
    if rel.endswith(".map"): return "source map"
    if rel.endswith("_client-reference-manifest.js"): return "client reference manifest"
    if rel.startswith("static/chunks/") and rel.endswith(".js"): return "client JS chunk"
    if rel.startswith("static/chunks/") and rel.endswith(".css"): return "client CSS chunk"
    if rel.startswith("server/chunks/") and rel.endswith(".js"): return "server chunk"
    if rel.endswith(".nft.json"): return "file trace (nft.json)"
    if rel.endswith(".json") or rel.startswith("static/") and rel.endswith(".js"): return "other manifest"
    if rel.startswith("server/") and rel.endswith(".js"): return "server entry (page.js, route.js)"
    return "rest"
CHUNK_KINDS = ("client JS chunk", "client CSS chunk", "server chunk")

def walk(root):
    out = []
    for top in sorted(os.listdir(root)):
        if top in SKIP_TOP: continue
        p = os.path.join(root, top)
        if os.path.isfile(p): out.append(top); continue
        for d, _, fs in os.walk(p):
            for f in fs: out.append(os.path.relpath(os.path.join(d, f), root))
    return out

TOKENS = set(); MAP = {}
def init(tokens, mp):
    global TOKENS, MAP
    TOKENS = tokens; MAP = mp
def sha(b): return hashlib.sha1(b).hexdigest()
def digest(args):
    root, rel = args
    b = open(os.path.join(root, rel), "rb").read()
    n = [0]
    def r(m):
        t = m.group(0)
        if t in TOKENS: n[0] += 1; return b"\xa7"
        return t
    norm = TOKEN_AT.sub(r, b)
    return rel, sha(b), sha(norm), len(b), n[0]
def mapped(args):
    root, rel = args
    b = open(os.path.join(root, rel), "rb").read()
    return rel, sha(TOKEN_AT.sub(lambda m: MAP.get(m.group(0), m.group(0)), b))
def norm_text(root, rel):
    b = open(os.path.join(root, rel), "rb").read()
    return TOKEN_AT.sub(lambda m: b"\xa7" if m.group(0) in TOKENS else m.group(0), b).decode("utf8", "replace")
def name_token(rel):
    m = NAME_TOKEN.search(rel)
    return (rel[:m.start(1)] + "§" + m.group(2), m.group(1).encode()) if m else (rel, None)

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("a"); ap.add_argument("b")
    ap.add_argument("--edit"); ap.add_argument("--app"); ap.add_argument("--versions"); ap.add_argument("--seed-strings", default="")
    o = ap.parse_args()
    A, B = o.a, o.b
    fa, fb = walk(A), walk(B)
    tokens = set()
    for rel in fa + fb:
        if kind(rel) in CHUNK_KINDS:
            t = name_token(rel)[1]
            if t: tokens.add(t)
    with Pool(initializer=init, initargs=(tokens, {})) as pool:
        da = {r[0]: r[1:] for r in pool.imap_unordered(digest, [(A, f) for f in fa], chunksize=64)}
        db = {r[0]: r[1:] for r in pool.imap_unordered(digest, [(B, f) for f in fb], chunksize=64)}
    init(tokens, {})
    kinds = sorted({kind(r) for r in list(da) + list(db)})
    per = {k: collections.Counter() for k in kinds}
    differ = collections.defaultdict(list); onlyA = collections.defaultdict(list); onlyB = collections.defaultdict(list)
    for rel in da:
        k = kind(rel); per[k]["inA"] += 1
        if rel not in db: onlyA[k].append(rel); per[k]["onlyInA"] += 1
        elif da[rel][0] == db[rel][0]: per[k]["samePathSameBytes"] += 1
        else:
            per[k]["samePathDifferent"] += 1; differ[k].append(rel)
            if da[rel][1] == db[rel][1]: per[k]["samePathDifferentOnlyInEmbeddedChunkNames"] += 1
    for rel in db:
        k = kind(rel); per[k]["inB"] += 1
        if rel not in da: onlyB[k].append(rel); per[k]["onlyInB"] += 1

    # pair chunks that exist on one side only
    rename = {}          # old token -> new token (unambiguous pairs)
    pairs = collections.defaultdict(list); ambiguous = collections.Counter(); unpairedA = collections.defaultdict(list); unpairedB = collections.defaultdict(list)
    for k in CHUNK_KINDS:
        ga = collections.defaultdict(list); gb = collections.defaultdict(list)
        for rel in onlyA[k]: ga[(name_token(rel)[0], da[rel][1])].append(rel)
        for rel in onlyB[k]: gb[(name_token(rel)[0], db[rel][1])].append(rel)
        for key in set(ga) | set(gb):
            xa, xb = sorted(ga.get(key, [])), sorted(gb.get(key, []))
            n = min(len(xa), len(xb))
            if n == 1 and len(xa) == 1 and len(xb) == 1:
                pairs[k].append((xa[0], xb[0])); rename[name_token(xa[0])[1]] = name_token(xb[0])[1]
            elif n:
                ambiguous[k] += n
                for i in range(n): pairs[k].append((xa[i], xb[i]))
            unpairedA[k] += xa[n:]; unpairedB[k] += xb[n:]
    # really changed chunks: pair what is left by name shape and closest normalized content
    seed = []
    for k in CHUNK_KINDS:
        left = list(unpairedB[k])
        for ra in sorted(unpairedA[k]):
            shape = name_token(ra)[0]
            cands = sorted((rb for rb in left if name_token(rb)[0] == shape), key=lambda rb: abs(db[rb][2] - da[ra][2]))[:12]
            if not cands: seed.append({"kind": k, "a": ra, "b": None}); continue
            ta = norm_text(A, ra); best = None
            for rb in cands:
                q = difflib.SequenceMatcher(None, ta, norm_text(B, rb), autojunk=False).quick_ratio()
                if not best or q > best[0]: best = (q, rb)
            q, rb = best
            if q < 0.5: seed.append({"kind": k, "a": ra, "b": None}); continue
            left.remove(rb); tb = norm_text(B, rb)
            sm = difflib.SequenceMatcher(None, ta, tb, autojunk=False)
            ops = [(tag, ta[i1:i2][:160], tb[j1:j2][:160]) for tag, i1, i2, j1, j2 in sm.get_opcodes() if tag != "equal"]
            rename[name_token(ra)[1]] = name_token(rb)[1]
            seed.append({"kind": k, "a": ra, "b": rb, "bytesA": da[ra][2], "bytesB": db[rb][2], "similarity": round(sm.ratio(), 4), "edits": len(ops), "firstEdits": [{"op": t, "a": x, "b": y} for t, x, y in ops[:6]]})
        for rb in left: seed.append({"kind": k, "a": None, "b": rb, "bytesB": db[rb][2]})
    # same-path chunks whose normalized content differs are really changed too
    for k in CHUNK_KINDS:
        for rel in differ[k]:
            if da[rel][1] != db[rel][1]:
                ta, tb = norm_text(A, rel), norm_text(B, rel)
                sm = difflib.SequenceMatcher(None, ta, tb, autojunk=False)
                ops = [(tag, ta[i1:i2][:160], tb[j1:j2][:160]) for tag, i1, i2, j1, j2 in sm.get_opcodes() if tag != "equal"]
                seed.append({"kind": k, "a": rel, "b": rel, "samePath": True, "similarity": round(sm.ratio(), 4), "edits": len(ops), "firstEdits": [{"op": t, "a": x, "b": y} for t, x, y in ops[:6]]})

    # strict check with the rename map
    todo = [(k, ra, rb) for k in CHUNK_KINDS for ra, rb in pairs[k]] + [(k, rel, rel) for k in kinds for rel in differ[k]]
    with Pool(initializer=init, initargs=(tokens, rename)) as pool:
        ma = dict(pool.imap_unordered(mapped, [(A, ra) for _, ra, _ in todo], chunksize=64))
    strict = collections.defaultdict(collections.Counter)
    for k, ra, rb in todo:
        strict[k]["checked"] += 1
        if ma[ra] == db[rb][0]: strict[k]["equalAfterApplyingTheRenameMap"] += 1

    # where the given strings are (the edited module's label, the new import's target)
    found = {}
    for s in [x for x in o.seed_strings.split(",") if x]:
        found[s] = {}
        for name, root, files in (("a", A, fa), ("b", B, fb)):
            hits = []
            for rel in files:
                if kind(rel) in CHUNK_KINDS and s.encode() in open(os.path.join(root, rel), "rb").read(): hits.append(rel)
            found[s][name] = sorted(hits)

    res = {
        "what": "two cold builds of one generated app with the stock binding: the tree as generated (a), and after one import edit (b)",
        "versions": o.versions, "app": json.load(open(o.app)) if o.app else None, "edit": json.load(open(o.edit)) if o.edit else None,
        "tokens": len(tokens),
        "files": {k: dict(per[k]) for k in kinds},
        "total": {x: sum(per[k][x] for k in kinds) for x in ("inA", "inB", "samePathSameBytes", "samePathDifferent", "samePathDifferentOnlyInEmbeddedChunkNames", "onlyInA", "onlyInB")},
        "chunks": {k: {
            "renamedSameContentApartFromEmbeddedNames": len(pairs[k]), "ofThoseAmbiguousPairing": ambiguous[k],
            "renamedOrReplacedWithOtherContent": sum(1 for s in seed if s["kind"] == k and s["a"] and s["b"] and not s.get("samePath")),
            "samePathReallyChanged": sum(1 for s in seed if s["kind"] == k and s.get("samePath")),
            "removed": sum(1 for s in seed if s["kind"] == k and s["a"] and not s["b"]), "added": sum(1 for s in seed if s["kind"] == k and s["b"] and not s["a"]),
        } for k in CHUNK_KINDS},
        "strict": {k: dict(v) for k, v in strict.items()},
        "reallyChanged": seed,
        "strings": found,
        "renameSamples": {k: pairs[k][:5] for k in CHUNK_KINDS},
        "differSamples": {k: sorted(differ[k])[:5] for k in kinds if differ[k]},
        "restDifferent": sorted(differ.get("rest", []))[:40], "otherManifestDifferent": sorted(differ.get("other manifest", []))[:40],
    }
    json.dump(res, sys.stdout, indent=1); print()

if __name__ == "__main__": main()
