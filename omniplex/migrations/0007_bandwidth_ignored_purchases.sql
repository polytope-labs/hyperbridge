-- Paid bandwidth purchases pallet-bandwidth credited nothing for, because the credit chain may not
-- buy the tier. The payment stays with the BandwidthManager that took it.
CREATE TABLE app.bandwidth_ignored_purchases (
    id text NOT NULL,
    chain text NOT NULL,
    app text NOT NULL,
    paid_from text NOT NULL,
    tier integer NOT NULL,
    months numeric NOT NULL,
    ignored_at numeric NOT NULL,
    block_number numeric NOT NULL,
    extrinsic_hash text
);

ALTER TABLE ONLY app.bandwidth_ignored_purchases
    ADD CONSTRAINT bandwidth_ignored_purchases_pkey PRIMARY KEY (id);

CREATE INDEX bandwidth_ignored_purchases_chain_app ON app.bandwidth_ignored_purchases USING btree (chain, app);

COMMENT ON COLUMN app.bandwidth_ignored_purchases.id IS 'Commitment of the purchase request, as `BandwidthPurchased` on the paying chain gives it.';

COMMENT ON COLUMN app.bandwidth_ignored_purchases.chain IS 'StateMachine string of the credit chain the purchase named.';

COMMENT ON COLUMN app.bandwidth_ignored_purchases.app IS 'Lowercase hex of the `AppKey` bytes (no 0x prefix).';

COMMENT ON COLUMN app.bandwidth_ignored_purchases.paid_from IS 'StateMachine string of the chain whose BandwidthManager took the payment.';

COMMENT ON COLUMN app.bandwidth_ignored_purchases.tier IS 'Tier discriminant on the wire (1..4).';

COMMENT ON COLUMN app.bandwidth_ignored_purchases.months IS 'Months the purchase paid for.';

COMMENT ON COLUMN app.bandwidth_ignored_purchases.ignored_at IS 'Block timestamp (ms) of the Hyperbridge block that received the purchase.';
