# syntax=docker/dockerfile:1
# One image, two commands: `serve` (API and worker) and `migrate`. The `test` stage carries the dev
# dependencies and runs lint, type checks and tests. Base images are pinned by digest.
FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS test
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
CMD ["sh", "-c", "bunx prettier --check . && bunx eslint . && bunx tsc --noEmit && bun test ./tests --timeout 30000"]

FROM oven/bun:1.4.4-distroless@sha256:153a951ae40106e125898103e6e990ee0f38e6aee7f561029e26cf9fbed23470
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY drizzle ./drizzle
COPY src ./src
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["bun", "src/main.ts"]
CMD ["serve"]
