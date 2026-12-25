import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor, initDbAccessorLite } from "../../db/owner/accessor";
import { migrate } from "@signet/core-binding";
import { startDbOwner } from "../../db/owner/runtime";
import { recordEmbeddingUsage } from "./usage";
import { type TelemetryCollector, createTelemetryCollector, setActiveTelemetry } from "../../telemetry/usage/telemetry";
import { cleanupTestTempDir, createTestTempDir } from "../../runtime/testing/test-temp-dir";

let dir = "";
let collector: TelemetryCollector;

const TELEMETRY_CONFIG = {
	posthogHost: "",
	posthogApiKey: "",
	flushIntervalMs: 60000,
	flushBatchSize: 50,
	retentionDays: 90,
	memorySearchQaEnabled: false,
} as const;

async function resetWorkspace(): Promise<void> {
	await closeDbAccessor();
	rmSync(join(dir, "memory"), { recursive: true, force: true });
	mkdirSync(join(dir, "memory"), { recursive: true });
	const path = join(dir, "memory", "memories.db");
	migrate(path, { networkFilesystem: false, now: new Date().toISOString() });
	const owner = await startDbOwner(path);
	await owner.initialize(dir);
	initDbAccessorLite(
		path,
		"builtin:sqlite-vec",
		() => owner.health(),
		() => owner.retireWrites(),
	);
}

describe("embedding telemetry (issue #1181)", () => {
	beforeAll(async () => {
		dir = createTestTempDir("signet-embed-telemetry-");
		await resetWorkspace();
	});

	afterAll(async () => {
		setActiveTelemetry(undefined);
		await closeDbAccessor();
		cleanupTestTempDir(dir);
	});

	it("emits pipeline.embedding at the fetch boundary with tokens, provider, sourceKind", async () => {
		collector = createTelemetryCollector(getDbAccessor(), TELEMETRY_CONFIG, "0.0.0-test");
		setActiveTelemetry(collector);

		recordEmbeddingUsage({ provider: "native", tokens: 128, source: "memory-capture" });
		recordEmbeddingUsage({ provider: "ollama", tokens: 42, source: "dreaming" });
		await collector.flush();

		const embeddings = (await collector.query()).filter((e) => e.event === "pipeline.embedding");
		expect(embeddings).toHaveLength(2);
		const first = embeddings.find((e) => e.properties.provider === "native");
		expect(first?.properties.tokens).toBe(128);
		expect(first?.properties.cost).toBe(0);
		expect(first?.properties.sourceKind).toBe("memory-capture");
		const second = embeddings.find((e) => e.properties.provider === "ollama");
		expect(second?.properties.tokens).toBe(42);
		expect(second?.properties.cost).toBe(0);
		expect(second?.properties.sourceKind).toBe("dreaming");
		const row = getDbAccessor().withReadDb(
			(db) => db.prepare("SELECT SUM(tokens) AS tokens FROM embedding_usage").get() as { tokens: number },
		);
		expect(row.tokens).toBe(170);
	});
});
