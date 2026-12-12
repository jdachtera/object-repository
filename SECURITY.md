# Security policy

## Reporting a vulnerability

Please report security issues privately, through GitHub's **Report a vulnerability** button on this
repository's Security tab (a private security advisory), not in a public issue. Include what is
affected, how to reproduce it, and the impact you see. You'll get an answer within a week.

## Supported versions

Fixes go into the latest release. Until 3.0, earlier minor versions are not patched.

## Scope

The library runs inside your server and your clients, so its security depends on how it is set up.
[docs/deployment.md](docs/deployment.md) describes the setup it is designed for: authentication in
the transport's `context`, authorization with `PolicyBackend` (and `SyncTargetAdapter`'s `policy`),
and the adapter's `models`/`expose`/`maxRows`. A way around those — a client reading or writing what
its policy forbids, a write the server's model refuses reaching the store, a hidden field leaking —
is a vulnerability. So is anything that lets a client crash or take over the server process.
