#!/usr/bin/env python3
"""For server entries that differ only in line order: which lines moved, and do the moved chunks hold the newly
imported util (label u012-)?   moved.py <out-a> <out-b>"""
import sys, os, re, collections, json
A, B = sys.argv[1], sys.argv[2]
moved = collections.Counter(); n = 0; shifts = collections.Counter(); sample = None
for root, _, files in os.walk(os.path.join(A, "server", "app")):
    for f in files:
        if f not in ("page.js", "route.js"): continue
        pa = os.path.join(root, f); pb = os.path.join(B, os.path.relpath(pa, A))
        ta, tb = open(pa).read().split("\n"), open(pb).read().split("\n")
        if ta == tb or sorted(ta) != sorted(tb): continue
        n += 1
        # lines whose removal makes the two orders equal: the smallest set is approximated by the lines not in the LCS
        import difflib
        sm = difflib.SequenceMatcher(None, ta, tb, autojunk=False)
        keep = set()
        for blk in sm.get_matching_blocks(): keep.update(ta[blk.a:blk.a + blk.size])
        mv = [l for l in ta if l not in keep]
        shifts[len(mv)] += 1
        for l in mv:
            m = re.search(r'R\.c\("([^"]+)"\)', l); moved[m.group(1) if m else l[:60]] += 1
        if sample is None: sample = {"file": os.path.relpath(pa, A), "moved": mv[:4], "indexInA": [ta.index(x) for x in mv[:4]], "indexInB": [tb.index(x) for x in mv[:4]], "lines": len(ta)}
top = moved.most_common(6)
def has(chunk, needle):
    p = os.path.join(A, chunk)
    return os.path.exists(p) and needle in open(p, "rb").read()
print(json.dumps({"orderOnlyEntries": n, "linesMovedPerEntry": dict(shifts.most_common(5)), "distinctMovedChunks": len(moved),
                  "mostMoved": [{"chunk": c, "entries": k, "holdsU012": has(c, b"u012-0"), "holdsF001m01": has(c, b"f001m01-0")} for c, k in top], "sample": sample}, indent=1))
