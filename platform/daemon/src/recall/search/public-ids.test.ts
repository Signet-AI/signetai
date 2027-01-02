import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { seedUserSession } from "../../../test-support/reader-scope";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { compartmentFor, ensureCompartmentShards } from "@signet/core";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Hono } from "hono";
import { bindPrincipalAccess } from "../../auth/agent-access";
import { readOrganization } from "../../auth/organization-store";
import { localPrincipal, type Principal } from "../../auth/principal";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { repairFtsAdmissionThroughOwner } from "../../embeddings/vectors/projection";
import { NATIVE_MEMORY_BRIDGE_SOURCE_NODE_ID } from "../../sources/providers/native-memory/constants";
import { claimRecallItemsAsync } from "../context/session-recall-dedupe";
import { localTestReadScope } from "../scope/test-support/local-read-scope";

const timestamp = "2026-11-25T12:00:00.000Z";
const previousPath = process.env.SIGNET_PATH;
const previousFetch = globalThis.fetch;
let root = "";
let createMcpServer: typeof import("../../http/mcp/tools").createMcpServer;
let registerHooksRoutes: typeof import("../../http/routes/hooks-routes").registerHooksRoutes;
let registerMemoryRoutes: typeof import("../../http/routes/memory-routes").registerMemoryRoutes;

beforeAll(async () => {
	root = process.env.SIGNET_PUBLIC_IDS_TEST_ROOT ?? mkdtempSync(join(tmpdir(), "signet-recall-public-ids-"));
	mkdirSync(join(root, "memory"), { recursive: true });
	writeFileSync(
		join(root, "agent.yaml"),
		"name: Public ids\nembedding:\n  provider: none\nsearch:\n  rehearsal_enabled: false\n  min_score: 0\nmemory:\n  pipelineV2:\n    telemetry:\n      memorySearchQaEnabled: true\n    reranker:\n      enabled: false\n",
	);
	process.env.SIGNET_PATH = root;
	({ createMcpServer } = await import("../../http/mcp/tools"));
	({ registerHooksRoutes } = await import("../../http/routes/hooks-routes"));
	({ registerMemoryRoutes } = await import("../../http/routes/memory-routes"));
});

afterAll(async () => {
	await closeDbAccessor();
	globalThis.fetch = previousFetch;
	if (previousPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousPath;
	rmSync(root, { recursive: true, force: true });
});

function readerPrincipal(userId: string): Principal {
	return {
		...localPrincipal(),
		kind: "user",
		userId,
		role: "operator",
		credential: { kind: "session", id: `session:${userId}` },
	};
}

function insertArtifact(prefix: string, kind: "native_memory" | "transcript", compartment: number | null): void {
	getSyncDbAccessor().withWriteTx((db) => {
		db.prepare(
			"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,harness,captured_at,content,updated_at,compartment_id,source_node_id) VALUES ('default',?,?,?,?,?,?,'codex',?,?,?,?,?)",
		).run(
			`${prefix}/${kind}.md`,
			`${prefix}-${kind}-hash`,
			kind,
			`${prefix}-session`,
			`${prefix}-session`,
			`${prefix}-token`,
			timestamp,
			`user: Zephyr rollout cadence ${prefix} ${kind} document`,
			timestamp,
			compartment,
			NATIVE_MEMORY_BRIDGE_SOURCE_NODE_ID,
		);
	});
}

async function seedWorld(name: string, hiddenArtifacts: number): Promise<number> {
	await initDbAccessor(join(root, "memory", `${name}.db`));
	const compartment = getSyncDbAccessor().withWriteTx((db) => {
		db.exec(
			"UPDATE organization SET claimed_at='2026-11-25',agent_model='single' WHERE id=1; UPDATE agents SET kind='organization' WHERE id='default'; INSERT INTO classifications(id,name) VALUES ('cls_public_ids','Public ids hidden'); INSERT INTO classification_audience VALUES ('cls_public_ids','user','carol')",
		);
		const id = compartmentFor(db, ["cls_public_ids"]);
		if (id === null) throw new Error("Missing fixture compartment");
		ensureCompartmentShards(db, id, 768);
		return id;
	});
	for (let index = 0; index < hiddenArtifacts; index++)
		insertArtifact(`hidden-${index}`, index % 2 === 0 ? "native_memory" : "transcript", compartment);
	insertArtifact("visible", "native_memory", null);
	insertArtifact("visible", "transcript", null);
	return compartment;
}

function appFor(principal: Principal): Hono {
	if (principal.userId) seedUserSession(principal.userId, principal.credential.id, "operator");
	const app = new Hono();
	app.use("*", async (c, next) => {
		bindPrincipalAccess(principal, {
			agentModel: "single",
			personalAgentsSelfService: true,
			organizationAgentId: "default",
			personalAgentId: null,
			defaultReadAgentId: null,
			agents: [{ id: "default", kind: "organization", owner_user_id: null, owner_group_id: null, archived_at: null }],
		});
		c.set("organization", await readOrganization());
		c.set("principal", principal);
		c.set("author", { userId: principal.userId, credential: principal.credential.id });
		await next();
	});
	registerMemoryRoutes(app, { fetchEmbedding: async () => null });
	registerHooksRoutes(app);
	return app;
}

function stable(value: unknown): string {
	return JSON.stringify(value, (key, entry) => (key === "timings" || key === "totalMs" ? undefined : entry));
}

async function readJson(response: Response): Promise<unknown> {
	expect(response.status).toBe(200);
	return await response.json();
}

async function observe(principal: Principal) {
	await repairFtsAdmissionThroughOwner(await getDbOwnerForAccessor(getDbAccessor()));
	const app = appFor(principal);
	const query = { query: "Zephyr rollout cadence", agentId: "default", limit: 10 };
	const recall = await readJson(
		await app.request("http://signet.test/api/memory/recall", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(query),
		}),
	);
	const search = await readJson(
		await app.request("http://signet.test/api/memory/search?q=Zephyr%20rollout%20cadence&agentId=default&limit=10"),
	);
	const hooks = await readJson(
		await app.request("http://signet.test/api/hooks/recall", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...query, harness: "codex" }),
		}),
	);
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) =>
			await app.request(input instanceof Request ? input : String(input), init),
		{ preconnect: previousFetch.preconnect },
	);
	const server = await createMcpServer({ daemonUrl: "http://signet.test", version: "test", agentId: "default" });
	const client = new Client({ name: "recall-public-ids", version: "1" }, { capabilities: {} });
	try {
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		const mcp = await client.callTool({ name: "memory_search", arguments: { query: query.query, limit: 10 } });
		return { recall: stable(recall), search: stable(search), hooks: stable(hooks), mcp: JSON.stringify(mcp) };
	} finally {
		await client.close();
		await server.close();
		globalThis.fetch = previousFetch;
	}
}

