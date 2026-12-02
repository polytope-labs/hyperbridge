-- Bids the HyperFX orderbook serves on an order, read when its fill is indexed. They were
-- placed on no Hyperbridge block and by no extrinsic.
ALTER TABLE app.filler_bids ALTER COLUMN block_number DROP NOT NULL;

COMMENT ON COLUMN app.filler_bids.id IS 'Composite identifier. A bid from a BidPlaced event: {commitment}-{filler}-{blockNumber}-{eventIdx}, so a
filler''s repeat bids on the same commitment are kept as separate rows. A bid read from the HyperFX
orderbook: {commitment}-{filler}-{keccak256(bidData)}.';

COMMENT ON COLUMN app.filler_bids.filler IS 'The filler that placed the bid: its SS58 address for a bid placed on Hyperbridge, the UserOp''s
sender (the solver''s EVM address) for a bid read from the HyperFX orderbook.';

COMMENT ON COLUMN app.filler_bids.extrinsic_hash IS 'Hash of the extrinsic that placed the bid, when the event is attributable to one. Null for a bid
read from the HyperFX orderbook.';

COMMENT ON COLUMN app.filler_bids.block_number IS 'Hyperbridge block number the bid was placed at. Null for a bid read from the HyperFX orderbook,
which the solver posted there alone.';
