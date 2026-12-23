import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { hashNormalizedBody } from "./artifact-body";
import { purgeSourceItems } from "./item-purge";

let dir = "";
const sourceId = "web:item-purge";

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "signet-item-purge-"));
	mkdirSync(join(dir, "memory"), { recursive: true });
	await closeDbAccessor();
	await initTestDbAccessor(join(dir, "memory", "memories.db"));
	getDbAccessor().withWriteTx((db) => {
		for (const path of ["web://a", "web://b", "web://c"])
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, source_id, source_root, source_external_id,
				  source_meta_json, session_id, session_token, harness, captured_at, content, updated_at)
				 VALUES ('default', ?, ?, 'source_web_page', ?, 'web://root', ?, '{}', ?, 'token', 'web', ?, ?, ?)`,
			).run(
				path,
				hashNormalizedBody(path),
				sourceId,
				path,
				`native:web:${path}`,
				"2026-05-24T00:00:00.000Z",
				`body of ${path}`,
				"2026-05-24T00:00:00.000Z",
			);
	});
});

afterEach(async () => {
	await closeDbAccessor();
	rmSync(dir, { recursive: true, force: true });
});

function live(): readonly string[] {
	return getDbAccessor()
		.withReadDb((db) =>
			db
				.prepare(
					"SELECT source_path FROM memory_artifacts WHERE source_id = ? AND COALESCE(is_deleted, 0) = 0 ORDER BY source_path",
				)
				.all(sourceId),
		)
		.map((row: { readonly source_path: string }) => row.source_path);
}

test("item removal stops writing once its index job is no longer current", async () => {
	let current = true;
	const result = await purgeSourceItems({
		sourceId,
		agentId: "default",
		sourcePaths: ["web://a", "web://b"],
		at: "2026-05-25T00:00:00.000Z",
		fence: () => current,
	});
	expect(result.tombstoned).toBe(2);
	current = false;
	const fenced = await purgeSourceItems({
		sourceId,
		agentId: "default",
		sourcePaths: ["web://c"],
		at: "2026-05-25T00:00:00.000Z",
		fence: () => current,
	});
	expect(fenced.tombstoned).toBe(0);
	expect(live()).toEqual(["web://c"]);
});
