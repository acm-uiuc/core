FROM rust:bookworm AS native
RUN rustup target add aarch64-unknown-linux-musl && apt-get update && apt-get install -y --no-install-recommends musl-tools
ENV CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=musl-gcc
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY core/ core/
RUN cargo build --locked --release --target aarch64-unknown-linux-musl --bin voting-core

FROM public.ecr.aws/lambda/python:3.13-arm64 AS python_deps
COPY requirements-linux-arm64.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --only-binary=:all: --require-hashes --target /bundle -r /tmp/requirements.txt
COPY core/*.py /bundle/core/
COPY authority.py store.py service.py /bundle/

FROM scratch AS bundle
USER 10001:10001
COPY --from=python_deps /bundle/ /
COPY --from=native /app/target/aarch64-unknown-linux-musl/release/voting-core /voting-core
