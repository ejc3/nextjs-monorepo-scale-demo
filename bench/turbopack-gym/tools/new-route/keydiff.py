#!/usr/bin/env python3
"""Diagnostic: which part of a task's key differs between the tasks a warm build creates and the seed build's.

  keydiff.py <dir> <edit> [<function name substring>...]

<dir> holds <edit>.new.txt and <edit>.seed-new.txt: the GYM_NEW lines (tools/task-key-log.patch, one per new
task of the logged functions, with its `this` and arguments) of the warm build after the edit and of the cold
build it restored. Per function it prints how many tasks each build created and, for a sample of the warm
build's new tasks, the seed task with the closest key and the spans that differ. A new task whose key differs
from an old one only in a number or a cell is one the cache would have served had that input stayed the same.
"""
import sys, re, collections, difflib
d = sys.argv[1]; edit = sys.argv[2]
P = re.compile(r"GYM_NEW id=TaskId (\d+) fn=(.*?) this=(.*?) arg=(.*)$")
def load(f):
    out = collections.defaultdict(list)
    for l in open(f, errors="replace"):
        m = P.match(l.rstrip("\n"))
        if m: out[m.group(2)].append((m.group(3), m.group(4)))
    return out
seed = load(f"{d}/{edit}.seed-new.txt"); warm = load(f"{d}/{edit}.new.txt")
for fn in sorted(warm, key=lambda k: -len(warm[k])):
    print(f"== {fn}: warm new {len(warm[fn])}, seed {len(seed.get(fn, []))}")
want = sys.argv[3:] or ["ChunkingContext>::chunk_group", "chunk_group_content_operation", "with_chunk_group", "ChunkGroupResult::concatenate"]
tok = re.compile(r"TaskCell\(\d+, \"[^\"]*\"\)|[A-Za-z_]+|\d+|\S")
for w in want:
    for fn in [f for f in warm if w in f]:
        s = seed.get(fn, [])
        print(f"\n#### {fn}")
        # index seed keys by this + first 60 chars of arg
        by_this = collections.defaultdict(list)
        for t, a in s: by_this[t].append(a)
        kinds = collections.Counter()
        shown = 0
        for t, a in warm[fn][:400]:
            cands = by_this.get(t, []) if t != "None" else [x for _, x in s if x[:40] == a[:40]][:200]
            if not cands:
                kinds["no seed task with the same this / prefix"] += 1
                if shown < 2: print("  NEW no candidate: this=", t[:100], "arg=", a[:300]); shown += 1
                continue
            best = max(cands[:300], key=lambda c: difflib.SequenceMatcher(None, c[:1500], a[:1500], autojunk=False).quick_ratio())
            ta, tb = tok.findall(best), tok.findall(a)
            sm = difflib.SequenceMatcher(None, ta, tb, autojunk=False)
            diffs = [(" ".join(ta[i1:i2])[:160], " ".join(tb[j1:j2])[:160]) for op, i1, i2, j1, j2 in sm.get_opcodes() if op != "equal"]
            kinds[f"{len(diffs)} differing spans"] += 1
            if shown < 4:
                print("  warm:", a[:260]); print("  seed:", best[:260])
                for x in diffs[:6]: print("     seed has", repr(x[0]), "| warm has", repr(x[1]))
                shown += 1
        print("  ", dict(kinds))
