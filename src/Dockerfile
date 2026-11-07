# Auto-insurance landing pages + backend (a copy of the Nutriherbs stack) on a Hostinger VPS,
# run by docker-compose.yml at the repo root. Node 24 (built-in node:sqlite, no native build).
# The SQLite DB lives on the compose `data` volume at /data. Litestream backup to a GCS bucket
# is OPTIONAL: entrypoint.sh only uses it when LITESTREAM_BUCKET is set. Zero npm dependencies.
FROM node:24-slim

# Litestream (streams the SQLite DB to the bucket; restores it on boot)
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates wget curl \
 && wget -qO /tmp/litestream.deb https://github.com/benbjohnson/litestream/releases/download/v0.3.13/litestream-v0.3.13-linux-amd64.deb \
 && dpkg -i /tmp/litestream.deb \
 && rm /tmp/litestream.deb \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . .

ENV NODE_ENV=production
ENV PORT=8080
ENV DATA_DIR=/data
# V8 sizes its heap from the MACHINE, not the container limit, so it is set explicitly. On the
# original service the heap and the container memory had to move together: too low and V8 aborts
# ("Reached heap limit"), too high and the kernel kills the container. Keep it ~50% of the memory
# limit in docker-compose.yml (2048 of 4g there), which overrides this default.
ENV NODE_OPTIONS=--max-old-space-size=2048
EXPOSE 8080

# entrypoint runs the server; with LITESTREAM_BUCKET set it restores from / replicates to the bucket
ENTRYPOINT ["sh", "/app/entrypoint.sh"]
