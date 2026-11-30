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
# .claude/skills/test-suite/lib and .agents/skills/test-suite/lib, or the file SANDBOX_CONFIG
# names when it is set before this file is sourced: sandbox.refuseIfSet and sandbox.now, read with
# node, the one interpreter e2e-proof-mcp guarantees. The patterns are tmux-revive's
# test/panel-golden.sh. KEEP=1 keeps the root to look at afterwards.

SANDBOX_CONFIG="${SANDBOX_CONFIG:-$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../../.." && pwd)/e2e-suite.config.json}"

# What shim and never_ran take as a command name: no slash, and no leading . or -, so neither
# . nor .. nor an option can be one.
_SANDBOX_NAME='^[A-Za-z0-9_+][A-Za-z0-9._+-]*$'

# The longest a tmux socket path can be, in bytes: AF_UNIX sun_path is 108 bytes on Linux and 104
# on macOS and the BSDs, its NUL terminator included, and tmux refuses any path that does not fit.
[[ $OSTYPE == linux* ]] && _SANDBOX_SUN_MAX=107 || _SANDBOX_SUN_MAX=103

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
# env -u CLAUDE_CONFIG_DIR), or when the config read prints anything but one <PROJECT>_NOW=<digits>
# line (it runs with NODE_OPTIONS emptied, so a preload cannot rewrite it), or when TMPDIR is so long
# that a bare tmux's socket path in the root would not fit AF_UNIX's limit (_SANDBOX_SUN_MAX). Otherwise: a root of
# its own (SANDBOX_ROOT, an absolute path even when TMPDIR is relative), a fake HOME in it, a
# private tmux socket (SANDBOX_SOCKET, with TMUX_TMPDIR in the root, so a bare tmux starts its
# server there too), XDG_RUNTIME_DIR a mode-700 folder in the root, SHELL a stub in the root that
# runs this script's own bash (BASH, by absolute path) with no profile and no rc files, the shim
# folder first on PATH, and <PROJECT>_NOW set to sandbox.now. It unsets TMUX, TMUX_PANE,
# BASH_ENV, ENV, ZDOTDIR, HISTFILE, PROMPT_COMMAND, SSH_AUTH_SOCK and DBUS_SESSION_BUS_ADDRESS
# (so an interactive bash, a bare tmux pane's included, keeps its history under the fake HOME and
# runs no inherited PROMPT_COMMAND), stops exporting SHELLOPTS and BASHOPTS, and removes every
# exported function: the ones bash imported from the environment, and any the script exported
# itself before calling sandbox. A BASH_FUNC_ entry
# bash refused to import stays in the environment, and every bash refuses it the same way.
# Any variable not in that unset list passes through from the script's own environment; a project
# refuses one by adding its name to sandbox.refuseIfSet.
# The root and its tmux servers go when the script exits. It sets the script's EXIT trap.
sandbox() {
	local clock tmp f n
	# NODE_OPTIONS, when set, reaches node empty: no preload loads, and refuseIfSet still sees it.
	clock=$(env ${NODE_OPTIONS+NODE_OPTIONS=} node -e "$_SANDBOX_READ" "$SANDBOX_CONFIG") || exit 1
	[[ $clock =~ ^[A-Z_][A-Z0-9_]*_NOW=[0-9]+$ ]] || {
		echo "sandbox: refusing to start: the config read printed something other than <PROJECT>_NOW=<seconds>" >&2
		exit 1
	}
	tmp=$(CDPATH= cd -- "${TMPDIR:-/tmp}" && pwd -P) || exit 1
	# The longest socket path it places, as mktemp will make it: a bare tmux's, TMUX_TMPDIR/tmux-UID/default
	# (SANDBOX_SOCKET, tmux.sock, is shorter). Measured in bytes, in a subshell so LC_ALL=C stays there.
	f=$tmp/e2e-sandbox.XXXXXX/tmux-${UID:-$(id -u)}/default
	n=$(LC_ALL=C; printf %s "${#f}")
	((n <= _SANDBOX_SUN_MAX)) || {
		echo "sandbox: refusing to start: its tmux socket $f would be $n bytes, over the $_SANDBOX_SUN_MAX a socket path can be (AF_UNIX sun_path is $((_SANDBOX_SUN_MAX + 1)) bytes with its NUL), so tmux would fail on it with \"File name too long\". Set TMPDIR to a shorter folder." >&2
		exit 1
	}
	SANDBOX_ROOT=$(mktemp -d "$tmp/e2e-sandbox.XXXXXX") || exit 1
	# The path is written into the trap now, so reassigning SANDBOX_ROOT later changes nothing.
	trap "sandbox_cleanup $(printf %q "$SANDBOX_ROOT")" EXIT
	trap 'exit 1' INT TERM HUP
	# Not your tmux, your shell's startup files, history file or prompt command, nor your agent or
	# session bus sockets.
	unset TMUX TMUX_PANE BASH_ENV ENV ZDOTDIR HISTFILE PROMPT_COMMAND SSH_AUTH_SOCK DBUS_SESSION_BUS_ADDRESS
	export -n SHELLOPTS BASHOPTS # readonly in bash, so they cannot be unset, only kept from children
	while read -r _ _ f; do unset -f "$f"; done < <(declare -Fx)
	mkdir -p "$SANDBOX_ROOT/home" "$SANDBOX_ROOT/shims" && mkdir -m 700 "$SANDBOX_ROOT/run" || exit 1
	printf '#!/bin/bash\nexec %q --norc --noprofile "$@"\n' "$BASH" >"$SANDBOX_ROOT/shell" &&
		chmod +x "$SANDBOX_ROOT/shell" || exit 1
	export SANDBOX_ROOT HOME="$SANDBOX_ROOT/home" SANDBOX_SOCKET="$SANDBOX_ROOT/tmux.sock" \
		TMUX_TMPDIR="$SANDBOX_ROOT" XDG_RUNTIME_DIR="$SANDBOX_ROOT/run" SHELL="$SANDBOX_ROOT/shell" \
		PATH="$SANDBOX_ROOT/shims:$PATH" "$clock"
}

