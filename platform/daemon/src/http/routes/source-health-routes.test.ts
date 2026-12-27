import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addDiscordSource, addImportedSource } from "@signet/core";
import { Hono } from "hono";
import { LOCAL_AUTHOR } from "../../auth/audit-owner";
import { localPrincipal } from "../../auth/principal";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import * as reads from "../../recall/scope/content-read";
import { hashNormalizedBody } from "../../sources/lifecycle/artifact-body";
import { type Counted, projectSourceHealth } from "../../sources/lifecycle/health";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { purgeSelectedSourceItems, purgeSourceItems } from "../../sources/lifecycle/item-purge";
import { sourceItems } from "../../sources/lifecycle/purge-tx";
import { registerSourcesRoutes } from "./sources-routes";

let dir = "";
let previousPath: string | undefined;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "signet-source-health-"));
	previousPath = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = dir;
	mkdirSync(join(dir, "memory"), { recursive: true });
	await closeDbAccessor();
	await initTestDbAccessor(join(dir, "memory", "memories.db"));
});

afterEach(async () => {
	await closeDbAccessor();
	if (previousPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousPath;
	rmSync(dir, { recursive: true, force: true });
});

interface HealthBody {
	readonly health: {
		readonly status: string;
		readonly error?: string;
		readonly importedConversations?: number;
		readonly purge: { readonly deletedArtifacts: number; readonly retainedArtifacts: number };
	};
	readonly stats: { readonly error?: string };
}

async function health(sourceId: string): Promise<HealthBody> {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("principal", localPrincipal());
		c.set("author", LOCAL_AUTHOR);
		await next();
	});
	registerSourcesRoutes(app, { agentsDir: dir });
	const response = await app.request(`/api/sources/${encodeURIComponent(sourceId)}/health`);
	expect(response.status).toBe(200);
	return response.json();
}

function discordSource(): { readonly id: string; readonly root: string } {
	const added = addDiscordSource({ guildIds: ["123456789012345678"], tokenRef: "DISCORD_BOT_TOKEN" }, dir);
	if (!added.ok) throw new Error(added.error);
	return added.source;
}

function artifact(
	source: { readonly id: string; readonly root: string },
	kind: string,
	path: string,
	meta: object,
): void {
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			`INSERT INTO memory_artifacts
			 (agent_id, source_path, source_sha256, source_kind, source_id, source_root, source_external_id,
			  source_meta_json, session_id, session_token, harness, captured_at, content, updated_at)
			 VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, 'token', 'discord', ?, ?, ?)`,
		).run(
			path,
			hashNormalizedBody(path),
			kind,
			source.id,
			source.root,
			`artifact:${path}`,
			JSON.stringify(meta),
			`native:discord:${path}`,
			"2026-05-24T00:00:00.000Z",
			path,
			"2026-05-24T00:00:00.000Z",
		);
	});
}

const known = (value: number): Counted => ({ ok: true, value });
const unread: Counted = { ok: false, error: "deadline exceeded" };
const quiet = {
	permission: "clear",
	failures: 0,
	checkpoints: { partial: 0, stale: 0 },
	retainedArtifacts: 0,
	orphanChunks: 0,
} as const;

test.each([
	[[unread], "unknown"],
	[[known(0), unread], "unknown"],
	[[known(0)], "empty"],
	[[known(0), known(0)], "empty"],
	[[unread, known(2)], "healthy"],
] as const)(
	"evidence %j projects to %s; an unread count is never empty",
	(evidence: readonly Counted[], status: string) => {
		expect(projectSourceHealth({ ...quiet, evidence }).status).toBe(status);
	},
);

test("a source whose counts cannot be read reports unknown, not empty (#2512)", async () => {
	const source = discordSource();
	artifact(source, "source_discord_message", "discord://guild/1/channel/2/message/3", {});
	const original = reads.contentRead;
	const spy = spyOn(reads, "contentRead").mockImplementation((reader, read, ...rest) => {
		if (read.op === "sources.stats_artifacts") return Promise.reject(new Error("deadline exceeded"));
		return original(reader, read, ...rest);
	});
	try {
		const body = await health(source.id);
		expect(body.health.status).toBe("unknown");
		expect(body.health.error).toContain("deadline exceeded");
		expect(body.stats.error).toContain("deadline exceeded");
	} finally {
		spy.mockRestore();
	}
});

test("a Discord fetch failure degrades the source like any other kind (#2331)", async () => {
	const source = discordSource();
	artifact(source, "source_discord_message", "discord://guild/1/channel/2/message/3", {});
	artifact(source, "source_discord_checkpoint", `discord://source/${source.id}/checkpoint/1/2`, { status: "complete" });
	artifact(source, "source_discord_failure", `discord://source/${source.id}/failure/403`, { recoverable: false });
	const body = await health(source.id);
	expect(body.health.status).toBe("degraded");
});

