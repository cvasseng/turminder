# The service as a container image (§36). CI builds it from a clean checkout,
# smoke-checks it and pushes that same image to ghcr.io (§32.3, §36.6); a
# local `docker build .` makes the same image. Both stages share one base tag
# so the native modules compiled in the build stage load in the runtime stage
# (the tag is an exact patch, at least two weeks old; bump both lines
# together).

FROM node:22.23.4-bookworm-slim AS build
WORKDIR /app
# better-sqlite3 has no prebuilt binary for every libc and node pair; the
# compiler lives in this stage only and never reaches the runtime image.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY daemon ./daemon
COPY test ./test
RUN npm run build && npm prune --omit=dev

FROM node:22.23.4-bookworm-slim
# The base image ships a `node` user at uid 1000; the service runs as
# `turminder` at the same id, and the process never runs as root.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bubblewrap ca-certificates chromium curl file fonts-dejavu-core git gnupg jq poppler-utils python3 ripgrep tini \
 && rm -rf /var/lib/apt/lists/* \
 && userdel -r node \
 && groupadd --gid 1000 turminder \
 && useradd --uid 1000 --gid 1000 --create-home --home-dir /home/turminder --shell /usr/sbin/nologin turminder \
 && mkdir -p /data /run/turminder-gnupg \
 && chown turminder:turminder /data \
 && chown turminder:turminder /run/turminder-gnupg \
 && chmod 0700 /run/turminder-gnupg

WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
# dist/src and dist/daemon only: tsc also compiles test/ (tsconfig includes it
# for typechecking), and test fakes have no business in a published image.
COPY --from=build /app/dist/src ./dist/src
COPY --from=build /app/dist/daemon ./dist/daemon
COPY package.json ./
COPY ui ./ui
COPY contrib/docker/entrypoint.sh /usr/local/bin/turminder-entrypoint
# `docker exec <container> turminder token create phone --qr` (§36.3, §24.1):
# an exec does not inherit what the entrypoint exported, so the keyring that
# step 1 of the entrypoint fills is named again here, under the same condition.
RUN chmod 0755 /usr/local/bin/turminder-entrypoint \
 && printf '%s\n' '#!/bin/sh' \
      'if [ -e /run/secrets/turminder-gpg.asc ]; then export GNUPGHOME="${GNUPGHOME:-/run/turminder-gnupg}"; fi' \
      'exec node /app/dist/src/index.js "$@"' > /usr/local/bin/turminder \
 && chmod 0755 /usr/local/bin/turminder

ENV TURMINDER_DATA_DIR=/data \
    TURMINDER_BIND=0.0.0.0:7787 \
    NODE_ENV=production
VOLUME /data
EXPOSE 7787
USER turminder

HEALTHCHECK --interval=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:7787/healthz').then(r=>r.json()).then(j=>process.exit(j.status==='ok'?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["tini", "--", "/usr/local/bin/turminder-entrypoint"]
CMD ["serve"]
