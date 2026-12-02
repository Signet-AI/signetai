# Organization mode

## Conversion keeps agent IDs; privacy is a classification

Converting a personal workspace (`signet org convert`) never rewrites `agent_id`. Every existing agent, `default` included, becomes a personal agent of the claimant, and a new empty agent becomes the organization agent. Its id lives in `organization.organization_agent_id`; nothing in organization code may assume the organization agent is `default` (a ratchet test enforces this). The claimant's material is private through one owner-only classification, assigned to each converted agent in the same transaction that claims the instance, so the existing in-flight classification fence hides it before any row is labeled.

Why: rewriting `agent_id` would touch every evidence, derived, index, session-key, and transcript-path row, and a second visibility flag would duplicate the classification predicate across every read site. Both would leave more ways to leak or lose the owner's memory than a finite set of `"default"` literals.

Consequences: invites and new accounts wait until labeling completes, because a staged vector classification is not fenced until its shards are prepared. Revert is logical, not a snapshot restore, and is allowed only while the claimant is the only user who has ever existed, so evidence captured after conversion survives and no other person's material can be exposed to a local-mode daemon. A claimed database never runs outside team mode.

Owner: `platform/daemon/src/workspace-conversion-owner.ts` (transactions) and `platform/daemon/src/workspace-conversion.ts` (phases, files, config).
