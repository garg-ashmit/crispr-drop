# syntax=docker/dockerfile:1
# Live Drop: the pinned PairDrop release with our changes. Build context: the folder pairdrop/.
FROM node:22.24.0-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75 AS build
WORKDIR /src
COPY . .
RUN node apply.mjs /app && cd /app && npm ci --omit=dev --ignore-scripts \
 && tar -czf /tmp/source.tar.gz -C /src NOTICE.txt licenses apply.mjs update.sh Dockerfile overlay upstream && mv /tmp/source.tar.gz /app/public/source.tar.gz

FROM node:22.24.0-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75
# npm and yarn are not needed at run time; the copies in the base image have known security holes (Trivy).
RUN apk upgrade --no-cache && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
ENV NODE_ENV=production PORT=3000 WS_FALLBACK=false RATE_LIMIT=false DEBUG_MODE=false RTC_CONFIG=/app/rtc_config.json
WORKDIR /app
COPY --from=build /app ./
# No STUN and no TURN: PairDrop's default asks a Google server. Our gate fills in our own servers, if there are any.
RUN echo '{"sdpSemantics":"unified-plan","iceServers":[]}' > rtc_config.json
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD node -e "fetch('http://127.0.0.1:3000/config').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server/index.js"]
