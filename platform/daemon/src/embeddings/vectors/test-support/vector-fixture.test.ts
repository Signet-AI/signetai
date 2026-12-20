import { randomUUID } from "node:crypto";
import {
	isolationCall,
	open,
	maintenanceCall,
	type ReaderInput,
	type Connection,
	type CoreHandle,
	type OpenOptions,
	type MaintenanceProjection,
	type MaintenanceVectorStore,
} from "@signet/core-binding";
import { coreOperation } from "../../../db/maintenance/core-operation";
import { getDbOwner } from "../../../db/owner/runtime";

const handles = new WeakMap<Connection, CoreHandle>();
export function fixtureCore(db: Connection): CoreHandle {
	const handle = handles.get(db);
	if (!handle) throw new Error("Missing native fixture handle");
	return handle;
}
export const fixtureOutsiderReader: ReaderInput = {
	principal: {
		kind: "legacy",
		credential: { kind: "token", id: "fixture-outsider" },
		role: "member",
		permissions: ["recall"],
		boundAgentId: null,
		allowedProjects: null,
	},
	requestedReach: { kind: "own", agentId: "default" },
	projects: null,
	now: new Date().toISOString(),
};
export const fixtureLocalReader: ReaderInput = {
	principal: { kind: "local" },
	requestedReach: { kind: "own", agentId: "default" },
	projects: null,
	now: new Date().toISOString(),
};
export function fixtureVectorSearch(
	db: Connection,
	reader: ReaderInput,
	queryEmbedding: readonly number[],
	limit: number,
): string[] {
	return isolationCall(fixtureCore(db), "search.vector", {
		reader,
		queryEmbedding: [...queryEmbedding],
		filters: {},
		currentOnly: true,
		limit,
		maxScanRows: 10_000,
	}).results.map((row) => row.id);
}
export function openVectorFixtureConnection(path: string, options: OpenOptions): Connection {
	const handle = open(path, options);
	const db = handle.connection();
	handles.set(db, handle);
	return db;
}
function input(projection: MaintenanceProjection, store: MaintenanceVectorStore) {
	return {
		requestId: randomUUID(),
		now: new Date().toISOString(),
		scope: {
			kind: "workspaceBackup" as const,
			principal: { kind: "workspaceMaintenance" as const, operatorId: "vector-fixture", local: true },
		},
		projection,
		store,
		budget: { maxRows: 1000, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 },
	};
}
export function fixtureVectorStep(
	db: Connection,
	projection: MaintenanceProjection = "vec_embeddings",
	store: MaintenanceVectorStore = "embeddings",
) {
	return maintenanceCall(fixtureCore(db), "index.admissionRepairStep", input(projection, store));
}
export async function ownerVectorStep(
	projection: MaintenanceProjection = "vec_embeddings",
	store: MaintenanceVectorStore = "embeddings",
) {
	return await coreOperation(
		await getDbOwner(),
		{ op: "index.admissionRepairStep", payload: input(projection, store) },
		{ deadlineMs: 30000 },
	);
}
export function prepareVectorFixtureFile(path: string) {
	const db = openVectorFixtureConnection(path, { now: new Date().toISOString(), networkFilesystem: false });
	try {
		return fixtureVectorStep(db);
	} finally {
		db.close();
	}
}
