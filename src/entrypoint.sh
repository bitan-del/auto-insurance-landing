#!/bin/sh
set -e
mkdir -p /data

# No bucket configured: the DB lives only on the /data volume. Run the server directly.
if [ -z "$LITESTREAM_BUCKET" ]; then
  exec node /app/server/server.js
fi

# Restore the latest database from the bucket (no-op on the very first run).
litestream restore -if-replica-exists -config /app/litestream.yml /data/nutriherbs.db

# Run the server under Litestream so every write streams to the bucket within seconds.
exec litestream replicate -config /app/litestream.yml -exec "node /app/server/server.js"
