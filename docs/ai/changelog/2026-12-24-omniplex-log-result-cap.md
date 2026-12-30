# omniplex splits eth_getLogs ranges over an RPC's result cap

Some RPCs cap how many logs one `eth_getLogs` answer may hold rather than how many blocks it may span. Dwellir answers `query exceeds max results 20000`, Infura `query returned more than 10000 results` and Alchemy `Log response size exceeded`. These wordings are now in `RANGE_LIMITS`, so a short range refused for its result count is fetched in halves like one refused for its block span, instead of being retried in place forever.

A single block over the cap can't be halved, so `range_logs` then asks for half of the addresses at a time until each request fits. A single address whose logs in one block are over the cap is still retried in place.

Infura sends its cap with -32005, the code of its rate limits, which rindexer's client retries for over an hour. So `eth_getLogs` goes through a client of its own (`RpcClient::logs`), set up like rindexer's, that returns this error and still retries rate limits.
