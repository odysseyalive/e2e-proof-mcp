#!/usr/bin/env bash
#
# install.sh — Linux/macOS installer for e2e-proof-mcp.
#
# Builds the server, downloads headless Chromium, registers the server at USER
# scope with Claude Code (so every project gets it), and with Codex, Crush and
# OpenCode when they are installed, routes Claude's page
# fetching and browser work to it, and puts a steering note in
# ~/.claude/CLAUDE.md. Idempotent + non-interactive: safe to re-run, never prompts.
#
# Every Claude Code account in your home is covered: ~/.claude and each
# ~/.claude-* directory with its own .claude.json (scripts/merge-claude.mjs). An
# account still set up for playwright-mcp, this server's old name, is moved over:
# its registrations, its mcp__playwright-mcp permission rules and hook matchers,
# and its steering block. Every file is backed up beside itself before it changes.
#
# The routing is two entries in ~/.claude/settings.json permissions.deny:
# WebFetch and mcp__claude-in-chrome. They take the built-in fetcher and the
# Chrome extension out of the way so Claude uses web_fetch and browser_*
# instead. They never block a e2e-proof-mcp tool, and native WebSearch stays.
#
# Two ways to run it, and the script tells them apart on its own:
#
#   From a clone:   ./install.sh
#     Builds and registers the checkout it sits in, in place. This is the
#     contributor path, and the one that registers a dev clone.
#
#   One line, no clone:
#     bash -c "$(curl -fsSL https://raw.githubusercontent.com/odysseyalive/e2e-proof-mcp/main/install.sh)"
#     Downloads the source from GitHub into a staging directory next to
#     ${E2E_PROOF_MCP_HOME:-${XDG_DATA_HOME:-~/.local/share}/e2e-proof-mcp},
#     builds and checks it there, and only then swaps it into place. A failure
#     before the swap leaves the existing install exactly as it was. The same
#     command updates; it refuses to replace a newer version with an older one
#     unless forced. What got installed is recorded in .install.json there.
#
# Flags:
#   --force      allow the one-line install to replace a newer version with an
#                older one (or set E2E_PROOF_MCP_FORCE=1, since the one-liner
#                cannot easily take flags)
#   --yes        accepted but no longer needed (back-compat no-op; nothing prompts)
#   --dry-run    print what would change in your Claude Code, Codex, Crush and
#                OpenCode config files, and write nothing: no build, no download, no
#                registration. Needs a clone and Node >=22.13 on PATH.
#   --allow-session-tools
#                also add mcp__e2e-proof-mcp__session_solve_challenge,
#                mcp__e2e-proof-mcp__session_login and
#                mcp__e2e-proof-mcp__session_attach to permissions.allow in
#                ~/.claude/settings.json, so Claude Code does not ask (or, in
#                auto mode, deny) before they run. Opt-in, never done without
#                it (or E2E_PROOF_MCP_ALLOW_SESSION_TOOLS=1 for the one-liner).
#                A rule already in deny or ask is left there and reported.
#                Without it the installer prints the three rules and where
#                they go. With --dry-run it previews the change.
#
# No flag switches off any part of the install; the routing and the steering
# directive are always applied. Anything else on the line — including the retired --no-deny and
# --no-steer — is warned about on stderr and ignored rather than rejected, so an
# old script that still passes one keeps working.
#
set -euo pipefail

REPO_SLUG=odysseyalive/e2e-proof-mcp
FORCE=no
DRY_RUN=no
ALLOW_SESSION_TOOLS=
# On only for 1, yes or true (any case): an allow rule is never added on a value
# that merely is not "no".
case "$(printf '%s' "${E2E_PROOF_MCP_ALLOW_SESSION_TOOLS:-}" | tr '[:upper:]' '[:lower:]')" in
  1|yes|true) ALLOW_SESSION_TOOLS=--allow-session-tools ;;
esac
# E2E_PROOF_MCP_FORCE wins when set; playwright-mcp's PLAYWRIGHT_MCP_FORCE is still honoured.
case "${E2E_PROOF_MCP_FORCE-${PLAYWRIGHT_MCP_FORCE:-}}" in ''|0|no|false) ;; *) FORCE=yes ;; esac
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=yes ;;
    --yes) ;;  # back-compat no-op: the installer no longer prompts
    --dry-run) DRY_RUN=yes ;;
    --allow-session-tools) ALLOW_SESSION_TOOLS=--allow-session-tools ;;
    *) echo "ignoring unknown flag: $arg" >&2 ;;
  esac
done