function resultIds(serialized: string): string[] {
	const parsed: unknown = JSON.parse(serialized);
	if (typeof parsed !== "object" || parsed === null || !("results" in parsed) || !Array.isArray(parsed.results))
		return [];
	return parsed.results.flatMap((row: unknown) =>
		typeof row === "object" && row !== null && "id" in row && typeof row.id === "string" ? [row.id] : [],
	);
}

test("public recall ids and payloads do not change when hidden artifacts precede a visible one", async () => {
	const outsider = readerPrincipal("alice");
	await seedWorld("world-empty", 0);
	const empty = await observe(outsider);
	await closeDbAccessor();
	await seedWorld("world-hidden", 7);
	const hidden = await observe(outsider);
	await closeDbAccessor();

	const serialized = [empty, hidden].flatMap((surface) => [surface.recall, surface.search, surface.hooks, surface.mcp]);
	const ids = resultIds(empty.recall);
	expect(ids).toContain("transcript:visible-session");
	expect({
		nativeArtifactReturned: ids.some((id) => id.startsWith("native-artifact:")),
		rowidIds: serialized.flatMap((text) => text.match(/native-artifact:\d+(?![0-9a-f])/g) ?? []),
		readProvenance: serialized.filter((text) => text.includes("readProvenance")).length,
		compartmentIds: serialized.filter((text) => text.includes("compartmentIds")).length,
		hiddenPaths: serialized.filter((text) => text.includes("hidden-")).length,
		recallIdentical: hidden.recall === empty.recall,
		searchIdentical: hidden.search === empty.search,
		hooksIdentical: hidden.hooks === empty.hooks,
		mcpIdentical: hidden.mcp === empty.mcp,
	}).toEqual({
		nativeArtifactReturned: true,
		rowidIds: [],
		readProvenance: 0,
		compartmentIds: 0,
		hiddenPaths: 0,
		recallIdentical: true,
		searchIdentical: true,
		hooksIdentical: true,
		mcpIdentical: true,
	});
	expect(hidden.recall).toBe(empty.recall);
}, 60000);

