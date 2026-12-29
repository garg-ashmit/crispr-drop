#!/usr/bin/env bash
# Replaces upstream/ by another release of PairDrop:   pairdrop/update.sh v1.12.0
# Then: look at "git diff", update NOTICE.txt, run the tests and scripts/browser-check.mjs before you commit.
set -euo pipefail
TAG="${1:?usage: update.sh <release tag, for example v1.12.0>}"
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "not a release tag: $TAG" >&2; exit 2; }
cd "$(dirname "$0")"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
git clone --quiet --depth 1 --branch "$TAG" https://github.com/schlagmichdoch/PairDrop.git "$tmp/src"
echo "commit: $(git -C "$tmp/src" rev-parse HEAD)   <- write it into NOTICE.txt"
mkdir "$tmp/new"
git -C "$tmp/src" archive --format=tar HEAD -- LICENSE README.md licenses package.json package-lock.json .npmrc server public \
  ':!public/images/pairdrop_screenshot*' ':!public/images/snapdrop-graphics.sketch' \
  ':!public/scripts/libs/heic2any.min.js' | tar -x -C "$tmp/new"
rm -rf upstream && mv "$tmp/new" upstream
node apply.mjs build
echo "our changes still fit"
