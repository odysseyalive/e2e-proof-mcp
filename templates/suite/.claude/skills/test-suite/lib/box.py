import re, sys
# box.py TITLE < CAPTURE (capture-pane -e): only the box titled TITLE, its shadow too, cell by
# cell with each cell's colours and attributes as tmux keeps them, so what differs around it
# (the screen going on under it) doesn't count. The box is drawn with ╔ ╗ ╚, TITLE in its top
# row with a space each side, and a shadow one cell right and one row down. tmux-revive's
# test/panel-golden.sh box.py, as it is there, with an error that names a missing box.
title = sys.argv[1]
sys.stdout.reconfigure(errors="surrogateescape")
rows = []
for line in sys.stdin.buffer.read().decode("utf-8", "surrogateescape").split("\n"):
    a, cells, i = {}, [], 0
    while i < len(line):
        m = re.match(r"\x1b\[([0-9;:]*)m", line[i:])
        if m:
            ps = [int(x) if x else 0 for x in re.split("[;:]", m.group(1))] or [0]
            j = 0
            while j < len(ps):
                p = ps[j]
                if p == 0: a = {}
                elif p in (38, 48) and j + 1 < len(ps):
                    n = 3 if ps[j + 1] == 5 else 5
                    a["fg" if p == 38 else "bg"] = tuple(ps[j:j + n]); j += n - 1
                elif 30 <= p <= 37 or 90 <= p <= 97: a["fg"] = p
                elif 40 <= p <= 47 or 100 <= p <= 107: a["bg"] = p
                elif p == 39: a.pop("fg", None)
                elif p == 49: a.pop("bg", None)
                elif p == 22: a.pop(1, None); a.pop(2, None)
                elif 23 <= p <= 29: a.pop(p - 20, None)
                else: a[p] = 1
                j += 1
            i += m.end()
            continue
        cells.append((tuple(sorted(a.items(), key=str)), line[i])); i += 1
    rows.append(cells)
plain = ["".join(c for _, c in r) for r in rows]
try:
    top = next(i for i, l in enumerate(plain) if " " + title + " " in l and "╔" in l)
    left = plain[top].index("╔")
    right = plain[top].index("╗", left)
    bot = next(i for i in range(top + 1, len(plain)) if plain[i][left:left + 1] == "╚")
except (StopIteration, ValueError):
    sys.exit(f"box.py: no box titled {title!r} (╔ … {title} … ╗ over a ╚) on the screen")
# the frame's top row, the rows with their shadow cell at the right, and the shadow row under it
print(top, left, rows[top][left:right + 1])
for i in range(top + 1, bot + 1):
    print(i, left, rows[i][left:right + 2])
print(bot + 1, left + 1, rows[bot + 1][left + 1:right + 2] if bot + 1 < len(rows) else [])
