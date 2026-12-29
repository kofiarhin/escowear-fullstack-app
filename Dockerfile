# Build React separately so the running app contains only server dependencies.
FROM node:20-bookworm-slim AS frontend-deps
WORKDIR /app/client
COPY client/package*.json ./
RUN npm ci --no-audit --no-fund

FROM frontend-deps AS frontend-test
COPY client/ ./
RUN npm run lint
ENV NODE_OPTIONS=--max-old-space-size=1536
RUN CI=true npm test -- --watchAll=false --runInBand

FROM frontend-deps AS frontend
# Draft policies stay hidden unless explicitly published after legal review.
ARG REACT_APP_POLICIES_STATUS=hidden
ENV REACT_APP_POLICIES_STATUS=${REACT_APP_POLICIES_STATUS}
COPY client/ ./
ENV CI=true
ENV NODE_OPTIONS=--max-old-space-size=1536
RUN npm run build

FROM node:20-bookworm-slim AS backend-verify
ENV NODE_ENV=production
# The server refuses to start if its runtime policy status differs from the site build's.
ARG REACT_APP_POLICIES_STATUS=hidden
ENV ESCOWEAR_BUILD_POLICIES_STATUS=${REACT_APP_POLICIES_STATUS}
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server/ ./server/
COPY client/scripts/check-policies.cjs ./client/scripts/check-policies.cjs
COPY client/src/policies/review.json ./client/src/policies/review.json
COPY client/src/constants/productColors.json ./client/src/constants/productColors.json
# COPY keeps host file modes, and Beast builds from an owner-only checkout (600/700).
# COPY --chmod proved unreliable for single files under BuildKit, so normalise in a
# RUN: root-owned, world-readable, not writable by the node user.
RUN chmod -R u=rwX,go=rX /app/package.json /app/package-lock.json /app/server /app/client
# Private payment-proof store (mounted as a named volume); owned by the app user only.
RUN mkdir -p /app/data/payment-proofs && chown -R node:node /app/data && chmod 700 /app/data /app/data/payment-proofs
USER node
EXPOSE 5000
CMD ["node", "server/server.js"]

# Only the published production image needs the compiled frontend assets.
FROM backend-verify AS production
USER root
COPY --from=frontend /app/client/build ./client/build
RUN chmod -R u=rwX,go=rX /app/client/build
USER node