test("an import source that owns conversations is healthy, not empty (#2291)", async () => {
	const added = addImportedSource(
		{ fileName: "export.jsonl", contentHash: "c".repeat(64), format: "signet-export", agentId: "default" },
		dir,
	);
	if (!added.ok) throw new Error(added.error);
	getDbAccessor().withWriteTx((db) => {
		for (const key of ["one", "two"])
			db.prepare(
				`INSERT INTO transcript_import_conversations
				 (agent_id, external_identity, canonical_key, conversation_fingerprint, canonical_id, owner_source_id,
				  owner_record_id, state, content_hash, harness, timestamp)
				 VALUES ('default', ?, ?, ?, ?, ?, ?, 'committed', 'hash', 'claude-code', '2026-05-24T00:00:00.000Z')`,
			).run(`ext-${key}`, `key-${key}`, `fp-${key}`, `id-${key}`, added.source.id, `record-${key}`);
	});
	const body = await health(added.source.id);
	expect(body.health.status).toBe("healthy");
	expect(body.health.importedConversations).toBe(2);
});

test("a removed item leaves the source healthy unless its text remains (#2550)", async () => {
	const source = discordSource();
	const scope = {
		sourceId: source.id,
		agentId: "default",
		at: "2026-05-25T00:00:00.000Z",
		fence: () => true,
	};
	artifact(source, "source_discord_message", "discord://guild/1/channel/2/messages/3", {});
	artifact(source, "source_discord_message", "discord://guild/1/channel/2/messages/4", {});
	artifact(source, "source_discord_failure", "discord://source/failure", { recoverable: true });
	expect((await health(source.id)).health.status).toBe("degraded");

	await purgeSourceItems({ ...scope, sourcePaths: ["discord://guild/1/channel/2/messages/4"] });
	await purgeSelectedSourceItems(scope, sourceItems.failuresBefore("discord", scope.at));
	expect((await health(source.id)).health).toMatchObject({
		status: "healthy",
		purge: { deletedArtifacts: 2, retainedArtifacts: 0 },
	});

	artifact(source, "source_discord_message", "discord://guild/1/channel/2/messages/5", {});
	getDbAccessor().withWriteTx((db) => {
		db.prepare("UPDATE memory_artifacts SET is_deleted = 1 WHERE source_path LIKE '%/messages/5'").run();
	});
	expect((await health(source.id)).health).toMatchObject({
		status: "degraded",
		purge: { deletedArtifacts: 3, retainedArtifacts: 1 },
	});
	await purgeSelectedSourceItems(scope, sourceItems.retained());
	expect((await health(source.id)).health.status).toBe("healthy");
});

test.each([
	{ artifacts: 10_000, chunks: 0, status: "healthy", orphanChunks: 0, isMinimum: false },
	{ artifacts: 10_001, chunks: 1, status: "healthy", orphanChunks: 0, isMinimum: true },
	{ artifacts: 1, chunks: 10_000, status: "degraded", orphanChunks: 10_000, isMinimum: false },
	{ artifacts: 1, chunks: 10_001, status: "degraded", orphanChunks: 10_000, isMinimum: true },
])(
	"health of $artifacts artifacts and $chunks chunks is $status at the diagnostic row limit (#2686)",
	async ({ artifacts, chunks, status, orphanChunks, isMinimum }) => {
		const source = discordSource();
		getDbAccessor().withWriteTx((db) => {
			const artifactRow = db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, source_id, source_root, source_external_id,
				  source_meta_json, session_id, session_token, harness, captured_at, content, updated_at)
				 VALUES ('default', ?, ?, 'source_discord_message', ?, ?, ?, '{}', ?, 'token', 'discord', ?, 'text', ?)`,
			);
			const at = "2026-05-24T00:00:00.000Z";
			for (let i = 0; i < artifacts; i++) {
				const path = `discord://guild/1/channel/2/message/${i}`;
				artifactRow.run(path, hashNormalizedBody(path), source.id, source.root, `artifact:${path}`, path, at, at);
			}
			const chunkRow = db.prepare(
				`INSERT INTO embeddings
				 (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id)
				 VALUES (?, ?, ?, 1, 'source_chunk', ?, 'deleted message', ?, 'default')`,
			);
			for (let i = 0; i < chunks; i++) {
				chunkRow.run(`chunk-${i}`, `hash-${i}`, new Uint8Array([0]), `${source.id}:guild/1/deleted/${i}#0`, at);
			}
		});
		const body = await health(source.id);
		expect(body.health.error).toBeUndefined();
		expect(body.health).toMatchObject({ status, purge: { orphanChunks, orphanChunksIsMinimum: isMinimum } });
	},
	60_000,
);
