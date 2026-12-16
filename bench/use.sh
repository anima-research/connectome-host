#!/usr/bin/env bash
# Builds another commit of a Connectome package and puts it in node_modules, for bench/resident.mjs to measure.
#   bench/use.sh chronicle@main context-manager@pr/524 agent-framework@some-branch membrane@<full sha> owner/chronicle@branch
set -euo pipefail
cd "$(dirname "$0")/.."
for spec in "$@"; do
  name=${spec%%@*} ref=${spec#*@}
  case $name in */*) owner=${name%%/*} name=${name#*/} ;; membrane) owner=antra-tess ;; *) owner=anima-research ;; esac
  case $ref in pr/*) ref=refs/pull/${ref#pr/}/head ;; esac
  dest=$PWD/node_modules/@animalabs/$name src=$(mktemp -d)
  [ -d "$dest" ] || { echo "$dest isn't there: install the host's dependencies first" >&2; exit 1; }
  git init -q "$src"
  git -C "$src" fetch -q --depth 1 "https://github.com/$owner/$name.git" "$ref"
  git -C "$src" checkout -q FETCH_HEAD
  (
    cd "$src"
    if [ -f package-lock.json ]; then npm ci --ignore-scripts --no-audit --no-fund; else npm install --ignore-scripts --no-audit --no-fund; fi
    npm run build
    npm pack --ignore-scripts --pack-destination "$src"
  ) >"$src.log" 2>&1 || { tail -40 "$src.log" >&2; exit 1; }
  # Moved aside, not deleted: this runs on a machine that is thrown away afterwards.
  find "$dest" -mindepth 1 -maxdepth 1 ! -name node_modules -exec mv -t "$(mktemp -d)" {} +
  tar -xzf "$src"/*.tgz -C "$dest" --strip-components=1
  echo "$name $(git -C "$src" rev-parse --short HEAD) ($ref)"
done