# Colour only on a terminal, and never when NO_COLOR is set (no-color.org): a
# piped or captured log (Claude Code's `!` runner, `| tee`) otherwise shows the
# raw escapes as literal "[1;36m==>[0m". stdout and stderr are checked apart,
# since die writes to stderr and either one can be redirected alone.
SAY_C=; WARN_C=; OUT_R=; ERR_C=; ERR_R=
if [ -z "${NO_COLOR:-}" ] && [ -t 1 ]; then SAY_C='\033[1;36m'; WARN_C='\033[1;33m'; OUT_R='\033[0m'; fi
if [ -z "${NO_COLOR:-}" ] && [ -t 2 ]; then ERR_C='\033[1;31m'; ERR_R='\033[0m'; fi
say()  { printf "${SAY_C}==>${OUT_R} %s\n" "$*"; }
warn() { printf "${WARN_C}!  ${OUT_R} %s\n" "$*"; }
die()  { printf "${ERR_C}ERR${ERR_R} %s\n" "$*" >&2; exit 1; }

# ── 0. Clone or one-line install ──────────────────────────────────────────────
# A checkout of this project, and not an install this script made (those carry
# .install.json and are updated by download, not rebuilt in place). The package
# name is part of the test on purpose: the one-liner run from the root of some
# other Node project must never npm-install into that project.
is_own_checkout() {
  [ -f "$1/package.json" ] && [ -d "$1/src" ] && [ ! -f "$1/.install.json" ] &&
    grep -q '"name": *"@francis/e2e-proof-mcp"' "$1/package.json"
}

# Is dotted version $1 strictly OLDER than $2? X.Y.Z field by field in base 10
# (so 0.10.0 is newer than 0.9.0). A missing or non-numeric field counts as 0,
# and equal versions are not older. Same rule as claude-workforce's installer.
version_is_older() {
  local a b x y i
  a="$1"; b="$2"
  for i in 1 2 3; do
    x="${a%%.*}"; y="${b%%.*}"
    x="$(printf '%s' "$x" | tr -cd '0-9')"; y="$(printf '%s' "$y" | tr -cd '0-9')"
    x=$((10#0$x)); y=$((10#0$y))
    if [ "$x" -lt "$y" ]; then return 0; fi
    if [ "$x" -gt "$y" ]; then return 1; fi
    case "$a" in *.*) a="${a#*.}" ;; *) a=0 ;; esac
    case "$b" in *.*) b="${b#*.}" ;; *) b=0 ;; esac
  done
  return 1
}

# Empty under `bash -c "$(curl …)"` and `curl … | bash`: there is no script file,
# and dirname of nothing is the caller's cwd, which is exactly where this must
# NOT build. So the clone test needs a real file AND a checkout around it.
SELF="${BASH_SOURCE[0]:-}"
SELF_DIR=
if [ -n "$SELF" ] && [ -f "$SELF" ]; then SELF_DIR="$(cd "$(dirname "$SELF")" && pwd)"; fi
if [ -n "$SELF_DIR" ] && is_own_checkout "$SELF_DIR"; then
  MODE=clone
  HERE="$SELF_DIR"
