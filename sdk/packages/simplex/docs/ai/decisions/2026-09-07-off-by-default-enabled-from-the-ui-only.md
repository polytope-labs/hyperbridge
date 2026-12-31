# 2026-09-07 — Off by default under the CLI, enabled from the UI only

Enabling remote access makes the embedded SSH server reachable from the internet through the relay,
so under the CLI it is opt-in: off unless `[simplex.tunnel] enabled = true`. The desktop app starts
the solver with `--remote-access-default-on`, which turns it on unless the config sets
`enabled = false`, so a device can be paired without a setting to turn on first. Either way the
server reads a stream only while a device is paired, a pairing code is out, or a device was revoked
in the last ten minutes.

Pairing lives in the operator UI rather than the `simplex init` wizard (Seun's call: the wizard
stays focused on the filler config). The UI writes `[simplex.tunnel]` back to the config file so
the choice survives restarts.
