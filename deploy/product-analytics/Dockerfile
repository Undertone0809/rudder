FROM rust:1.100-bookworm AS build
WORKDIR /src
COPY native/Cargo.toml native/Cargo.lock ./native/
COPY native/crates ./native/crates
COPY native/bins ./native/bins
COPY packages/db/src/migrations/0140_faulty_kitty_pryde.sql \
     packages/db/src/migrations/0141_product_analytics_revision_origin.sql \
     packages/db/src/migrations/0142_product_analytics_quality_counters.sql \
     ./packages/db/src/migrations/
RUN cargo build --release --locked --manifest-path native/Cargo.toml --bin rudder-product-analytics-collector

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/native/target/release/rudder-product-analytics-collector /usr/local/bin/
USER nobody
EXPOSE 4318
ENTRYPOINT ["rudder-product-analytics-collector"]
