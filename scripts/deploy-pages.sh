#!/usr/bin/env bash
# Publish the web app (app/ incl. freshly exported data/) to the gh-pages branch → GitHub Pages.
#   scripts/deploy-pages.sh [--no-export]
# Uses a git worktree in data/cache/gh-pages (gitignored); commits and pushes normally (never force).
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
WT="$ROOT/data/cache/gh-pages"

if [[ "${1:-}" != "--no-export" ]]; then
  npx tsx scripts/export-data.ts
fi

git fetch -q origin gh-pages 2>/dev/null || true
if [[ ! -d "$WT/.git" && ! -f "$WT/.git" ]]; then
  rm -rf "$WT"
  if git show-ref -q --verify refs/remotes/origin/gh-pages; then
    git worktree add -q -B gh-pages "$WT" origin/gh-pages
  else
    git worktree add -q --orphan -b gh-pages "$WT"
  fi
fi

rsync -a --delete --exclude '.git' --exclude 'README.md' "$ROOT/app/" "$WT/"
touch "$WT/.nojekyll"
SRC="$(git rev-parse --short HEAD)"
cd "$WT"
git add -A
if git diff --cached --quiet; then
  echo "gh-pages: no changes"
else
  git commit -q -m "Deploy web app from ${SRC}"
  git push -q -u origin gh-pages
  echo "gh-pages: pushed (source ${SRC})"
fi
