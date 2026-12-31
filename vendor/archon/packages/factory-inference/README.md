# @archon/factory-inference

OpenWorkFactory inference layer: validated provider profiles (endpoint, models and
their capabilities, concurrency, RPM/TPM, timeouts, TLS and host allowlist, secret
references), and the provider adapters, request-level inference slots and routing
that later cards add on top of them.

A profile never holds a credential. It names one (`env:NAME` or
`secret://store/path`); the resolved value lives only inside the resolved profile,
never in its JSON, its inspect output or an error message.

Added by OpenWorkFactory; not part of upstream Archon.