else
  MODE=bootstrap
  HERE=
  # An install this script made, re-run from inside itself, updates itself.
  if [ -n "$SELF_DIR" ] && [ -f "$SELF_DIR/.install.json" ]; then DEFAULT_DIR="$SELF_DIR"
  else DEFAULT_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/e2e-proof-mcp"; fi
  INSTALL_DIR="${E2E_PROOF_MCP_HOME:-$DEFAULT_DIR}"
  case "$INSTALL_DIR" in /*) ;; *) die "E2E_PROOF_MCP_HOME must be an absolute path; got $INSTALL_DIR" ;; esac
  INSTALL_DIR="${INSTALL_DIR%/}"
  STAGE="$INSTALL_DIR.new"
  OLD="$INSTALL_DIR.old"
fi
if [ "$DRY_RUN" = yes ] && [ "$MODE" != clone ]; then
  die "--dry-run needs a clone: run ./install.sh --dry-run inside a checkout of $REPO_SLUG. Nothing was changed."
fi

# ── 1. Node ≥ 22.13 ───────────────────────────────────────────────────────────
# jsdom 29 (^20.19.0 || ^22.13.0 || >=24.0.0) and pdfjs-dist 6 (>=22.13.0 || >=24)
# intersect at 22.13.0, and npm only WARNS on an engines mismatch — so this guard
# is what turns a confusing runtime failure inside a PDF or DOM parse into a clear
# install-time one. MAJOR.MINOR compare: 22.12 is rejected, 22.13 and later pass.
# Pure function of a version string — it never reads process.versions itself.
node_ok() {
  local rest major minor
  major="${1%%.*}"
  rest="${1#*.}"
  minor="${rest%%.*}"
  [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 13 ]; }
}

# Too old or missing: fetch the current LTS from nodejs.org into the user's cache,
# checksum-verified, and use it for everything below. No root, no version manager,
# and the system Node is left alone. The server is then registered with this
# Node's absolute path, so Claude Code never starts it on the system's old one.
# Measured 2026-09-26: a host with Node 18.17.1 stopped here with only a pointer
# to the README; this fetch is what that README section told a person to do.
PRIVATE_NODE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/e2e-proof-mcp/node"
NODE_CMD=node

fetch() { # url -> stdout
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1"
  elif command -v wget >/dev/null 2>&1; then wget -qO- "$1"
  elif command -v node >/dev/null 2>&1; then # an old Node (18+) still has fetch()
    node -e 'fetch(process.argv[1]).then(async (r) => { if (!r.ok) process.exit(1); process.stdout.write(Buffer.from(await r.arrayBuffer())); }, () => process.exit(1))' "$1"
  else die "Need curl, wget, or any Node.js 18+ to download Node.js."; fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# ── 1a. Hosts whose C library is older than Node's own builds need ─────────────
# Every official Node.js build from 22 onwards is linked against glibc 2.28, so on
# CentOS 7 (glibc 2.17) the download above unpacked fine and then would not run at
# all. nodejs.org has no build for such a host; unofficial-builds.nodejs.org does —
# `linux-x64-glibc-217`, x86_64 only, with libstdc++ linked in statically, so its
# only needs are libc/libm/libdl/libpthread and the loader.
#
# This host's glibc as MAJOR.MINOR, or nothing when it cannot be read — musl, or
# any getconf/ldd that answers something else. NOTHING MEANS HEALTHY: guessing
# "too old" would swap a perfectly good Node for an unofficial build, so every
# comparison below treats an unreadable version as new enough.
UNOFFICIAL_NODE_BASE=https://unofficial-builds.nodejs.org/download/release
host_glibc() {
  # `|| v=` on both: a getconf that does not know the variable exits nonzero, and
  # under `set -o pipefail` that failure would take the whole installer down with
  # `set -e` rather than falling through to the ldd reading — or to neither.
  local v=
  if command -v getconf >/dev/null 2>&1; then v="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '$1 == "glibc" { print $2 }')" || v=; fi
  if [ -z "$v" ] && command -v ldd >/dev/null 2>&1; then v="$(ldd --version 2>&1 | awk 'NR == 1 && /GNU libc|GLIBC/ { print $NF }')" || v=; fi
  case "$v" in [0-9]*.[0-9]*) printf '%s' "$v" ;; *) ;; esac
}

# Is this host's glibc older than $1.$2? Unreadable → no (see host_glibc).
glibc_older_than() {
  local v major minor
  v="$(host_glibc)"; [ -n "$v" ] || return 1
  major="${v%%.*}"; minor="${v#*.}"; minor="${minor%%.*}"
  [ "$major" -lt "$1" ] || { [ "$major" -eq "$1" ] && [ "$minor" -lt "$2" ]; }
}

# The newest Node LTS that a given build variant actually ships.
# nodejs.org's index.tab is the only one that MARKS LTS — column 10 is the LTS
# codename, "-" when not LTS, and on unofficial-builds' copy it is "-" on every
# row — so the candidate list always comes from nodejs.org, newest first. For an
# unofficial variant, that index's own `files` column (3) is what says which of
# those versions has the build. Both awks read to the end: closing the pipe early
# breaks the download with SIGPIPE, which pipefail turns into a failed install.
node_lts_version() { # variant, e.g. linux-x64 or linux-x64-glibc-217
  local lts
  lts="$(fetch https://nodejs.org/dist/index.tab | awk -F'\t' 'NR > 1 && $10 != "-" { print $1 }')"
  [ -n "$lts" ] || die "Could not read the current Node.js LTS version from nodejs.org."
  case "$1" in
    *-glibc-217)
      fetch "$UNOFFICIAL_NODE_BASE/index.tab" | awk -F'\t' -v variant="$1" -v lts="$lts" '
        NR > 1 && index($3, variant) { have[$1] = 1 }
        END { n = split(lts, newest_first, "\n"); for (i = 1; i <= n; i++) if (newest_first[i] in have) { print newest_first[i]; exit } }'
      ;;
    *) printf '%s\n' "$lts" | awk 'NR == 1 { print }' ;;
  esac
}

fetch_node() {
  local os arch ver name tmp want got base variant
  case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) die "No automatic Node.js download for $(uname -s). Install Node >=22.13.0 and re-run." ;; esac
  case "$(uname -m)" in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) die "No automatic Node.js download for $(uname -m). Install Node >=22.13.0 and re-run." ;; esac
  base="https://nodejs.org/dist"
  variant="$os-$arch"
  if [ "$os" = linux ] && glibc_older_than 2 28; then
    # arm64 has no glibc-217 build at all, so this is where such a host stops —
    # with the real cause and the real remedy, not "its C library may be too old".
    [ "$arch" = x64 ] || die "This host's glibc is $(host_glibc) and every official Node.js build needs 2.28 or newer. unofficial-builds.nodejs.org has a glibc-2.17 build for x86_64 only, not for $(uname -m), so there is nothing to download here. Install Node >=22.13.0 another way (a distro backport, a source build) and re-run."
    base="$UNOFFICIAL_NODE_BASE"
    variant="linux-x64-glibc-217"
    warn "This host's glibc is $(host_glibc); official Node.js builds need 2.28. Using the $variant build from unofficial-builds.nodejs.org instead."
  fi
  ver="$(node_lts_version "$variant")"
  [ -n "$ver" ] || die "No Node.js LTS release has a $variant build. Install Node >=22.13.0 and re-run."
  name="node-$ver-$variant"
  say "Downloading Node.js $ver (LTS, $variant) into $PRIVATE_NODE_DIR (no root needed)…"
  tmp="$(mktemp -d)"
  fetch "$base/$ver/$name.tar.gz" > "$tmp/$name.tar.gz" || { rm -rf "$tmp"; die "Node.js download failed."; }
  want="$(fetch "$base/$ver/SHASUMS256.txt" | awk -v f="$name.tar.gz" '$2 == f { print $1 }')"
  got="$(sha256_of "$tmp/$name.tar.gz")"
  if [ -z "$want" ] || [ "$want" != "$got" ]; then rm -rf "$tmp"; die "Node.js download failed its checksum; nothing was installed."; fi
  say "Checksum verified: $name.tar.gz sha256 $got"
  tar -xzf "$tmp/$name.tar.gz" -C "$tmp"
  rm -rf "$PRIVATE_NODE_DIR"
  mkdir -p "$(dirname "$PRIVATE_NODE_DIR")"
  mv "$tmp/$name" "$PRIVATE_NODE_DIR"
  rm -rf "$tmp"
}

system_node_ok() { command -v node >/dev/null 2>&1 && node_ok "$(node -p 'process.versions.node' 2>/dev/null)"; }

if ! system_node_ok; then
  if command -v node >/dev/null 2>&1; then warn "System Node $(node -v) is older than 22.13.0; using a private one instead."
  else warn "No Node.js on PATH; using a private one."; fi
  if ! { [ -x "$PRIVATE_NODE_DIR/bin/node" ] && node_ok "$("$PRIVATE_NODE_DIR/bin/node" -p 'process.versions.node' 2>/dev/null)"; }; then
    [ "$DRY_RUN" = no ] || die "--dry-run downloads nothing: put Node >=22.13.0 on PATH and re-run. Nothing was changed."
    fetch_node
  fi
  # A host below the 2.28 line got the glibc-217 build above, so reaching this is
  # something else again — name what was measured so the report is useful.
  if ! "$PRIVATE_NODE_DIR/bin/node" -v >/dev/null 2>&1; then
    HOST_GLIBC="$(host_glibc)"
    die "The downloaded Node.js does not run on this host (glibc ${HOST_GLIBC:-unreadable}, $(uname -m)). Install Node >=22.13.0 and re-run."
  fi
  export PATH="$PRIVATE_NODE_DIR/bin:$PATH"
  NODE_CMD="$PRIVATE_NODE_DIR/bin/node"
fi
NODE_VER="$(node -p 'process.versions.node')"
node_ok "$NODE_VER" || die "Node >=22.13.0 required; found $(node -v)."
say "Node $(node -v) OK"

# ── 1c. Dry run: show every config change, write nothing ──────────────────────
# Each merge script's --print is the change it would make (empty = none). Nothing
# below this block runs: no npm, no browser download, no registration.
dry_preview() { # what, script, args… (the script gets --print appended)
  local what="$1" script="$2" out rc=0
  shift 2
  out="$("$NODE_CMD" "$HERE/scripts/$script" "$@" --print)" || rc=$?
  if [ "$rc" -ne 0 ]; then warn "$what: would be left unchanged (see the message above)."
  elif [ -z "$out" ]; then say "$what: no change."
  else say "$what: would change:"; printf '%s\n' "$out"; fi
}
if [ "$DRY_RUN" = yes ]; then
  say "Dry run: nothing is built, downloaded or written. The install would register $HERE/dist/index.js."
  dry_preview "Claude Code accounts" merge-claude.mjs "$NODE_CMD" "$HERE/dist/index.js"
  dry_preview "Skills (Claude Code accounts, ~/.agents/skills and OpenCode)" install-skills.mjs "$HERE/skills"
  if command -v codex >/dev/null 2>&1; then dry_preview "Codex" merge-codex.mjs "$NODE_CMD" "$HERE/dist/index.js"
  else say "Codex: 'codex' is not on PATH, so the install would not touch its config."; fi
  if command -v crush >/dev/null 2>&1; then dry_preview "Crush" merge-crush.mjs "$NODE_CMD" "$HERE/dist/index.js"
  else say "Crush: 'crush' is not on PATH, so the install would not touch its config."; fi
  if command -v opencode >/dev/null 2>&1; then dry_preview "OpenCode" merge-opencode.mjs "$NODE_CMD" "$HERE/dist/index.js"
  else say "OpenCode: 'opencode' is not on PATH, so the install would not touch its config."; fi
  dry_preview "Routing in $HOME/.claude/settings.json" merge-deny.mjs "$HOME/.claude/settings.json" $ALLOW_SESSION_TOOLS
  [ -n "$ALLOW_SESSION_TOOLS" ] || "$NODE_CMD" "$HERE/scripts/merge-deny.mjs" "$HOME/.claude/settings.json" --allow-hint || true
  say "Dry run done. Run ./install.sh without --dry-run to apply."
  exit 0
fi

# ── 1b. One-line install: fetch the source into a staging directory ───────────
# Everything from here to the swap in step 3b happens in $STAGE. The live install
# is not touched until the new one has built and its browser has launched.
# Runtime state (sessions, browser profile, caches, the private Node) lives under
# ~/.config/e2e-proof-mcp and ~/.cache/e2e-proof-mcp, never in the install
# directory, so replacing the directory loses nothing.

# The commit main points at right now, so .install.json can say exactly what was
# installed. Optional: when GitHub's API says no (rate limit, firewall), the
# branch tarball is fetched instead and the commit is recorded as unknown.
resolve_commit() {
  local api sha=
  api="https://api.github.com/repos/$REPO_SLUG/commits/main"
  if command -v curl >/dev/null 2>&1; then
    sha="$(curl -fsSL -H 'Accept: application/vnd.github.sha' "$api" 2>/dev/null)" || sha=
  elif command -v wget >/dev/null 2>&1; then
    sha="$(wget -qO- --header='Accept: application/vnd.github.sha' "$api" 2>/dev/null)" || sha=
  fi
  case "$sha" in *[!0-9a-f]*|'') ;; *) if [ "${#sha}" -eq 40 ]; then printf '%s' "$sha"; fi ;; esac
}

# The install directory is replaced wholesale, so it has to be one this script
# owns: absent, empty, or carrying .install.json. Anything else (a clone, a
# typo'd E2E_PROOF_MCP_HOME pointing at $HOME) is refused, never moved aside.
install_dir_is_ours() {
  [ ! -e "$1" ] || [ -f "$1/.install.json" ] ||
    { [ -d "$1" ] && [ -z "$(find "$1" -mindepth 1 -maxdepth 1 -print 2>/dev/null | head -n1)" ]; }
}

read_version() { node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version || ""' "$1" 2>/dev/null || true; }

# Put the previous install back if the run dies between the two renames, and
# never leave a half-built staging directory behind.
cleanup_stage() {
  if [ -n "${OLD:-}" ] && [ -e "$OLD" ] && [ ! -e "$INSTALL_DIR" ]; then mv "$OLD" "$INSTALL_DIR" || true; fi
  if [ -n "${STAGE:-}" ]; then rm -rf "$STAGE" "$STAGE.tar.gz"; fi
}

if [ "$MODE" = bootstrap ]; then
  command -v tar >/dev/null 2>&1 || die "Need tar to unpack the e2e-proof-mcp source."
  install_dir_is_ours "$INSTALL_DIR" ||
    die "$INSTALL_DIR exists and was not made by this installer (no .install.json). Move it, or set E2E_PROOF_MCP_HOME to another directory, and re-run. To build a clone in place, run ./install.sh inside it."
  mkdir -p "$(dirname "$INSTALL_DIR")"
  rm -rf "$STAGE" "$STAGE.tar.gz" "$OLD"
  trap cleanup_stage EXIT
  trap 'exit 130' INT TERM

  COMMIT="$(resolve_commit)"
  if [ -n "$COMMIT" ]; then SOURCE_URL="https://codeload.github.com/$REPO_SLUG/tar.gz/$COMMIT"
  else SOURCE_URL="https://codeload.github.com/$REPO_SLUG/tar.gz/refs/heads/main"; fi
  say "Downloading e2e-proof-mcp (main${COMMIT:+ at ${COMMIT:0:12}}) into $STAGE…"
  fetch "$SOURCE_URL" > "$STAGE.tar.gz" || die "Download failed: $SOURCE_URL. Nothing was changed."
  mkdir -p "$STAGE"
  tar -xzf "$STAGE.tar.gz" -C "$STAGE" --strip-components=1 || die "Could not unpack the download. Nothing was changed."
  rm -f "$STAGE.tar.gz"
  is_own_checkout "$STAGE" || die "The download does not look like e2e-proof-mcp. Nothing was changed."

  INCOMING_VERSION="$(read_version "$STAGE/package.json")"
  INSTALLED_VERSION=
  if [ -f "$INSTALL_DIR/package.json" ]; then INSTALLED_VERSION="$(read_version "$INSTALL_DIR/package.json")"; fi
  if [ -z "$INSTALLED_VERSION" ]; then
    say "fresh install: ${INCOMING_VERSION:-unknown}"
  elif [ -n "$INCOMING_VERSION" ] && version_is_older "$INCOMING_VERSION" "$INSTALLED_VERSION"; then
    if [ "$FORCE" != yes ]; then
      die "Refusing to downgrade: $INSTALL_DIR has $INSTALLED_VERSION and the download is $INCOMING_VERSION. Nothing was changed. Re-run with --force (or E2E_PROOF_MCP_FORCE=1) to install the older one anyway."
    fi
    warn "installed: $INSTALLED_VERSION -> $INCOMING_VERSION (downgrade, forced)"
  elif [ "$INCOMING_VERSION" = "$INSTALLED_VERSION" ]; then
    say "installed: $INSTALLED_VERSION -> $INCOMING_VERSION (already at this version; rebuilding it)"
  else
    say "installed: $INSTALLED_VERSION -> $INCOMING_VERSION"
  fi
  HERE="$STAGE"
fi

# ── 2. Install deps + build ───────────────────────────────────────────────────
say "Installing dependencies…"
( cd "$HERE" && { npm ci 2>/dev/null || npm install; } )
say "Building (tsc → dist/)…"
( cd "$HERE" && npm run build )

# ── 3. Download Chromium ──────────────────────────────────────────────────────
# Just the browser binary — Playwright fetches it from Microsoft's CDN into the
# per-OS cache (~/.cache/ms-playwright on Linux, ~/Library/Caches/ms-playwright on
# macOS, %LOCALAPPDATA%\ms-playwright on Windows). No OS package manager, no sudo,
# the same one command on macOS / Linux / Windows alike.
#
# We deliberately do NOT pass --with-deps. That flag only auto-installs Chromium's
# native system libraries (libnss3, libgbm1, …) via apt — Debian/Ubuntu only — so
# it breaks on apt-less distros (Arch, Fedora) and is unnecessary on a desktop,
# where those libs already exist from the graphics stack. Those libraries are a
# runtime requirement of the Chromium BINARY regardless of headless vs headed, so
# dropping --with-deps does not affect headless operation: headless still works
# wherever the libs are present (every desktop, macOS, Windows). A bare Linux box
# (minimal container, server, WSL) with no desktop libs is handled next, without
# root: the step after the download fetches the missing packages into the user's
# cache. The installer never installs anything system-wide.
#
# pw_install filters Playwright's "BEWARE: your OS is not officially supported…"
# lines (printed on distros it has no native build for, e.g. Arch — the Ubuntu
# fallback build it downloads runs fine). Real exit status comes from PIPESTATUS.
pw_install() {
  set +e
  ( cd "$HERE" && "$@" ) 2>&1 | grep -vE '^BEWARE: your OS is not officially supported'
  local rc=${PIPESTATUS[0]}
  set -e
  return "$rc"
}

say "Downloading Chromium…"
pw_install npx playwright install chromium

# Linux: if Chromium's system libraries are missing (a bare server), fetch the
# distro's own packages and unpack them into ~/.cache/e2e-proof-mcp/sysroot as
# the user. No root. A host where that is impossible fails here, naming the libs.
say "Checking Chromium's system libraries…"
( cd "$HERE" && node scripts/provision-libs.mjs ) || die "Chromium's system libraries could not be provided. See the error above."

# Prove it launches. The server starts the real Google Chrome when the host has
# one, else this bundled Chromium; check-browser.mjs launches exactly that, so a
# host where no browser can start fails HERE instead of printing "Done" and
# leaving every browser tool dead (measured 2026-09-26 on no-sudo hosting).
say "Checking that the browser launches…"
( cd "$HERE" && node scripts/check-browser.mjs ) || die "No working browser. See the error above, fix it, and re-run this installer."

# ── 3b. One-line install: record it, then swap it into place ──────────────────
# Two renames: the old install steps aside, the new one takes its name, and only
# then is the old one deleted. If the second rename fails the first is undone.
if [ "$MODE" = bootstrap ]; then
  node -e '
    const [file, version, commit, source] = process.argv.slice(1);
    const record = { version, commit: commit || null, source, installedAt: new Date().toISOString() };
    require("fs").writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
  ' "$STAGE/.install.json" "${INCOMING_VERSION:-unknown}" "${COMMIT:-}" "$SOURCE_URL"
  if [ -e "$INSTALL_DIR" ]; then mv "$INSTALL_DIR" "$OLD" || die "Could not move the previous install aside. Nothing was changed."; fi
  if ! mv "$STAGE" "$INSTALL_DIR"; then
    if [ -e "$OLD" ]; then mv "$OLD" "$INSTALL_DIR" || true; fi
    die "Could not move the new build into $INSTALL_DIR. The previous install was put back."
  fi
  rm -rf "$OLD"
  trap - EXIT INT TERM
  HERE="$INSTALL_DIR"
  say "Installed e2e-proof-mcp ${INCOMING_VERSION:-unknown} at $HERE (recorded in $HERE/.install.json)"
fi

# ── 4. Register at user scope (idempotent) ────────────────────────────────────
# merge-claude.mjs edits each account's files directly: `claude mcp add` reaches
# one account and no per-project entry. It also mirrors permission rules and
# hook matchers and places the steering note (see its header). It prints each
# file it changed with its backup, and checks no playwright-mcp entry remains.
say "Registering e2e-proof-mcp with every Claude Code account in $HOME…"
if "$NODE_CMD" "$HERE/scripts/merge-claude.mjs" "$NODE_CMD" "$HERE/dist/index.js" --write; then
  say "Claude Code accounts done. Check with: claude mcp list"
else
  warn "Some Claude Code account was left unchanged (see the message above); the rest were done."
fi
# The skills this package ships (skills/, e.g. playwright-mcp-migrate) go to every
# account's skills folder, to ~/.agents/skills for Codex, and to OpenCode's global
# skills folder.
say "Installing the packaged skills for Claude Code, Codex and OpenCode…"
"$NODE_CMD" "$HERE/scripts/install-skills.mjs" "$HERE/skills" --write ||
  warn "Some skill files were left unchanged (see the message above)."

if command -v codex >/dev/null 2>&1; then
  say "Registering e2e-proof-mcp with Codex…"
  if CODEX_PREVIEW="$("$NODE_CMD" "$HERE/scripts/merge-codex.mjs" "$NODE_CMD" "$HERE/dist/index.js" --print)"; then
    if [ -z "$CODEX_PREVIEW" ]; then
      say "Already registered with Codex — nothing to change."
    else
      echo "$CODEX_PREVIEW"
      if "$NODE_CMD" "$HERE/scripts/merge-codex.mjs" "$NODE_CMD" "$HERE/dist/index.js" --write; then
        say "Registered with Codex (existing options retained). Check with: codex mcp list"
      else
        warn "Could not write the Codex config; Codex registration skipped."
      fi
    fi
  else
    warn "Skipped Codex registration (see the message above)."
  fi
else
  warn "Skipped Codex registration. Run manually once 'codex' is installed:"
  echo "    codex mcp add e2e-proof-mcp -- \"$NODE_CMD\" \"$HERE/dist/index.js\""
fi

# Crush has no `mcp add` subcommand, so merge-crush.mjs edits its global config:
# an existing crush.json entry is updated in place, otherwise a marked block is
# written to crushrc. A re-run changes nothing unless the install path moved.
if command -v crush >/dev/null 2>&1; then
  say "Registering e2e-proof-mcp with Crush…"
  if CRUSH_PREVIEW="$("$NODE_CMD" "$HERE/scripts/merge-crush.mjs" "$NODE_CMD" "$HERE/dist/index.js" --print)"; then
    if [ -z "$CRUSH_PREVIEW" ]; then
      say "Already registered with Crush — nothing to change."
    else
      echo "$CRUSH_PREVIEW"
      if "$NODE_CMD" "$HERE/scripts/merge-crush.mjs" "$NODE_CMD" "$HERE/dist/index.js" --write; then
        say "Registered with Crush. Restart Crush to load it."
      else
        warn "Could not write the Crush config shown above; Crush registration skipped."
      fi
    fi
  else
    warn "Skipped Crush registration (see the message above)."
  fi
else
  warn "Skipped Crush registration. Once 'crush' is installed, add this line to ~/.config/crush/crushrc:"
  echo "    mcp add e2e-proof-mcp --type stdio --command '$NODE_CMD' --args '$HERE/dist/index.js' --timeout 300"
fi

# OpenCode reads its global config from $XDG_CONFIG_HOME/opencode (default
# ~/.config/opencode). merge-opencode.mjs updates mcp.servers in place, renames a
# legacy playwright-mcp entry, and adds the steering note to `instructions`.
# A configured server is reloaded live; no restart is needed.
if command -v opencode >/dev/null 2>&1; then
  say "Registering e2e-proof-mcp with OpenCode…"
  if OPENCODE_PREVIEW="$("$NODE_CMD" "$HERE/scripts/merge-opencode.mjs" "$NODE_CMD" "$HERE/dist/index.js" --print)"; then
    if [ -z "$OPENCODE_PREVIEW" ]; then
      say "Already registered with OpenCode — nothing to change."
    else
      echo "$OPENCODE_PREVIEW"
      if "$NODE_CMD" "$HERE/scripts/merge-opencode.mjs" "$NODE_CMD" "$HERE/dist/index.js" --write; then
        say "Registered with OpenCode. Check with: opencode mcp list (or /mcps)"
      else
        warn "Could not write the OpenCode config shown above; OpenCode registration skipped."
      fi
    fi
  else
    warn "Skipped OpenCode registration (see the message above)."
  fi
else
  warn "Skipped OpenCode registration. Once 'opencode' is installed:"
  echo "    opencode mcp add e2e-proof-mcp --global -- \"$NODE_CMD\" \"$HERE/dist/index.js\""
fi

# ── 5. Route fetching + browser work to e2e-proof-mcp ────────────────────────
# Always applied. Adds only WebFetch and mcp__claude-in-chrome to
# permissions.deny (and drops a stale WebSearch deny from older installs);
# every other setting is left as it is. A re-run finds both and changes nothing.
SETTINGS="$HOME/.claude/settings.json"
say "Routing page fetches and browser work to e2e-proof-mcp in $SETTINGS"
PREVIEW="$(node "$HERE/scripts/merge-deny.mjs" "$SETTINGS" --print $ALLOW_SESSION_TOOLS)" || die "could not read $SETTINGS"
if [ -z "$PREVIEW" ]; then
  say "Routing already in place — nothing to change."
else
  echo "----- change to settings.json (your other settings untouched) -----"
  echo "$PREVIEW"
  echo "-------------------------------------------------------------------"
  node "$HERE/scripts/merge-deny.mjs" "$SETTINGS" --write $ALLOW_SESSION_TOOLS
  say "Done. Claude now fetches pages with web_fetch and drives browsers with"
  say "e2e-proof-mcp's browser_* tools instead of built-in WebFetch and the"
  say "Chrome extension. No e2e-proof-mcp tool is blocked; WebSearch stays on."
fi
# Without --allow-session-tools: say which allow rules let the session tools run
# without a prompt, and where they go (empty once all three are allowed).
if [ -z "$ALLOW_SESSION_TOOLS" ]; then
  node "$HERE/scripts/merge-deny.mjs" "$SETTINGS" --allow-hint || true
fi

say "Done. e2e-proof-mcp $(read_version "$HERE/package.json") is installed at $HERE."
say "Restart Claude Code, then run /mcp in any project to see mcp__e2e-proof-mcp__* tools."
say "Restart Codex to load the same tools; /mcp shows the connection."
say "OpenCode loads the change live; run /mcps to see e2e-proof-mcp connected."
say "Quit every Claude Code session before running this: a running session rewrites"
say ".claude.json and can undo the change. Re-run to verify: a clean re-run changes nothing."
