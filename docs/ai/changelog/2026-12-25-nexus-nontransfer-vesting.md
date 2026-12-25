# NonTransfer proxies cannot call vesting on Nexus

`ProxyType::NonTransfer` on the Nexus runtime now rejects `RuntimeCall::Vesting` in addition to `Balances` and `Assets`. A NonTransfer proxy can no longer call `vested_transfer` to move the proxied account's free balance into a vesting schedule it controls. Unit tests cover the vesting call, balance transfers, and a non-financial call remaining allowed.
