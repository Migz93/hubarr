# Pin the Node 22 toolchain. Keep the Debian glibc update until the upstream
# base includes the fix for CVE-2026-136270.
FROM node:22-trixie-slim@sha256:8aab0e10f343ab58893adc2250a47ec2bd1d3bf0d255e2d971a3045abbaea4e1 AS base
RUN apt-get update \
  && apt-get install -y --no-install-recommends --only-upgrade libc6 libc-bin \
  && for package in libc6 libc-bin; do \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge "2.41-12+deb13u6" || exit 1; \
  done \
  && rm -rf /var/lib/apt/lists/*

FROM base AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
RUN npm ci

FROM base AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM base AS production-deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
RUN npm ci --omit=dev

FROM base AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=9301
ENV DATA_DIR=/config
# Build metadata — overridden by CI workflows via --build-arg
ARG BUILD_CHANNEL=custom
ARG COMMIT_SHA=local
ENV BUILD_CHANNEL=$BUILD_CHANNEL
ENV COMMIT_SHA=$COMMIT_SHA
# Require Debian's zlib and zstd fixes (CVE-2026-85091, CVE-2026-76844, CVE-2026-124851).
# Require Debian's OpenSSL fixes (CVE-2026-107494, CVE-2026-124709).
# Require Debian's shadow fix (CVE-2026-150246).
RUN apt-get update \
  && apt-get install -y --no-install-recommends fontconfig fonts-dejavu-core gosu python3 zlib1g libzstd1 libssl3t64 openssl-provider-legacy passwd login.defs \
  && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' passwd)" ge "1:4.17.5-0+deb13u1" \
  && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' login.defs)" ge "1:4.17.5-0+deb13u1" \
  && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libssl3t64)" ge "3.5.10-1~deb13u1" \
  && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' openssl-provider-legacy)" ge "3.5.10-1~deb13u1" \
  && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libzstd1)" ge "1.5.7+dfsg-1+deb13u1" \
  && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' zlib1g)" ge "1:1.3.dfsg+really1.3.1-1+deb13u1" \
  && rm -rf /var/lib/apt/lists/*
# The production image starts Node directly. Remove build-time package managers
# to reduce the runtime attack surface; the Yarn directory includes its version.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
  && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=build /app/package.json ./package.json
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY docker-entrypoint.sh /entrypoint.sh
COPY docker-ownership-repair.py /ownership-repair.py
RUN chmod 755 /entrypoint.sh
RUN mkdir -p /config && chown node:node /config
ENTRYPOINT ["/entrypoint.sh"]
EXPOSE 9301
# Uses Node's built-in fetch so the check needs no curl/wget and survives npm's
# removal above. Follows a custom PORT; /api/health is unauthenticated.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||9301)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server/server/index.js"]
