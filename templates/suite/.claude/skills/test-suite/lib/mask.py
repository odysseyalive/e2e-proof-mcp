import re, sys
# mask.py MASKS < CAPTURE (capture-pane -e): what may differ between two runs of the same screen
# taken out, line by line. MASKS is the file goldens.sh's mask writes from the masks section of
# e2e-suite.config.json: each pattern, then its replacement, every string ending in a NUL byte.
# A pattern is Python re syntax and meets each line with its colour escapes still in it; the
# replacement may name a group (\1). The pattern of tmux-revive's test/panel-golden.sh mask.py,
# its own masks (CPU, memory, the cpu graph, the banner's cursor) made this project's config.
strings = open(sys.argv[1], "rb").read().decode("utf-8").split("\0")[:-1]
masks = []
for i in range(0, len(strings) - 1, 2):
    try:
        masks.append((re.compile(strings[i]), strings[i + 1]))
    except re.error as e:
        sys.exit(f"mask.py: masks[{i // 2}].regex {strings[i]!r} is not a Python pattern: {e}")
sys.stdout.reconfigure(errors="surrogateescape")
for line in sys.stdin.buffer.read().decode("utf-8", "surrogateescape").split("\n"):
    for n, (pattern, replace) in enumerate(masks):
        try:
            line = pattern.sub(replace, line)
        except re.error as e:
            sys.exit(f"mask.py: masks[{n}].replace {replace!r}: {e}")
    print(line)
