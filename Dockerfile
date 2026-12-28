# Dorf Ketal AP Portal. One image: API server + web pages (+ Oracle Instant Client for the read-back).
# Debian-based image: Vite's Rollup parser fails on Alpine ("Code is nested too deeply", seen 18-Nov on Docker Desktop)
FROM alpine:3 AS certs

FROM node:22-slim AS web
WORKDIR /src/web
COPY web/package*.json ./
# v46d3 (Mitesh 30-Nov, laptop): npm ci stopped with "Exit handler never called" on a slow / unsteady home network.
# Fewer parallel downloads, longer timeouts, more retries, and one more try of the whole install.
ENV npm_config_maxsockets=4 npm_config_fetch_retries=5 npm_config_fetch_retry_mintimeout=20000 \
    npm_config_fetch_retry_maxtimeout=120000 npm_config_fetch_timeout=60000 npm_config_audit=false npm_config_fund=false
RUN npm ci || (echo "npm ci failed once - trying again" && sleep 10 && npm ci)
COPY web/ ./
RUN npm run build

FROM node:22-slim AS server
WORKDIR /src/server
COPY server/package*.json ./
# v46d3 (Mitesh 30-Nov, laptop): npm ci stopped with "Exit handler never called" on a slow / unsteady home network.
# Fewer parallel downloads, longer timeouts, more retries, and one more try of the whole install.
ENV npm_config_maxsockets=4 npm_config_fetch_retries=5 npm_config_fetch_retry_mintimeout=20000 \
    npm_config_fetch_retry_maxtimeout=120000 npm_config_fetch_timeout=60000 npm_config_audit=false npm_config_fund=false
RUN npm ci || (echo "npm ci failed once - trying again" && sleep 10 && npm ci)
COPY server/ ./
RUN npm run build && npm prune --omit=dev

# Oracle Instant Client 21 (Thick mode). EBS_TEST's XXDK_PORTAL password has only the old 10G verifier,
# which node-oracledb Thin mode cannot use (NJS-116, 19-Nov). Instant Client 21 can, when sqlnet.ora allows
# logon version 10. (Instant Client 23 no longer supports 10G verifiers, so it is pinned to 21.)
# The zip is downloaded from Oracle at build time; without internet, put the zip in deploy/instantclient/.
FROM node:22-slim AS ic
ARG IC_URL=https://download.oracle.com/otn_software/linux/instantclient/2123000/instantclient-basic-linux.x64-21.23.0.0.0dbru.zip
# v46d2 (Mitesh 30-Nov, laptop): Debian packages are fetched over HTTPS - some networks block plain HTTP (port 80) to
# deb.debian.org. node:22-slim has no CA bundle, so it is copied from the small Alpine image first.
COPY --from=certs /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN for f in /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list; do [ -f "$f" ] && sed -i 's|http://deb.debian.org|https://deb.debian.org|g' "$f"; done; true
RUN apt-get update && apt-get install -y --no-install-recommends unzip curl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY deploy/instantclient/ /tmp/ic/
RUN set -e; cd /tmp/ic; Z=$(ls instantclient-basic*.zip 2>/dev/null | head -1); \
    if [ -z "$Z" ]; then curl -fSL -o ic.zip "$IC_URL"; Z=ic.zip; fi; \
    unzip -q "$Z" -d /opt/oracle && mv /opt/oracle/instantclient_* /opt/oracle/instantclient && \
    mkdir -p /opt/oracle/instantclient/network/admin && \
    printf 'SQLNET.ALLOWED_LOGON_VERSION_CLIENT=10\nSQLNET.OUTBOUND_CONNECT_TIMEOUT=10\nTCP.CONNECT_TIMEOUT=10\n' > /opt/oracle/instantclient/network/admin/sqlnet.ora

FROM node:22-slim
ENV NODE_ENV=production WEB_DIR=/app/web MIGRATIONS_DIR=/app/db/migrations SEED_DIR=/app/db/seed PORT=8080 \
    ORACLE_CLIENT_LIB_DIR=/opt/oracle/instantclient TNS_ADMIN=/opt/oracle/instantclient/network/admin
# v46d2 (Mitesh 30-Nov, laptop): Debian packages are fetched over HTTPS - some networks block plain HTTP (port 80) to
# deb.debian.org. node:22-slim has no CA bundle, so it is copied from the small Alpine image first.
COPY --from=certs /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN for f in /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list; do [ -f "$f" ] && sed -i 's|http://deb.debian.org|https://deb.debian.org|g' "$f"; done; true
RUN apt-get update && (apt-get install -y --no-install-recommends libaio1 || \
      (apt-get install -y --no-install-recommends libaio1t64 && ln -s /usr/lib/x86_64-linux-gnu/libaio.so.1t64 /usr/lib/x86_64-linux-gnu/libaio.so.1)) \
    && rm -rf /var/lib/apt/lists/*
COPY --from=ic /opt/oracle/instantclient /opt/oracle/instantclient
# On Linux the Instant Client libraries must be on the system library path (libclntsh needs libnnz21 next to it);
# node-oracledb's libDir alone is not enough (DPI-1047, 19-Nov)
RUN echo /opt/oracle/instantclient > /etc/ld.so.conf.d/oracle-instantclient.conf && ldconfig
ENV LD_LIBRARY_PATH=/opt/oracle/instantclient NLS_LANG=AMERICAN_AMERICA.AL32UTF8
# v48c1 (Decision Log 4.20): Oracle Thick-mode calls run on Node's background workers; 16 (not 4) so a hung Oracle call cannot
# block sign-out, password checks, file reads or DNS. Oracle connects give up after 10 s (sqlnet.ora above).
ENV UV_THREADPOOL_SIZE=16
WORKDIR /app
COPY --from=server /src/server/node_modules ./node_modules
COPY --from=server /src/server/dist ./dist
COPY --from=server /src/server/package.json ./
COPY server/db ./db
# v48f (tracker row 26): user manuals shipped with the release, loaded into the Help page once
COPY server/help ./help
COPY --from=web /src/web/dist ./web
# v46f: portal version (release.json) and the build time shown at the bottom right of every page
COPY release.json ./release.json
RUN date -u +%Y-%m-%dT%H:%M:%SZ > ./build_time
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# migrations run at every start (each applied once); then the server starts
CMD ["sh", "-c", "node dist/src/migrate.js && node dist/src/index.js"]
