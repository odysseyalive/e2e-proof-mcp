# sandbox.sh: the sandbox guard for a terminal or cli suite. It keeps a run off the real home
# directory, the real tmux server and the real config. Source it from a bash check script:
#
#   . "$ROOT/.claude/skills/test-suite/lib/sandbox.sh"
#   sandbox                      # refuses to start, or sets up the root, HOME, socket and clock
#   shim ssh false               # from here ssh logs each call and runs false
#   sandbox_sh -c 'my-program'   # bash with no profile and no rc files
#   never_ran ssh && echo pass   # the shim is in and its log is empty
#
# It reads e2e-suite.config.json at the project root, four folders up from this file in both
# .claude/skills/test-suite/lib and .agents/skills/test-suite/lib: sandbox.refuseIfSet and
# sandbox.now, read with node, the one interpreter e2e-proof-mcp guarantees. The patterns are
# tmux-revive's test/panel-golden.sh. KEEP=1 keeps the root to look at afterwards.

SANDBOX_CONFIG="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)/e2e-suite.config.json"

# The config read, run by node with the config's path as its one argument. It fails (and so
# sandbox refuses) when the file or its sandbox section is unreadable, when a listed variable is
# set, even empty, and when the clock's name is not a shell name. Otherwise it prints
# <PROJECT>_NOW=<sandbox.now>.
_SANDBOX_READ='
const fs = require("fs"), file = process.argv[1], name = /^[A-Za-z_][A-Za-z0-9_]*$/;
const no = (why) => { console.error(`sandbox: refusing to start: ${why}`); process.exit(1); };
let c;
try { c = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { no(`cannot read ${file}: ${e.message}`); }
const s = c.sandbox || {};
if (!Array.isArray(s.refuseIfSet) || !s.refuseIfSet.every((v) => typeof v === "string" && name.test(v)))
  no(`${file} needs sandbox.refuseIfSet, a list of variable names`);
if (!Number.isSafeInteger(s.now) || s.now < 0) no(`${file} needs sandbox.now, whole seconds since 1970`);
const set = s.refuseIfSet.filter((v) => v in process.env);
if (set.length)
  no(`${set.join(", ")} ${set.length > 1 ? "are" : "is"} set, and can point the run at real config. ` +
    `Run it with env -u ${set.join(" -u ")}, or take the name out of sandbox.refuseIfSet in ${file}.`);
const clock = String(c.project).toUpperCase().replace(/[^A-Z0-9_]/g, "_") + "_NOW";
if (!name.test(clock)) no(`the project name gives ${clock}, which is not a variable name`);
console.log(`${clock}=${s.now}`);
'

# sandbox: refuse to start while a variable in sandbox.refuseIfSet is set (test/e2e.sh's lesson,
# env -u CLAUDE_CONFIG_DIR). Otherwise: a root of its own (SANDBOX_ROOT), a fake HOME in it, a
# private tmux socket (SANDBOX_SOCKET, with TMUX_TMPDIR in the root, so a bare tmux starts its
# server there too), the shim folder first on PATH, and <PROJECT>_NOW set to sandbox.now. The
# root and its tmux servers go when the script exits. It sets the script's EXIT trap.
sandbox() {
	local clock
	clock=$(node -e "$_SANDBOX_READ" "$SANDBOX_CONFIG") || exit 1
	SANDBOX_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/e2e-sandbox.XXXXXX") || exit 1
	trap sandbox_cleanup EXIT
	trap 'exit 1' INT TERM HUP
	unset TMUX TMUX_PANE BASH_ENV # never your tmux, nor your shell's startup file
	mkdir -p "$SANDBOX_ROOT/home" "$SANDBOX_ROOT/shims"
	export SANDBOX_ROOT HOME="$SANDBOX_ROOT/home" SANDBOX_SOCKET="$SANDBOX_ROOT/tmux.sock" \
		TMUX_TMPDIR="$SANDBOX_ROOT" PATH="$SANDBOX_ROOT/shims:$PATH" "$clock"
}

# sandbox_cleanup: the EXIT trap. It ends the tmux servers on the root's own sockets, then
# removes the root unless KEEP is set. SANDBOX_ROOT, the folder mktemp made, is all it removes.
sandbox_cleanup() {
	local s
	for s in "$SANDBOX_ROOT"/tmux.sock "$SANDBOX_ROOT"/tmux-*/*; do
		[[ -S $s ]] && tmux -S "$s" kill-server 2>/dev/null
	done
	[[ -n ${KEEP:-} || -z ${SANDBOX_ROOT:-} ]] || rm -rf "$SANDBOX_ROOT"
}

# sandbox_sh ARGS: bash with no profile and no rc files (neither /etc's nor HOME's), for what
# runs in the sandbox, a tmux pane's shell included.
sandbox_sh() { bash --norc --noprofile "$@"; }

# shim NAME [FAKE]: NAME on PATH becomes a stand-in that adds each call's arguments, one call a
# line, to SANDBOX_ROOT/shims/NAME.log, then runs FAKE (a command such as false, or a path) or,
# with no FAKE, the real NAME. With no real NAME either, it exits 127 as a missing command does.
# A PATH shim stands in for programs only: a shell builtin of the same name is not caught.
shim() {
	local name=${1:-} dir=${SANDBOX_ROOT:-}/shims run
	[[ -n ${SANDBOX_ROOT:-} ]] || { echo "shim: call sandbox first" >&2; return 1; }
	[[ $name =~ ^[A-Za-z0-9._+-]+$ ]] || { echo "shim: not a command name: $name" >&2; return 1; }
	run=$(PATH=${PATH#"$dir:"}; type -P -- "${2:-$name}") ||
		{ [[ -z ${2:-} ]] || { echo "shim: no such command: $2" >&2; return 1; }; }
	{
		echo '#!/bin/bash'
		echo "{ printf '%q ' \"\$@\"; echo; } >>$(printf %q "$dir/$name.log")"
		if [[ -n $run ]]; then echo "exec $(printf %q "$run") \"\$@\""; else echo 'exit 127'; fi
	} >"$dir/$name"
	chmod +x "$dir/$name"
	: >"$dir/$name.log"
	hash -r
}

# never_ran NAME: NAME's shim is in and its log is empty, so nothing called it. It is false when
# something did, and false when no shim went in, so a missing shim never passes for "never ran".
never_ran() { [[ -e ${SANDBOX_ROOT:-}/shims/${1:-}.log && ! -s ${SANDBOX_ROOT:-}/shims/${1:-}.log ]]; }
