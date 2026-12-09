import { openConnection } from "../platform/core/binding/index";
import { applyVectorRepairBatch } from "../platform/daemon/src/embeddings/vectors/repair-owner";
import type { DbOwnerVectorRepairInput } from "../platform/daemon/src/db/owner/protocol";

const rowCount = Number.parseInt(process.argv[2] ?? "5000", 10);
const db = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
db.exec(
	"DROP TABLE vec_embeddings;CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
);

const now = new Date().toISOString();
const insertMemory = db.prepare(
	"INSERT INTO memories (id, content, content_hash, agent_id,created_at,updated_at) VALUES (?, ?, ?, 'default','2026','2026')",
);
const insertEmbedding = db.prepare(
	"INSERT INTO embeddings (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id) VALUES (?, ?, ?, 3, 'memory', ?, ?, ?, 'default')",
);
const vector = Buffer.from(new Float32Array([1, 2, 3]).buffer);
db.exec("BEGIN");
for (let index = 0; index < rowCount; index += 1) {
	const memoryId = `memory-${index}`;
	const hash = `hash-${index}`;
	insertMemory.run(memoryId, `large corpus memory ${index}`, hash);
	insertEmbedding.run(`embedding-${index}`, hash, vector, memoryId, `large corpus memory ${index}`, now);
}
db.exec("COMMIT");

const input: DbOwnerVectorRepairInput = {
	operation: "resync",
	agentId: "default",
	checkpointId: "compiled-large-corpus",
	batchSize: 50,
	maxVectorBytes: 256 * 1024,
	audit: {
		action: "resyncVectorIndex",
		actor: "compiled-regression",
		reason: "compiled large-corpus regression",
		actorType: "operator",
	},
};
let result = { status: "running", processed: 0, remaining: rowCount } as {
	status: string;
	processed: number;
	remaining: number;
};
let maxBatchRows = 0;
let maxBatchBytes = 0;
const latencies: number[] = [];
let measuring = true;
const measureLoop = async (): Promise<void> => {
	while (measuring) {
		const started = performance.now();
		await new Promise<void>((resolve) => setImmediate(resolve));
		latencies.push(performance.now() - started);
	}
};
const measuringPromise = measureLoop();
const rssBefore = process.memoryUsage().rss;
let batches = 0;
while (result.status !== "complete") {
	db.exec("BEGIN IMMEDIATE");
	try {
		const batch = applyVectorRepairBatch(db, input);
		db.exec("COMMIT");
		result = batch;
		maxBatchRows = Math.max(maxBatchRows, batch.batchRows);
		maxBatchBytes = Math.max(maxBatchBytes, batch.batchBytes);
		batches += 1;
		if (batches > Math.ceil(rowCount / 50) + 5) throw new Error("compiled vector repair did not converge");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
	await new Promise<void>((resolve) => setImmediate(resolve));
}
measuring = false;
await measuringPromise;
const rssAfter = process.memoryUsage().rss;
process.stdout.write(
	`${JSON.stringify({
		status: result.status,
		processed: result.processed,
		remaining: result.remaining,
		batches,
		maxBatchRows,
		maxBatchBytes,
		rssDeltaMb: Math.round((rssAfter - rssBefore) / 1024 / 1024),
		maxEventLoopLatencyMs: Math.max(...latencies, 0),
	})}\n`,
);
db.close();
