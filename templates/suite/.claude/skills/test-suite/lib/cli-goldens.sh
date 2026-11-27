# cli-goldens.sh: golden, the CLI golden check, beside goldens.sh. It runs a command, masks what it
# printed with mask, and compares its stdout, its stderr and its exit code with the three files
# stored for that check. Source it after sandbox.sh and goldens.sh, and call sandbox first:
#
#   . "$ROOT/.claude/skills/test-suite/lib/sandbox.sh"
#   . "$ROOT/.claude/skills/test-suite/lib/goldens.sh"
#   . "$ROOT/.claude/skills/test-suite/lib/cli-goldens.sh"
#   sandbox
#   golden help -- my-program --help
#   golden bad-flag -- my-program --no-such-flag
#   check_footer
#
# The goldens live in one folder, .claude/skills/test-suite/goldens at the project root (four
# folders up from this file, as goldens.sh finds e2e-suite.config.json), whichever copy of the lib
# a script sources: NAME.out and NAME.err hold the masked stdout and stderr, NAME.exit the exit code
# and a newline. Commit them with the suite.
#
# Goldens are written only on a human's request: GOLDENS_UPDATE=1 in the environment the script
# starts with, set by the person running it (GOLDENS_UPDATE=1 bash tests/cli.sh). The value is
# read once, when this file is sourced, and kept read-only, so nothing the script does after that
# (an argument to golden, GOLDENS_UPDATE=1 golden ..., an export) turns it on. Without it a golden
# that differs, or one that does not exist yet, is a FAIL and no file is written. With it, a golden
# that differs or is missing is written and the run says so; one that matches is left as it is.
# Two edits to a script defeat the gate, and each is reviewed as an edit to the script: R1, the
# script sets GOLDENS_UPDATE=1 itself before sourcing this file; R2, it declares
# readonly _CLI_GOLDENS_UPDATE=1 before sourcing it (this file then keeps that value, and sets
# no folder either, so the script sets _CLI_GOLDENS_DIR too, or golden fails with it unset).

_CLI_GOLDENS_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The gate and the folder, fixed when the file is first sourced. A second source keeps the first.
[[ $(declare -p _CLI_GOLDENS_UPDATE 2>/dev/null) == "declare -r"* ]] ||
	readonly _CLI_GOLDENS_UPDATE="${GOLDENS_UPDATE:-}" \
		_CLI_GOLDENS_DIR="$(cd "$_CLI_GOLDENS_LIB/../../../.." && pwd)/.claude/skills/test-suite/goldens"

# What golden takes as a NAME: no slash, and no leading . or -, so it names a file in the folder.
_CLI_GOLDENS_NAME='^[A-Za-z0-9_+][A-Za-z0-9._+-]*$'

# _golden_no NAME WHY: WHY on the line before a FAIL for golden NAME, so suite_audit puts it in
# that FAIL's dossier
_golden_no() {
	printf '      golden: %s\n' "$2"
	check "golden $1" false
}

