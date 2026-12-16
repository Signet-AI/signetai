import { coreCall } from "./index.ts";
export function configureEvidencePurgeConnection(db: object): void {
	coreCall<void>(db, "migrations.configure_evidence_purge_connection", {});
}
export function backfillEvidenceCitations(db: object): void {
	coreCall<void>(db, "migrations.backfill_evidence_citations", {});
}
