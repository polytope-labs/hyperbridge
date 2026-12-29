# 2026-12-29 — Retire the SubQuery indexer; move the governance API

The TypeScript SubQuery indexer in `sdk/packages/indexer` is removed. Omniplex (`omniplex/`) is
now the only indexer, writing the same Postgres `app` tables that omnihedron serves. The SDK
workspace no longer builds an indexer package.

The governance forum API moves from `governance/api` to `omniplex/governance`. Its crate and
binary name `governance-api`, settings, compose profile and integration test are unchanged:
build it with `cargo build -p governance-api`.

CI drops the workflows that ran or published the SubQuery indexer. `test-sdk.yml` keeps the SDK
unit tests, and no longer runs the live job that started a local SubQuery indexer. The forum API's
integration test continues to run with the omniplex tests in `ci.yml`.
