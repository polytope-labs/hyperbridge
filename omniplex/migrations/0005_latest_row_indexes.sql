-- Indexes for the "latest row per key" queries omnihedron compiles from `distinct` and
-- `orderBy`. Without a cursor, `distinct: [K]` becomes a `SELECT DISTINCT k` and, for each key,
-- `WHERE <filter> AND k = key ORDER BY <orderBy>, id LIMIT 1`. That lookup needs an index
-- leading with the filter's and the key's columns, then the order. SubQuery's
-- `@compositeIndexes` sorts its columns by name and can't say DESC, so 0001 has none of these.
-- `import-subquery` applies every migration to the schema it rebuilds, so it creates them too.

-- The latest update of each state machine a chain follows:
-- stateMachineUpdateEvents(distinct: [STATE_MACHINE_ID], orderBy: [HEIGHT_DESC, ID_ASC],
-- filter: {chain}). With only (chain, height), Postgres walks the chain's updates down from the
-- highest height, past every other state machine's.
CREATE INDEX state_machine_update_events_latest
    ON app.state_machine_update_events (chain, state_machine_id, height DESC, id);

-- hyperfx-app's latest snapshot of each of an LP's positions:
-- vaultPositionSnapshots(distinct: [CHAIN, VAULT, UNDERLYING_TOKEN, LP(, SNAPSHOT_TIME)],
-- orderBy: [SNAPSHOT_TIME_DESC, BLOCK_NUMBER_DESC], filter: {lp: {equalToInsensitive}}). The
-- filter compiles to lower(lp), which the plain lp indexes can't serve.
CREATE INDEX vault_position_snapshots_latest
    ON app.vault_position_snapshots (lp, chain, vault, underlying_token, snapshot_time DESC, block_number DESC, id);
CREATE INDEX vault_position_snapshots_lp_lower
    ON app.vault_position_snapshots (lower(lp));

-- hyperfx-app's referrers and traded tokens: distinct on one column, ordered by id.
CREATE INDEX i_order_v3s_referrer ON app.i_order_v3s (referrer, id);
CREATE INDEX i_order_v3_input_assets_token ON app.i_order_v3_input_assets (token, id);
CREATE INDEX i_order_v3_output_assets_token ON app.i_order_v3_output_assets (token, id);