# golden NAME -- COMMAND...: COMMAND run as it is given (no eval), in a subshell with stdin from
# /dev/null and GOLDENS_UPDATE unset, its stdout and stderr masked with mask and its exit code
# taken, and the three compared byte for byte with NAME.out, NAME.err and NAME.exit. A match is
# a pass. A difference prints the start of each diff before its FAIL line, so suite_audit
# puts them in that FAIL's dossier, and leaves the goldens as they were, unless GOLDENS_UPDATE=1
# was set when the run started (see the top of this file). A mask that fails is a FAIL, and
# nothing is compared or written: a capture is never stored unmasked.
golden() {
	local name=${1:-} d s src t same=1
	local -a tmp=()
	declare -F check mask >/dev/null || { echo "golden: source goldens.sh first" >&2; return 1; }
	[[ -n ${SANDBOX_ROOT:-} ]] || { _golden_no "$name" "call sandbox first"; return 1; }
	[[ $name =~ $_CLI_GOLDENS_NAME ]] || { _golden_no "$name" "not a golden name (letters, digits, . _ + -; no leading . or -)"; return 1; }
	[[ ${2:-} == -- && $# -ge 3 ]] || { _golden_no "$name" "usage: golden NAME -- COMMAND..."; return 1; }
	shift 2
	d=$(mktemp -d "$SANDBOX_ROOT/golden.XXXXXX") || { _golden_no "$name" "cannot make a capture folder"; return 1; }
	(
		unset GOLDENS_UPDATE
		"$@"
	) >"$d/raw.out" 2>"$d/raw.err" </dev/null
	echo "$?" >"$d/exit"
	mask <"$d/raw.out" >"$d/out" && mask <"$d/raw.err" >"$d/err" ||
		{ _golden_no "$name" "mask failed, so nothing was compared or written"; return 1; }
	for s in out err exit; do
		cmp -s -- "$_CLI_GOLDENS_DIR/$name.$s" "$d/$s" && continue
		same=0 src=$_CLI_GOLDENS_DIR/$name.$s
		[[ -f $src ]] || src=/dev/null
		# The first place they differ: its @@ line, then two lines of each side, each cut at 60
		# characters. suite_audit keeps only the last 1200 characters before a FAIL, and all
		# three diffs have to fit in that. With KEEP=1 the whole capture stays in SANDBOX_ROOT.
		printf '      golden %s.%s (- stored, + this run):\n' "$name" "$s"
		diff -U0 -- "$src" "$d/$s" | awk '/^@@/ { if (h++) exit; print; next }
			FNR > 2 && (/^-/ && m++ < 2 || /^\+/ && p++ < 2)' | cut -c1-60 | sed 's/^/      /'
	done
	if ((same)) || [[ $_CLI_GOLDENS_UPDATE != 1 ]]; then
		((same)) || printf '      golden: %s differs; a human rewrites it with GOLDENS_UPDATE=1\n' "$name"
		check "golden $name: stdout, stderr and exit code" '((same))'
		return
	fi
	# GOLDENS_UPDATE=1: all three written to temp files in the folder, then renamed over the old
	# ones. A golden that is a link or not a plain file is refused, so a write never goes through it.
	if [[ -L $_CLI_GOLDENS_DIR ]]; then _golden_no "$name" "$_CLI_GOLDENS_DIR is a link, so nothing was written"; return 1; fi
	mkdir -p -- "$_CLI_GOLDENS_DIR" || { _golden_no "$name" "cannot make $_CLI_GOLDENS_DIR"; return 1; }
	for s in out err exit; do
		src=$_CLI_GOLDENS_DIR/$name.$s
		if [[ -L $src || (-e $src && ! -f $src) ]]; then
			rm -f -- ${tmp[@]+"${tmp[@]}"}
			_golden_no "$name" "$src is not a plain file, so nothing was written"
			return 1
		fi
		t=$(mktemp "$_CLI_GOLDENS_DIR/.$name.$s.XXXXXX") && tmp+=("$t") && cp -- "$d/$s" "$t" && chmod 644 -- "$t" ||
			{ rm -f -- ${tmp[@]+"${tmp[@]}"}; _golden_no "$name" "cannot write $src"; return 1; }
	done
	mv -f -- "${tmp[0]}" "$_CLI_GOLDENS_DIR/$name.out" && mv -f -- "${tmp[1]}" "$_CLI_GOLDENS_DIR/$name.err" &&
		mv -f -- "${tmp[2]}" "$_CLI_GOLDENS_DIR/$name.exit" ||
		{ rm -f -- ${tmp[@]+"${tmp[@]}"}; _golden_no "$name" "cannot write the goldens for $name"; return 1; }
	printf '      golden: %s rewritten, as GOLDENS_UPDATE=1 asked\n' "$name"
	check "golden $name: rewritten (GOLDENS_UPDATE=1)" true
}