# sandbox_cleanup ROOT: the EXIT trap, given the folder mktemp made when sandbox set it. It ends the
# tmux servers on that folder's own sockets, then removes the folder unless KEEP is set. ROOT is all
# it removes: it never reads SANDBOX_ROOT, so a script that reassigns it cannot aim the rm -rf. A
# socket that is a symlink, sits in a folder that is a symlink, or has more than one name (a hard
# link: its link count is above 1) is skipped, so neither kind of link planted in the root ends a
# tmux server outside it. A socket tmux made in the root has one name and is ended.
# What stays: a link swapped in between this check and kill-server would get through; that takes
# a process racing inside the run as the same user, which this guard does not stop.
sandbox_cleanup() {
	local root=${1:-} s
	[[ -n $root ]] || return 0
	for s in "$root"/tmux.sock "$root"/tmux-*/*; do
		[[ -S $s && ! -L $s && ! -L ${s%/*} && -n $(find "$s" -prune -links 1 2>/dev/null) ]] &&
			tmux -S "$s" kill-server 2>/dev/null
	done
	[[ -n ${KEEP:-} ]] || rm -rf -- "$root"
}

# sandbox_sh ARGS: bash with no profile and no rc files (neither /etc's nor HOME's), for what the
# check script runs in the sandbox itself; it runs the bash found on PATH. A tmux pane is not run
# through it: tmux starts a pane's shell from SHELL, and sandbox points SHELL at a stub that runs the
# check script's own bash by absolute path with the same two flags, so a bare pane reads no rc or
# profile either. A pane whose command names its own shell, or a tmux config that sets
# default-shell, is outside both.
sandbox_sh() { bash --norc --noprofile "$@"; }

# shim NAME [FAKE]: NAME on PATH becomes a stand-in that adds each call's arguments, one call a
# line, to SANDBOX_ROOT/shims/NAME.log, then runs FAKE (a command such as false, or a path) or,
# with no FAKE, the real NAME. With no real NAME either, it exits 127 as a missing command does.
# The real command is looked up with the shim folder taken out of every place on PATH. A FAKE or
# real command that is in the shim folder, or is a symlink (followed to its end) into it, is
# refused, and so is one that turns out to be the stand-in itself once it is written (a link left
# at the stand-in's own name); that refusal removes the stand-in. Not seen: a hard link to a shim,
# or a program elsewhere that itself runs a shim.
# It fails, and installs nothing that never_ran would pass, when it cannot write the stand-in or
# its log. A PATH shim stands in for programs only: a shell builtin of the same name is not caught.
shim() {
	local name=${1:-} dir=${SANDBOX_ROOT:-}/shims run real why= rest=$PATH: p clean=
	[[ -n ${SANDBOX_ROOT:-} ]] || { echo "shim: call sandbox first" >&2; return 1; }
	[[ $name =~ $_SANDBOX_NAME ]] || { echo "shim: not a command name: $name" >&2; return 1; }
	while [[ -n $rest ]]; do
		p=${rest%%:*} rest=${rest#*:}
		[[ -n $p && $p -ef $dir ]] || clean+=:$p
	done
	run=$(PATH=${clean#:}; type -P -- "${2:-$name}") ||
		{ [[ -z ${2:-} ]] || { echo "shim: no such command: $2" >&2; return 1; }; }
	# Where a link ends: shim folder/x reached through a link elsewhere is still a shim. When the
	# link cannot be resolved, the path as found is checked.
	real=$(readlink -f -- "$run" 2>/dev/null) && [[ -n $real ]] || real=$run
	if [[ -n $run && ${run%/*} -ef $dir ]]; then why="is in the shim folder"
	elif [[ -n $run && ${real%/*} -ef $dir ]]; then why="links into the shim folder"
	fi
	[[ -z $why ]] || { echo "shim: $run $why, so $name would run a shim, not a command" >&2; return 1; }
	rm -f -- "$dir/$name" "$dir/$name.log" 2>/dev/null # a link left there is replaced, not written through
	{
		echo '#!/bin/bash'
		echo "{ printf '%q ' \"\$@\"; echo; } >>$(printf %q "$dir/$name.log")"
		if [[ -n $run ]]; then echo "exec $(printf %q "$run") \"\$@\""; else echo 'exit 127'; fi
	} >"$dir/$name" && chmod +x "$dir/$name" && : >"$dir/$name.log" ||
		{ echo "shim: cannot install $dir/$name" >&2; return 1; }
	if [[ -n $run && $run -ef $dir/$name ]]; then
		rm -f -- "$dir/$name" "$dir/$name.log"
		echo "shim: $run is now the stand-in, so $name would run itself" >&2
		return 1
	fi
	hash -r
}

# never_ran NAME: NAME is a command name, its shim is installed (an executable file in
# SANDBOX_ROOT/shims) and its log is empty, so nothing called NAME through PATH. It is false when
# something did, and false when no shim went in, so a missing shim never passes for "never ran".
# It sees only calls that go through PATH: a call by absolute path (/usr/bin/ssh), under a PATH the
# program set without the shim folder, or to a builtin never reaches the shim, and passes unseen.
never_ran() {
	local f=${SANDBOX_ROOT:-}/shims/${1:-}
	[[ -n ${SANDBOX_ROOT:-} && ${1:-} =~ $_SANDBOX_NAME && -f $f && -x $f && -f $f.log && ! -s $f.log ]]
}
