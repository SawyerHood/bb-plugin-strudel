#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 Sawyer Hood

# Build this plugin, ship changed files to the machine running the BB server,
# and reload it.
#
# A path-installed plugin is loaded from the *server's* filesystem, so when the
# server runs somewhere other than your checkout the sources have to be copied
# there. bb.sdk.files (via `bb file write --host`) is the supported way to reach
# another BB machine.
#
#   STRUDEL_HOST=host_xxxx STRUDEL_DEST=/home/you/bb-plugin-strudel scripts/sync.sh
set -e

SRC=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
HOST=${STRUDEL_HOST:?set STRUDEL_HOST to the server machine id (see \`bb machine list\`)}
DEST=${STRUDEL_DEST:?set STRUDEL_DEST to the plugin path on that machine}
STAMP="$SRC/.sync-stamp"

cd "$SRC"
bb plugin build "$SRC" >/dev/null

# Everything on the first run, only what changed after that.
if [ -f "$STAMP" ]; then
  FILES=$(find . -type f -newer "$STAMP" \
    -not -path "./node_modules/*" -not -path "./.git/*" -not -name "*.map" \
    -not -name "package-lock.json" -not -name ".sync-stamp" | sed 's|^\./||' | sort)
else
  FILES=$(find . -type f \
    -not -path "./node_modules/*" -not -path "./.git/*" -not -name "*.map" \
    -not -name "package-lock.json" -not -name ".sync-stamp" | sed 's|^\./||' | sort)
fi

if [ -z "$FILES" ]; then
  echo "nothing changed"
else
  for f in $FILES; do
    bb file write --host "$HOST" --create-parents "$DEST/$f" --stdin < "$f" >/dev/null
    echo "sent $f"
  done
fi
touch "$STAMP"

bb plugin reload strudel
