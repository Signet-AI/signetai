# Write authorization is not evidence attribution

## The admitted principal travels separately from the author

A scheduled job can preserve a user's evidence authorship while executing
internally. Inferring authorization from `WriteAuthor` would either block those
jobs or let a request bypass admission by losing its author. The admitted write
principal therefore crosses the DB-owner boundary on its own (`writePrincipal`
in the owner protocol, restored with `withWritePrincipal` in the owner worker),
and only explicit daemon-owned job transitions, such as classification execute
and rebuild, drop it. A principal with no user (a legacy organization
principal) is not an internal producer: compartment writes treat it as having no
audience membership, so it cannot write to classified destinations.

Owner: `platform/core/binding/write-principal.ts` (context),
`platform/daemon/src/db/owner/client.ts` and `db-owner-worker.ts` (boundary),
`principal_user_id` checks in `platform/core/crates/signet-core/src/compartments.rs`.

## Evidence purge needs recursive triggers on every connection

Evidence deletion triggers cascade through copies and citations, which needs
`PRAGMA recursive_triggers`, a per-connection setting. Setting it only on the
connection that ran the migration would let a purged memory's copies leave
further copies and citations behind after the database is reopened. The core
instance therefore applies `configure_evidence_purge_connection` to every
connection it opens.

Owner: `configure_evidence_purge_connection` in
`platform/core/crates/signet-core/src/migrations/v177_classifications.rs`, called
from `platform/core/crates/signet-core-sqlite/src/instance.rs`.
