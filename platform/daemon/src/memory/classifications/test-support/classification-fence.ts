import { executeClassification } from "../owner";

export function publishClassificationFence(db: Parameters<typeof executeClassification>[0], jobId: string): void {
	const pending = db.prepare("SELECT kind FROM org_jobs WHERE id=?").get(jobId);
	if (pending?.kind !== "classify-preparing") return;
	db.exec(
		"CREATE TEMP TRIGGER classification_fixture_fence BEFORE UPDATE OF compartment_id ON memories WHEN new.compartment_id IS NOT old.compartment_id BEGIN SELECT RAISE(ABORT,'classification_fixture_fence'); END",
	);
	try {
		for (let turn = 0; turn < 10000; turn++) {
			try {
				executeClassification(db, { op: "execute", jobId });
			} catch (error) {
				if (!(error instanceof Error) || error.message !== "classification_fixture_fence") throw error;
				const state = db.prepare("SELECT kind,status FROM org_jobs WHERE id=?").get(jobId);
				if (state?.kind !== "classify" || state.status !== "running")
					throw new Error("classification fixture fence was not committed");
				return;
			}
		}
		throw new Error("classification fixture fence did not publish");
	} finally {
		db.exec("DROP TRIGGER classification_fixture_fence");
	}
}
