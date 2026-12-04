# OPTIMUS production image.
#
# The frontend ships as static files (including the prebuilt WASM engine), so
# the runtime image only needs the release server binary and the browser
# bundle. Build the WASM artifact with `bash tools/build-engine.sh` before
# building this image.

FROM rust:slim-bookworm AS build
WORKDIR /src

COPY Cargo.toml Cargo.lock ./
COPY engine/Cargo.toml ./engine/Cargo.toml
COPY server/Cargo.toml ./server/Cargo.toml
RUN mkdir -p engine/src server/src \
    && echo 'fn main() {}' > server/src/main.rs \
    && echo '' > engine/src/lib.rs \
    && cargo build --release -p optimus-server \
    && rm -rf engine/src server/src

COPY engine ./engine
COPY server ./server
RUN touch engine/src/lib.rs server/src/main.rs \
    && cargo build --release -p optimus-server

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build /src/target/release/optimus-server /app/optimus-server
COPY index.html /app/index.html
COPY assets /app/assets

ENV OPTIMUS_ROOT=/app \
    PORT=8080 \
    RUST_LOG=info

EXPOSE 8080
USER 10001
CMD ["/app/optimus-server"]
