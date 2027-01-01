# syntax=docker/dockerfile:1.7

# --- client bundle -----------------------------------------------------------
FROM node:22-bookworm-slim AS client-build
WORKDIR /src/client
COPY client/package.json client/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY client/ ./
RUN npm run build

# --- MCP tarball -------------------------------------------------------------
# The adapter itself runs on the agent host; the image serves its package as a
# downloadable artifact at /downloads/mori-mcp.tgz.
FROM node:22-bookworm-slim AS mcp-package
WORKDIR /src/mcp
COPY mcp/package.json mcp/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY mcp/ ./
RUN mkdir -p /out \
    && npm pack --pack-destination /out \
    && cp /out/mori-mcp-*.tgz /out/mori-mcp.tgz

# --- static server binary ----------------------------------------------------
# A static musl build is required for the distroless/static runtime.
FROM rust:1.100-alpine AS server-build
RUN apk add --no-cache build-base musl-dev
# Alpine's gcc already targets musl; tell cc-rs/ring the target compiler names.
ENV CC_x86_64_unknown_linux_musl=gcc \
    CC_aarch64_unknown_linux_musl=gcc \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=gcc \
    CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=gcc
WORKDIR /src
COPY server/ ./
ARG TARGETARCH
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/src/target,sharing=locked \
    set -eux; \
    case "${TARGETARCH}" in \
      amd64) target=x86_64-unknown-linux-musl ;; \
      arm64) target=aarch64-unknown-linux-musl ;; \
      *) echo "unsupported TARGETARCH=${TARGETARCH}"; exit 1 ;; \
    esac; \
    rustup target add "${target}"; \
    cargo build --release --locked --target "${target}"; \
    mkdir -p /out; \
    cp "target/${target}/release/mori-server" /out/mori-server; \
    strip /out/mori-server || true

# --- runtime -----------------------------------------------------------------
FROM gcr.io/distroless/static-debian12:nonroot
LABEL org.opencontainers.image.licenses="Apache-2.0"

WORKDIR /app
COPY --from=client-build /src/client/dist /app/static
COPY --from=mcp-package /out/ /app/static/downloads/
COPY --from=server-build /out/mori-server /app/mori

ENV MORI_BIND=0.0.0.0:3000 \
    MORI_STATIC_DIR=/app/static \
    RUST_LOG=info,mori_server=debug,sqlx=warn

EXPOSE 3000
USER nonroot:nonroot
ENTRYPOINT ["/app/mori"]
