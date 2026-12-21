import { randomUUID } from "node:crypto";
import { maintenanceCall, type CoreHandle, syncEmbeddingCompartment } from "@signet/core-binding";
import { resetCompartmentVectorShards, repairFtsAdmissionStepInTx, type MigrationDb } from "@signet/core";
import type { EmbeddingProjectionRequest, EmbeddingProjectionResult } from "./projection";

export function executeEmbeddingProjection(
	core: CoreHandle,
	request: EmbeddingProjectionRequest,
): EmbeddingProjectionResult {
	if (request.repair && request.ftsBase === undefined) {
		if (request.ids.length !== 0 || request.resetDimensions !== undefined) throw new Error("invalid_repair_request");
		const result = maintenanceCall(core, "index.admissionRepairStep", {
			requestId: randomUUID(),
			now: new Date().toISOString(),
			scope: {
				kind: "workspaceBackup",
				principal: { kind: "workspaceMaintenance", operatorId: "db-owner-vector", local: true },
			},
			projection: request.projection,
			store: request.store,
			resolveActiveStore: true,
			budget: { maxRows: 100, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 },
		});
		return { updated: result.processed, phase: result.phase };
	}
	const db = core.connection();
	if (request.ids.length > 100) throw new Error("projection_admission_limit");
	const dims = request.resetDimensions;
	if (dims !== undefined && (!Number.isSafeInteger(dims) || dims < 1 || dims > 65536))
		throw new Error("invalid_dimensions");
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = executeEmbeddingProjectionInTx(db, request);
		db.exec("COMMIT");
		return result;
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}
export function executeEmbeddingProjectionInTx(
	db: MigrationDb,
	request: EmbeddingProjectionRequest,
): EmbeddingProjectionResult {
	if (request.repair) {
		if (request.ids.length !== 0 || request.resetDimensions !== undefined) throw new Error("invalid_repair_request");
		if (request.ftsBase !== undefined) return repairFtsAdmissionStepInTx(db, request.ftsBase);
		throw new Error("Vector admission repair requires the retained core handle outside a transaction");
	}
	const dims = request.resetDimensions;
	if (request.ids.length > 100) throw new Error("projection_admission_limit");
	if (dims !== undefined && (!Number.isSafeInteger(dims) || dims < 1 || dims > 65536))
		throw new Error("invalid_dimensions");
	if (dims !== undefined) {
		resetCompartmentVectorShards(db, request.projection);
		db.exec(
			`DROP TABLE IF EXISTS ${request.projection};CREATE VIRTUAL TABLE ${request.projection} USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[${dims}] distance_metric=cosine)`,
		);
	}
	const ids = new Set(request.ids);
	for (const id of ids) syncEmbeddingCompartment(db, request.store, id, request.projection);
	return { updated: ids.size };
}
