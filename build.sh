#!/bin/sh
# Package plugin/ as an installable .xpi
set -e
cd "$(dirname "$0")"
version=$(node -p "require('./plugin/manifest.json').version")
mkdir -p dist
out="$PWD/dist/gemini-notebook-sync-$version.xpi"
rm -f "$out"
(cd plugin && zip -qrX "$out" . -x '.*')
echo "$out"
