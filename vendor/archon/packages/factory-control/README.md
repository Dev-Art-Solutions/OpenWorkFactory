# @archon/factory-control

OpenWorkFactory control plane: durable task intake (source polling with a cursor
committed in the same transaction as the rows it covers, an event inbox that makes
a re-read page a no-op, and the workflow each task maps to), and the scheduler,
leases and reconciliation that later cards add on top of it.

Added by OpenWorkFactory; not part of upstream Archon.
