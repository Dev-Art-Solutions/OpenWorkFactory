# @archon/factory-cli

The OpenWorkFactory commands (`owf init`, `owf project …`, `owf task …`, `owf epic …`).
`scripts/owf` routes these words here and everything else to the Archon CLI; both use
the same OWF home (`ARCHON_HOME`) and its SQLite database. Runs with no network and no
external credentials.

Archon's own CLI parses every flag strictly against one global table before it routes
a command, so OWF commands are routed before Archon rather than added to that table.

Added by OpenWorkFactory; not part of upstream Archon.
