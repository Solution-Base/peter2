#!/bin/bash
# Sets up GStack in cloud sessions. The GStack skills in .claude/skills run
# helper tools from ~/.claude/skills/gstack, so this links that path to the
# copy committed in .claude/skills/gstack and builds the tools there. The build
# output is ignored by git, so the working tree stays clean.
[ "$CLAUDE_CODE_REMOTE" = "true" ] || exit 0
SRC="$(cd "$(dirname "$0")/../skills/gstack" 2>/dev/null && pwd -P)"
G="$HOME/.claude/skills/gstack"
fail() {
  echo "GStack setup failed: $1. GStack skills won't load until bash \"$0\" succeeds."
  exit 0
}
[ -n "$SRC" ] && [ -f "$SRC/VERSION" ] || fail "the GStack copy in .claude/skills/gstack is missing"
STAMP="$SRC/browse/dist/.setup-version"
if [ -L "$G" ] && [ "$(readlink "$G")" = "$SRC" ] && [ -f "$SRC/browse/dist/.build-complete" ] &&
  [ "$(cat "$STAMP" 2>/dev/null)" = "$(cat "$SRC/VERSION")" ]; then
  exit 0
fi
if [ -e "$G" ] || [ -L "$G" ]; then
  [ -L "$G" ] && [ "$(readlink "$G")" = "$SRC" ] ||
    fail "$G already exists and is not a link to this repository, so it was left alone"
fi
command -v bun >/dev/null || fail "Bun is not installed"
# Older Bun lets the built tools read a project's .env file.
bun_version="$(bun --version)"
[ "$(printf '%s\n' 1.3.3 "$bun_version" | sort -V | head -1)" = 1.3.3 ] || fail "Bun $bun_version is older than 1.3.3"
mkdir -p "$HOME/.claude/skills" "$HOME/.gstack/projects" || fail "could not create folders in $HOME"
[ -L "$G" ] || ln -s "$SRC" "$G" || fail "could not link $G"
cd "$SRC" || fail "could not open $SRC"
# Render skills for Claude only. This file is ignored by git.
printf 'claude\n' > .gstack-installed-hosts || fail "could not write .gstack-installed-hosts"
bun install --frozen-lockfile >/dev/null 2>&1 || fail "bun install failed"
bun run build >/dev/null 2>&1 || fail "the build failed"
cp VERSION "$STAMP" || fail "could not record the build"
# The browser is only for browser checks like /qa, so a failed download doesn't fail setup.
case "$PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD" in
  1|true) echo "GStack is ready, but this environment blocks browser downloads, so browser checks like /qa can't open pages." ;;
  *) timeout 300 bun x playwright install chromium >/dev/null 2>&1 ||
       echo "GStack is ready, but its browser didn't download, so browser checks like /qa can't open pages." ;;
esac
exit 0
