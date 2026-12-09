# v45 ITGC B1: PostgreSQL 16 (same Alpine base as before, so the existing data volume is used as it is) + pgaudit.
# pgaudit records DDL, role changes and direct data changes made outside the portal (e.g. by a DBA) in the database log.
# The source is downloaded from GitHub at build time; without internet, put pgaudit-<version>.tar.gz in deploy/db/.
FROM postgres:16-alpine AS build
ARG PGAUDIT_VERSION=16.0
RUN apk add --no-cache build-base curl ca-certificates
COPY . /tmp/src/
RUN set -e; cd /tmp/src; T=$(ls pgaudit-*.tar.gz 2>/dev/null | head -1); \
    if [ -z "$T" ]; then curl -fSL -o pgaudit.tar.gz "https://github.com/pgaudit/pgaudit/archive/refs/tags/${PGAUDIT_VERSION}.tar.gz"; T=pgaudit.tar.gz; fi; \
    mkdir pg && tar -xzf "$T" -C pg --strip-components=1 && cd pg && make USE_PGXS=1 with_llvm=no && make USE_PGXS=1 with_llvm=no install DESTDIR=/out

FROM postgres:16-alpine
COPY --from=build /out/usr/local/ /usr/local/
RUN mkdir -p /var/log/postgresql && chown postgres:postgres /var/log/postgresql
