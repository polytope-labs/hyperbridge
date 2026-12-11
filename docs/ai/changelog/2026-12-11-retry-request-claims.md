# Retried deliveries get outbound request reward claims

Issue #1497.

When the retry task (`retries::retry_once`) delivers a parked hyperbridge originated request, it
now writes the same `outbound_request_claims` row the outbound fan-out writes, through the shared
`outbound::forward_request_delivery_claims`. The periodic request claim task then claims its
`OutboundRequestDeliveryReward` like any other delivery.

Claims are filtered by the on-chain reward allowlist, read once per retry pass with the fan-out's
`outbound::incentivized_modules`. `RetryContext::hyperbridge_sub` is the hyperbridge client it is
read through, one shared by every destination's retry loop. When the allowlist can't be read, or
`hyperbridge_sub` is `None`, every hyperbridge originated request is claimed and the claim task
sorts out the ones without a reward, as the fan-out does.