test("pending FTS repair is retryable without exposing stale public results", async () => {
	await seedWorld("world-repair-pending", 3);
	try {
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		await repairFtsAdmissionThroughOwner(owner);
		owner.setWriteBlocked(true);
		getSyncDbAccessor().withWriteTx((db) => {
			db.prepare(
				"UPDATE fts_shard_repairs SET active_generation=0,phase='pending' WHERE base IN ('memories_fts','memory_artifacts_fts')",
			).run();
		});
		const app = appFor(readerPrincipal("alice"));
		for (const path of ["/api/memory/search?q=Zephyr&agentId=default", "/memory/search?q=Zephyr&agentId=default"]) {
			const response = await app.request(`http://signet.test${path}`);
			expect(response.status, `${path}: ${await response.clone().text()}`).toBe(503);
			expect(await response.json()).toMatchObject({ reason: "fts_shard_repair_pending", retryable: true });
		}
		for (const path of ["/api/memory/recall", "/api/hooks/recall"]) {
			const response = await app.request(`http://signet.test${path}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ query: "Zephyr rollout cadence", agentId: "default", harness: "codex" }),
			});
			expect(response.status, `${path}: ${await response.clone().text()}`).toBe(503);
			expect(response.headers.get("Retry-After")).toBe("1");
			expect(await response.json()).toEqual({
				error: "Keyword index repair pending",
				reason: "fts_shard_repair_pending",
				retryable: true,
				results: [],
			});
		}
	} finally {
		await closeDbAccessor();
	}
});

test("telemetry keeps artifact labels for stable and legacy native artifact ids", async () => {
	if (process.env.SIGNET_PUBLIC_IDS_TEST_ROOT === undefined) {
		const directory = mkdtempSync(join(tmpdir(), "signet-public-ids-telemetry-"));
		try {
			const child = spawnSync(
				process.execPath,
				["test", import.meta.filename, "--test-name-pattern", "telemetry keeps artifact labels"],
				{
					env: { ...process.env, SIGNET_PATH: directory, SIGNET_PUBLIC_IDS_TEST_ROOT: directory },
					encoding: "utf8",
				},
			);
			expect(child.status, child.stdout + child.stderr).toBe(0);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
		return;
	}
	const compartment = await seedWorld("world-telemetry", 3);
	try {
		const audience = await observe(readerPrincipal("carol"));
		const hiddenIds = resultIds(audience.recall).filter((id) => id.startsWith("native-artifact:"));
		expect(hiddenIds.length).toBeGreaterThan(1);
		let labels: readonly (string | null)[] = [];
		for (let attempt = 0; attempt < 50 && labels.length === 0; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			labels = getSyncDbAccessor().withReadDb((db) =>
				db
					.prepare(
						`SELECT cm.classification_id FROM memory_search_telemetry t
						 LEFT JOIN compartment_members cm ON cm.compartment_id = t.compartment_id
						 WHERE t.route = 'POST /api/memory/recall'`,
					)
					.all()
					.map((row) =>
						typeof row === "object" &&
						row !== null &&
						"classification_id" in row &&
						typeof row.classification_id === "string"
							? row.classification_id
							: null,
					),
			);
		}
		expect(labels).toContain("cls_public_ids");
		const cited = getSyncDbAccessor().withReadDb((db) =>
			db
				.prepare(
					"SELECT evidence_id FROM evidence_citations WHERE derived_kind = 'telemetry' AND evidence_kind = 'artifact' ORDER BY evidence_id",
				)
				.all()
				.map((row) => (typeof row === "object" && row !== null && "evidence_id" in row ? row.evidence_id : null)),
		);
		expect(cited).toContain("hidden-0/native_memory.md");
		const source = getSyncDbAccessor().withReadDb((db) =>
			db.prepare("SELECT rowid AS id FROM memory_artifacts WHERE source_path = 'hidden-0/native_memory.md'").get(),
		);
		await claimRecallItemsAsync({
			sessionKey: "legacy-id",
			agentId: "default",
			surface: "test",
			mode: "direct",
			items: [{ id: `native-artifact:${source?.id}` }],
			readScope: localTestReadScope("default"),
		});
		const legacy = getSyncDbAccessor().withReadDb((db) =>
			db
				.prepare(
					"SELECT cm.classification_id FROM session_recall_events e JOIN compartment_members cm ON cm.compartment_id = e.compartment_id WHERE e.session_key = 'legacy-id'",
				)
				.all()
				.map((row) => row?.classification_id),
		);
		expect(legacy).toContain("cls_public_ids");
		expect(compartment).toBeGreaterThan(0);
	} finally {
		await closeDbAccessor();
	}
}, 60000);
for (const count of [50, 150])
	test(`hidden compartment bulk write preserves HTTP status and payload during repair: ${count}`, async () => {
		const compartment = await seedWorld(`bulk-hidden-${count}`, 0);
		try {
			const owner = await getDbOwnerForAccessor(getDbAccessor());
			await repairFtsAdmissionThroughOwner(owner);
			const app = appFor(readerPrincipal("alice"));
			const ask = async () => {
				const response = await app.request("http://signet.test/api/memory/search?q=Zephyr&agentId=default");
				return {
					status: response.status,
					retry: response.headers.get("Retry-After"),
					body: stable(await response.json()),
				};
			};
			const before = await ask();
			expect(before.status).toBe(200);
			getSyncDbAccessor().withWriteTx((db) => {
				db.prepare(
					`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<?) INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,harness,captured_at,content,updated_at,compartment_id) SELECT 'default','h/'||i,'hh'||i,'transcript','s'||i,'s'||i,'t'||i,'codex',?,'user: Zephyr hidden '||i,?,? FROM c`,
				).run(count, timestamp, timestamp, compartment);
			});
			expect(await ask()).toEqual(before);
			await repairFtsAdmissionThroughOwner(owner);
			expect(await ask()).toEqual(before);
		} finally {
			await closeDbAccessor();
		}
	});
