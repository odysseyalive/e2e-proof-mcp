# goldens.sh: the helpers a terminal or cli check script calls, beside sandbox.sh. Source both,
# call sandbox, and end the script with check_footer:
#
#   . "$ROOT/.claude/skills/test-suite/lib/sandbox.sh"
#   . "$ROOT/.claude/skills/test-suite/lib/goldens.sh"
#   sandbox
#   check "the help prints" "my-program --help | grep -q Usage"
#   twin_up "$SANDBOX_ROOT/tmux-app/a" "my-program"
#   settle "$SANDBOX_ROOT/tmux-app/a" "ready" && shot "$SANDBOX_ROOT/tmux-app/a" >"$SANDBOX_ROOT/ready"
#   twins "my-program" "my-program --new" "|ready" "Down Enter|opened"
#   check_footer                 # "N passed, M failed", and a status that says whether all passed
#
# check counts pass and FAIL, and check_footer prints the footer suite_audit reads. mask takes
# out of a capture what this project's masks (the masks section of e2e-suite.config.json, read
# with node) say may differ from run to run. shot is a pane's screen, masked, then its cursor.
# settle waits until a pane shows a text and holds still. box picks one drawn box out of a
# capture. twin_up starts a program on a tmux server of its own, and twins sends the same keys
# to two of them and compares their screens step by step. mask.py and box.py, beside this file,
# need python3. All of it is tmux-revive's test/panel-golden.sh, with that project's own parts
# (its panel, fixtures and masks) taken out. Run the script with set -uo pipefail, not set -e:
# check's status is not its result.
#
# The masks come from e2e-suite.config.json at the project root, four folders up from this file,
# or from the file GOLDENS_CONFIG names when it is set before this file is sourced (as
# SANDBOX_CONFIG is for sandbox.sh). mask reads them once a sandbox, so set it before the first
# mask, shot, settle or twins.

_GOLDENS_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GOLDENS_CONFIG="${GOLDENS_CONFIG:-$(cd "$_GOLDENS_LIB/../../../.." && pwd)/e2e-suite.config.json}"

pass=0 fail=0
# check NAME TEST: TEST run by eval, then a pass or FAIL line with NAME, counted. A script may
# also count a failure itself, ((fail++)), when a stage cannot start: the footer carries it.
check() {
	if eval "$2"; then
		printf '  \033[32mpass\033[0m %s\n' "$1"; ((pass++))
	else
		printf '  \033[31mFAIL\033[0m %s\n' "$1"; ((fail++))
	fi
}

# check_footer: the script's last line. The footer suite_audit parses, then a status that is 0
# only when nothing failed.
check_footer() {
	printf '\n%d passed, %d failed\n' "$pass" "$fail"
	((fail == 0))
}

