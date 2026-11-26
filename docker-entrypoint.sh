#!/bin/sh
# Runs Lookalyke as the unprivileged "node" user.
#
# A volume mounted at /data can arrive owned by root (Railway does this). If the container starts as root and node
# can't write the data folder, fix that one folder's owner, then drop privileges. If the container was started as a
# non-root user (docker run --user), there is nothing to fix and the command runs as it is.
set -e

if [ "$(id -u)" = "0" ]; then
  data="${LOOKALYKE_DATA:-/data}"
  mkdir -p "$data"
  if ! setpriv --reuid=node --regid=node --init-groups test -w "$data"; then
    chown -R node:node "$data"
  fi
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

exec "$@"
