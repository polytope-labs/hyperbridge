# EVM deliveries are recorded at the block that mined them

Issue #1498.

`tesseract_evm::tx::handle_message_submission` records its `TxReceipt`s at the block the delivery
transaction was mined in, taken from the transaction receipt that `wait_for_success` already
reads, instead of reading the head with `get_block_number` after the transaction landed. A
failure of that extra call used to turn a delivery that landed into an error, so the outbound path
parked requests that were already delivered and wrote no request or rotation claims for them.

When a batch is sent as several transactions (`submit_messages`), the receipts are recorded at the
block of the last one, where every earlier delivery's receipt also exists. The head is only read
when a mined receipt carries no block number, which nodes don't produce in practice. This is the
same block `NewEpochEvent` already used for rotation claims.