# The masks read, run by node with the config's path and the file to write as its arguments. A
# config with no masks section has no masks. One that is not a list of { "regex", "replace" }
# strings fails, and so mask does. The file holds each pattern, then its replacement, every
# string ending in a NUL byte: mask.py reads that, never the JSON.
_GOLDENS_READ='
const fs = require("fs"), [file, out] = process.argv.slice(1);
const no = (why) => { console.error(`mask: ${why}`); process.exit(1); };
let c;
try { c = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { no(`cannot read ${file}: ${e.message}`); }
const masks = c.masks ?? [];
if (!Array.isArray(masks)) no(`${file}: masks must be a list of { "regex": "...", "replace": "..." }`);
const str = (s) => typeof s === "string" && !s.includes("\0");
masks.forEach((m, i) => {
  if (!m || !str(m.regex) || !m.regex || !str(m.replace))
    no(`${file}: masks[${i}] needs "regex" (a pattern, not empty) and "replace", both strings`);
});
fs.writeFileSync(out, masks.map((m) => `${m.regex}\0${m.replace}\0`).join(""));
'

# mask < CAPTURE: the capture with this project's masks applied, line by line (mask.py). The
# masks are read once a sandbox, into SANDBOX_ROOT/masks. A masks section that does not read, or
# a pattern python cannot compile, stops mask with the reason: a capture never goes through
# unmasked. The read runs with NODE_OPTIONS emptied, as sandbox's does, so a preload cannot
# rewrite the masks.
mask() {
	local f t
	[[ -n ${SANDBOX_ROOT:-} ]] || { echo "mask: call sandbox first" >&2; return 1; }
	f=$SANDBOX_ROOT/masks
	if [[ ! -e $f ]]; then
		t=$(mktemp "$f.XXXXXX") || return 1
		env ${NODE_OPTIONS+NODE_OPTIONS=} node -e "$_GOLDENS_READ" "$GOLDENS_CONFIG" "$t" &&
			mv -f "$t" "$f" || { rm -f "$t"; return 1; }
	fi
	python3 -I "$_GOLDENS_LIB/mask.py" "$f"
}

# box TITLE < CAPTURE (capture-pane -e): only the box titled TITLE and its shadow, cell by cell
# with each cell's colours (box.py), so what changes around it does not count
box() { python3 -I "$_GOLDENS_LIB/box.py" "$1"; }

# shot SOCKET [TARGET]: TARGET's screen (work:panel, the window twin_up makes, unless given) on
# the tmux server at SOCKET, coloured and masked, then its cursor
shot() {
	tmux -S "$1" capture-pane -e -p -t "${2:-work:panel}" | mask || return 1
	tmux -S "$1" display -p -t "${2:-work:panel}" 'cursor #{cursor_x},#{cursor_y},#{cursor_flag}'
}

# settle SOCKET TEXT [TARGET]: until TARGET shows TEXT and holds still for half a second. It
# tries SETTLE_TRIES times (60 unless set), a third of a second apart, and its status says
# whether the screen settled. When it never does, it prints "settle: waited for TEXT", so the
# text a failing check waited for is in that check's dossier (suite_audit greps the product
# source for it).
settle() {
	local a b i
	for i in $(seq 1 "${SETTLE_TRIES:-60}"); do
		a=$(shot "$1" "${3:-}")
		if [[ $a == *"$2"* ]]; then sleep 0.5; b=$(shot "$1" "${3:-}"); [[ $a == "$b" ]] && return 0; fi
		sleep 0.3
	done
	printf 'settle: waited for %s\n' "$2"
	return 1
}

# twin_up SOCKET COMMAND [WIDTHxHEIGHT]: a tmux server of its own at SOCKET, with COMMAND live
# in its window work:panel (130x40 unless given), run by bash with no profile and no rc files.
# SOCKET is a file in a tmux-* folder of SANDBOX_ROOT, where the sandbox's cleanup ends its
# server. twin_up refuses a folder that is a symlink, and a SOCKET that is a link, symbolic or
# hard (a second name for a socket outside the root: its link count is above 1), or that is there
# and is not a socket: each would point kill-server and new-session at a server outside the root.
# A SOCKET that is not there yet is let through, since twin_up makes it.
# A SOCKET longer than AF_UNIX allows (sandbox.sh's _SANDBOX_SUN_MAX bytes, 103 if it is unset) is
# refused before tmux sees it, since tmux would only fail on it with "File name too long".
# A server already on SOCKET is ended first. kill-server returns before that server is gone, and
# a new-session sent while it is still going is lost with it ("server exited unexpectedly"), so
# twin_up waits up to 10 seconds for its pid to go, and fails if it never does. It then removes
# the socket file the dead server leaves, so new-session cannot reach a server still exiting that
# had no pid to wait on. The rm is safe only while SOCKET is a single-link socket in the root, so
# twin_up makes the same check again just before it: a link swapped in during that wait is
# refused too, and the window a racer has shrinks from the whole wait to the moment between the
# re-check and the rm and new-session.
# What stays: a link swapped in between the first check and kill-server, or between the re-check
# and the rm and new-session, would get through; that takes a process racing inside the run as the
# same user, which this guard does not stop.
# The server takes this script's environment, so COMMAND sees the sandbox's HOME, its
# PATH with the shims and its <PROJECT>_NOW clock.
twin_up() {
	local s=${1:-} size=${3:-130x40} max=${_SANDBOX_SUN_MAX:-103} d pid n _
	[[ -n ${SANDBOX_ROOT:-} ]] || { echo "twin_up: call sandbox first" >&2; return 1; }
	d=${s%/*}
	[[ ${d%/*} == "$SANDBOX_ROOT" && ${d##*/} == tmux-* && -n ${s##*/} && ${s##*/} != . && ${s##*/} != .. ]] ||
		{ echo "twin_up: $s is not a socket in a tmux-* folder of $SANDBOX_ROOT" >&2; return 1; }
	n=$(LC_ALL=C; printf %s "${#s}") # bytes, not characters; the subshell keeps LC_ALL=C from tmux
	((n <= max)) ||
		{ echo "twin_up: $s is $n bytes, over the $max a socket path can be (AF_UNIX sun_path is $((max + 1)) bytes with its NUL), so tmux would fail on it with \"File name too long\"; use a shorter TMPDIR or socket name" >&2; return 1; }
	[[ ! -L $d && ! -L $s && ( ! -e $s || ( -S $s && -n $(find "$s" -prune -links 1 2>/dev/null) ) ) ]] ||
		{ echo "twin_up: $s is a link (symbolic or hard) or not a socket, or in a folder that is a link, so it could reach a server outside $SANDBOX_ROOT" >&2; return 1; }
	[[ $size =~ ^[0-9]+x[0-9]+$ ]] || { echo "twin_up: $size is not WIDTHxHEIGHT" >&2; return 1; }
	mkdir -p -m 700 "$d" || return 1
	pid=$(tmux -S "$s" display -p '#{pid}' 2>/dev/null)
	tmux -S "$s" kill-server 2>/dev/null
	if [[ $pid =~ ^[0-9]+$ ]]; then
		for _ in $(seq 1 100); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
		! kill -0 "$pid" 2>/dev/null ||
			{ echo "twin_up: the tmux server at $s (pid $pid) did not exit within 10 seconds of kill-server" >&2; return 1; }
	fi
	[[ ! -L $d && ! -L $s && ( ! -e $s || ( -S $s && -n $(find "$s" -prune -links 1 2>/dev/null) ) ) ]] || { echo "twin_up: $s became a link (symbolic or hard) or not a socket, or its folder a link, while its old server exited, so it could reach a server outside $SANDBOX_ROOT" >&2; return 1; }
	rm -f "$s"
	tmux -S "$s" -f /dev/null new-session -d -s work -n panel -x "${size%x*}" -y "${size#*x}" \
		bash --norc --noprofile -c "$2"
}

# twins A B STEP...: commands A and B, each started by twin_up on a server of its own
# (SANDBOX_ROOT/tmux-twins/a and b), the same keys sent to both, and after each step one check
# that their screens and cursors are the same, masked, with the step's text on them. A STEP is
# KEYS|TEXT: KEYS are tmux send-keys names split on spaces, sent one at a time to both (an empty
# KEYS is the start), and TEXT is what both screens then come to show. A screen that moves on
# its own gets eight tries, a moment apart, for the two shots to agree. A difference prints the
# first lines of the diff before its FAIL line, so suite_audit puts them in that FAIL's dossier.
twins() {
	local A B step keys k _
	local -a ks
	[[ -n ${SANDBOX_ROOT:-} ]] || { echo "twins: call sandbox first" >&2; return 1; }
	A=$SANDBOX_ROOT/tmux-twins/a B=$SANDBOX_ROOT/tmux-twins/b
	echo "twins: A $1, B $2"
	twin_up "$A" "$1" && twin_up "$B" "$2" || { ((fail++)); return 1; }
	shift 2
	for step in "$@"; do
		keys=${step%%|*} TWINS_TEXT=${step#*|} # the text by name, so a quote in it is just a quote
		read -ra ks <<<"$keys"
		for k in ${ks[@]+"${ks[@]}"}; do
			tmux -S "$A" send-keys -t work:panel "$k"; tmux -S "$B" send-keys -t work:panel "$k"; sleep 0.1
		done
		settle "$A" "$TWINS_TEXT" && settle "$B" "$TWINS_TEXT"
		for _ in 1 2 3 4 5 6 7 8; do
			shot "$A" >"$SANDBOX_ROOT/shot.a"
			shot "$B" >"$SANDBOX_ROOT/shot.b"
			cmp -s "$SANDBOX_ROOT/shot.a" "$SANDBOX_ROOT/shot.b" && break
			sleep 0.2
		done
		cmp -s "$SANDBOX_ROOT/shot.a" "$SANDBOX_ROOT/shot.b" ||
			diff "$SANDBOX_ROOT/shot.a" "$SANDBOX_ROOT/shot.b" | head -6 | sed 's/^/      /'
		check "after '${keys:-the start}': the same screen and cursor ($TWINS_TEXT)" \
			'grep -aqF -- "$TWINS_TEXT" "$SANDBOX_ROOT/shot.a" && cmp -s "$SANDBOX_ROOT/shot.a" "$SANDBOX_ROOT/shot.b"'
	done
}
