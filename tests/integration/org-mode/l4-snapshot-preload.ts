import assert from "node:assert/strict";
import { mock } from "bun:test";
import { join } from "node:path";
import * as projection from "../../../platform/daemon/src/embeddings/vectors/projection";
import { startVectorProjectionMaintenance } from "../../../platform/daemon/src/embeddings/vectors/projection-maintenance";

const workspace = process.env.SIGNET_PATH;
assert(workspace);
const start = startVectorProjectionMaintenance;
const operations = { ...projection };

mock.module("../../../platform/daemon/src/embeddings/vectors/projection-maintenance", () => ({
	startVectorProjectionMaintenance: (owner: Parameters<typeof start>[0]) => start(owner, 180_000),
}));
mock.module("../../../platform/daemon/src/embeddings/vectors/projection", () => ({
	...operations,
	async repairVectorAdmissionThroughOwner(owner: Parameters<typeof start>[0], signal?: AbortSignal) {
		await operations.repairVectorAdmissionThroughOwner(owner, signal);
		if (signal) await Bun.write(join(workspace, "l4-vector-settled"), "");
	},
}));
