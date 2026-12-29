import { userLookupInput } from "../../auth/user-lookup-contract";
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	SIGNET_GRAPHIQ_PLUGIN_ID,
	getPluginRegistryDir,
	SIGNET_PLUGIN_REGISTRY_FILE,
	SIGNET_PLUGIN_REGISTRY_VERSION,
	SIGNET_SECRETS_PLUGIN_ID,
	updateGraphiqActiveProject,
} from "@signet/core";
import { resetDefaultPluginHostForTests } from "../../plugins/index.js";
import { createMcpServer } from "./tools.js";

interface RegisteredTool {
	handler: (args: Record<string, unknown>) => Promise<unknown>;
	inputSchema: {
		shape?: Record<
			string,
			{
				def?: {
					innerType?: { minValue?: number; maxValue?: number };
				};
			}
		>;
	};
	enabled: boolean;
}

const GRAPHIQ_TOOL_NAMES = [
	"signet_code_search",
	"signet_code_context",
	"signet_code_blast",
	"signet_code_status",
	"signet_code_doctor",
	"signet_code_constants",
	"signet_code_clear",
	"signet_code_briefing",
] as const;

const GRAPHIQ_COMPAT_ALIASES = [
	"code_search",
	"code_context",
	"code_blast",
	"code_status",
	"code_doctor",
	"code_constants",
	"code_clear",
	"code_briefing",
] as const;

function graphiqPolicyHost(
	state: "active" | "degraded" | "blocked" | "disabled" = "active",
	toolNames: readonly string[] = GRAPHIQ_TOOL_NAMES,
): {
	get: (id: string) =>
		| {
				state: string;
				surfaces: { mcpTools: Array<{ name: string }> };
		  }
		| undefined;
} {
	return {
		get: (id: string) =>
			id === SIGNET_GRAPHIQ_PLUGIN_ID
				? {
						state,
						surfaces: { mcpTools: toolNames.map((name) => ({ name })) },
					}
				: undefined,
	};
}

function enableGraphiqPluginInRegistry(basePath: string): void {
	const registryDir = getPluginRegistryDir(basePath);
	mkdirSync(registryDir, { recursive: true });
	writeFileSync(
		join(registryDir, SIGNET_PLUGIN_REGISTRY_FILE),
		`${JSON.stringify(
			{
				version: SIGNET_PLUGIN_REGISTRY_VERSION,
				plugins: {
					[SIGNET_SECRETS_PLUGIN_ID]: { enabled: true },
					[SIGNET_GRAPHIQ_PLUGIN_ID]: { enabled: true },
				},
			},
			null,
			2,
		)}\n`,
	);
	resetDefaultPluginHostForTests();
}

function getRegisteredTools(server: McpServer): Record<string, RegisteredTool> {
	const internal = server as unknown as {
		readonly _registeredTools?: Record<string, RegisteredTool>;
	};
	if (!internal._registeredTools) {
		throw new Error("MCP server internals unavailable in test");
	}
	return internal._registeredTools;
}

async function callTool(
	server: McpServer,
	name: string,
	args: Record<string, unknown>,
): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
	const tool = getRegisteredTools(server)[name];
	if (!tool) {
		throw new Error(`Tool ${name} not found`);
	}
	return tool.handler(args) as Promise<{
		content: Array<{ type: string; text: string }>;
		isError?: boolean;
	}>;
}

function getToolNames(server: McpServer): string[] {
	return Object.keys(getRegisteredTools(server));
}

function getToolPropertySchema(
	server: McpServer,
	toolName: string,
	propertyName: string,
): { minValue?: number; maxValue?: number } {
	const schema = getRegisteredTools(server)[toolName]?.inputSchema.shape?.[propertyName]?.def?.innerType;
	if (!schema) {
		throw new Error(`Schema property ${toolName}.${propertyName} not found`);
	}
	return schema;
}

function mockFetch(
	status: number,
	body: unknown,
	capture?: { url?: string; method?: string; body?: string; headers?: Headers },
): void {
	globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
		if (capture) {
			capture.url = typeof input === "string" ? input : input.toString();
			capture.method = init?.method ?? "GET";
			capture.body = init?.body as string;
			capture.headers = new Headers(init?.headers);
		}
		return new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		});
	}) as unknown as typeof fetch;
}

describe("createMcpServer", () => {
	let server: McpServer;
	const originalFetch = globalThis.fetch;
	const originalSignetPath = process.env.SIGNET_PATH;
	const originalPath = process.env.PATH;
	const originalCodexHome = process.env.CODEX_HOME;
	let tempAgentsDir = "";

	beforeEach(async () => {
		tempAgentsDir = mkdtempSync(join(tmpdir(), "signet-mcp-tools-"));
		process.env.SIGNET_PATH = tempAgentsDir;
		resetDefaultPluginHostForTests();
		server = await createMcpServer({
			daemonUrl: "http://localhost:3850",
			version: "0.0.1-test",
		});
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		if (originalSignetPath === undefined) {
			Reflect.deleteProperty(process.env, "SIGNET_PATH");
		} else {
			process.env.SIGNET_PATH = originalSignetPath;
		}
		if (originalPath === undefined) {
			Reflect.deleteProperty(process.env, "PATH");
		} else {
			process.env.PATH = originalPath;
		}
		if (originalCodexHome === undefined) {
			Reflect.deleteProperty(process.env, "CODEX_HOME");
		} else {
			process.env.CODEX_HOME = originalCodexHome;
		}
		if (tempAgentsDir) rmSync(tempAgentsDir, { recursive: true, force: true });
		tempAgentsDir = "";
		resetDefaultPluginHostForTests();
	});

	it("organization tools re-enter HTTP authorization and preserve forbidden responses", async () => {
		const capture: { url?: string; method?: string; body?: string } = {};
		mockFetch(403, { error: "Requires the audit permission", reason: "permission" }, capture);
		const denied = await callTool(server, "signet_org_audit", { actor: "usr_alice" });
		expect(denied.isError).toBe(true);
		expect(capture.url).toBe("http://localhost:3850/api/org/audit?actor=usr_alice");
		expect((await callTool(server, "signet_operator_settings_get", {})).isError).toBe(true);
		expect(capture.url).toBe("http://localhost:3850/api/org/operator/settings");
		expect(capture.method).toBe("GET");
		expect(
			(
				await callTool(server, "signet_operator_settings_set", {
					section: "instructions",
					value: "Company conventions",
				})
			).isError,
		).toBe(true);
		expect(capture.url).toBe("http://localhost:3850/api/org/operator/settings");
		expect(capture.method).toBe("PATCH");
		expect((await callTool(server, "signet_operator_logs", { limit: 5 })).isError).toBe(true);
		expect(capture.url).toBe("http://localhost:3850/api/logs?limit=5");
		expect((await callTool(server, "signet_operator_job", { action: "embed.audit" })).isError).toBe(true);
		expect(capture.url).toBe("http://localhost:3850/api/org/operator/jobs");
		expect(capture.method).toBe("POST");
		expect((await callTool(server, "signet_org_upgrade", { action: "inventory" })).isError).toBe(true);
		expect(capture.url).toBe("http://localhost:3850/api/org/upgrade");
		expect(
			(
				await callTool(server, "signet_org_upgrade", {
					action: "confirm",
					jobId: "job_upgrade",
					revision: "revision",
					confirm: true,
				})
			).isError,
		).toBe(true);
		expect(capture.url).toBe("http://localhost:3850/api/org/upgrade/job_upgrade/confirm");
		expect(capture.method).toBe("POST");
		expect((await callTool(server, "signet_pipeline_pause", { paused: true })).isError).toBe(true);
		expect(capture.url).toBe("http://localhost:3850/api/pipeline/pause");
		expect(capture.method).toBe("POST");
		expect((await callTool(server, "signet_org_user_lookup", { q: "alice" })).isError).toBe(true);
		expect(capture.url).toBe("http://localhost:3850/api/org/users/lookup?q=alice");
		const lookupSchema = getRegisteredTools(server).signet_org_user_lookup?.inputSchema;
		expect(lookupSchema).toBe(userLookupInput);
		expect(userLookupInput.safeParse({ q: "a" }).success).toBe(false);
		expect((await callTool(server, "signet_operator_doctor", {})).isError).toBe(true);
		expect(capture.url).toBe("http://localhost:3850/api/org/operator/doctor");
		expect((await callTool(server, "signet_operator_restart", {})).isError).toBe(true);
		expect(capture.url).toBe("http://localhost:3850/api/org/operator/restart");
		expect(capture.method).toBe("POST");
		expect(
			(
				await callTool(server, "signet_org_sso_set", {
					issuer: "https://idp.example",
					clientId: "fixture",
					clientSecretRef: "SSO_REFERENCE",
				})
			).isError,
		).toBe(true);
		expect(capture.url).toBe("http://localhost:3850/api/org/sso");
		expect(capture.method).toBe("POST");
		expect((await callTool(server, "signet_result_attribution", { authors: ["usr_alice"] })).isError).toBe(true);
		expect(capture.url).toBe("http://localhost:3850/api/result-attribution");
		expect(capture.method).toBe("POST");
		expect((await callTool(server, "signet_agent_set_archived", { agentId: "agent-a", archived: false })).isError).toBe(
			true,
		);
		expect(capture.url).toBe("http://localhost:3850/api/agents/agent-a");
		expect(capture.method).toBe("PATCH");
		expect(capture.body).toBe('{"archived":false}');
		mockFetch(200, { actAs: [] }, capture);
		await callTool(server, "signet_agent_purge", { agentId: "agent-purge", confirm: true });
		expect(capture.url).toBe("http://localhost:3850/api/org/agents/agent-purge/purge");
		await callTool(server, "signet_org_access", { userId: "usr_alice" });
		expect(capture.url).toBe("http://localhost:3850/api/org/access/usr_alice");
		await callTool(server, "signet_org_access", { agentId: "agent-pay" });
		expect(capture.url).toBe("http://localhost:3850/api/org/agents/agent-pay/access");
		await callTool(server, "signet_org_access", { userId: "usr_alice", agentId: "agent-pay" });
		expect(capture.url).toBe("http://localhost:3850/api/org/access/usr_alice/agents/agent-pay");
		await callTool(server, "signet_org_job", { jobId: "job_123" });
		expect(capture.url).toBe("http://localhost:3850/api/org/jobs/job_123");
		await callTool(server, "signet_org_conversion_status", {});
		expect(capture.url).toBe("http://localhost:3850/api/org/convert");
		await callTool(server, "signet_org_conversion_status", { jobId: "job_convert" });
		expect(capture.url).toBe("http://localhost:3850/api/org/convert/job_convert");
		await callTool(server, "signet_org_settings", { action: "get" });
		expect(capture.url).toBe("http://localhost:3850/api/org/settings");
		await callTool(server, "signet_org_settings", { action: "set", auditRetentionDays: 30 });
		expect(capture.url).toBe("http://localhost:3850/api/org/settings");
		await callTool(server, "signet_org_conversion_retry", { jobId: "job_convert" });
		expect(capture.url).toBe("http://localhost:3850/api/org/convert/job_convert/labeling/retry");
		await callTool(server, "signet_org_email_status", {});
		expect(capture.url).toBe("http://localhost:3850/api/org/email");
		expect(capture.method).toBe("GET");
		await callTool(server, "signet_org_invite_resend", { inviteId: "inv_1" });
		expect(capture.url).toBe("http://localhost:3850/api/org/invites/inv_1/resend");
		expect(capture.method).toBe("POST");
		await callTool(server, "signet_org_invite_link", { inviteId: "inv_1" });
		expect(capture.url).toBe("http://localhost:3850/api/org/invites/inv_1/link");
		expect(capture.method).toBe("POST");
		mockFetch(202, { jobId: "job_classify" }, capture);
		await callTool(server, "signet_classify_cancel", { jobId: "job_classify" });
		expect(capture.url).toBe("http://localhost:3850/api/classifications/jobs/job_classify/cancel");
		await callTool(server, "signet_classify", {
			classificationId: "cls_hr",
			target: { kind: "memory", id: "mem_1", agentId: "agent_a" },
		});
		expect(capture.url).toBe("http://localhost:3850/api/classifications/cls_hr/apply");
		await callTool(server, "signet_classification_purge_author", {
			classificationId: "cls_hr",
			userId: "usr_departed",
		});
		expect(capture.url).toBe("http://localhost:3850/api/classifications/cls_hr/purge-author");
		expect(JSON.parse(capture.body ?? "{}")).toEqual({ userId: "usr_departed", dryRun: true });
	});

	it("creates server with correct info", () => {
		expect(server).toBeDefined();
		expect(server.server).toBeDefined();
	});

	it("forwards per-request authorization to daemon API calls", async () => {
		await server.close();
		server = await createMcpServer({
			daemonUrl: "http://localhost:3850",
			version: "0.0.1-test",
			authorizationHeader: "Bearer sig_sk_mcp_test_secret",
		});
		const capture: { headers?: Headers } = {};
		mockFetch(200, { memories: [] }, capture);

		await callTool(server, "memory_search", { query: "remote" });

		expect(capture.headers?.get("Authorization")).toBe("Bearer sig_sk_mcp_test_secret");
		expect(capture.headers?.get("x-signet-actor")).toBeNull();
		expect(capture.headers?.get("x-signet-actor-type")).toBeNull();
	});

	it("routes every recall tool through the daemon recall route under the caller's credential", async () => {
		await server.close();
		server = await createMcpServer({
			daemonUrl: "http://localhost:3850",
			version: "0.0.1-test",
			authorizationHeader: "Bearer sig_ses_mcp_scope_secret",
		});
		const calls: Array<{ url: string; method: string; authorization: string | null }> = [];
		spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			calls.push({
				url: typeof input === "string" ? input : input.toString(),
				method: init?.method ?? "GET",
				authorization: new Headers(init?.headers).get("Authorization"),
			});
			return Response.json({ results: [], meta: { totalReturned: 0, hasSupplementary: false, noHits: true } });
		});

		await callTool(server, "memory_search", { query: "scoped" });
		await callTool(server, "memory_search", { query: "scoped", aggregate: true, session_key: "session-a" });
		await callTool(server, "signet_recall", { query: "scoped" });
		await callTool(server, "signet_source_search", { query: "scoped" });

		expect(calls).toEqual(
			Array.from({ length: 4 }, () => ({
				url: "http://localhost:3850/api/memory/recall",
				method: "POST",
				authorization: "Bearer sig_ses_mcp_scope_secret",
			})),
		);
	});

	it("carries the configured agent on memory reads and writes", async () => {
		await server.close();
		server = await createMcpServer({
			daemonUrl: "http://localhost:3850",
			version: "0.0.1-test",
			agentId: "opencode-a",
		});
		const capture: { url?: string; body?: string } = {};

		mockFetch(200, { results: [] }, capture);
		await callTool(server, "memory_search", { query: "ports" });
		expect(JSON.parse(capture.body ?? "{}").agentId).toBe("opencode-a");
		await callTool(server, "memory_search", { query: "ports", agent_id: "explicit" });
		expect(JSON.parse(capture.body ?? "{}").agentId).toBe("explicit");

		mockFetch(200, { id: "mem-1" }, capture);
		await callTool(server, "memory_store", { content: "VLAN 20 carries voice" });
		expect(JSON.parse(capture.body ?? "{}").agentId).toBe("opencode-a");

		mockFetch(200, { id: "mem-1" }, capture);
		await callTool(server, "memory_get", { id: "mem-1" });
		expect(new URL(capture.url ?? "").searchParams.get("agentId")).toBe("opencode-a");

		mockFetch(200, { memories: [], stats: {} }, capture);
		await callTool(server, "memory_list", { limit: 5 });
		expect(new URL(capture.url ?? "").searchParams.get("agentId")).toBe("opencode-a");

		mockFetch(200, { id: "mem-1", status: "updated" }, capture);
		await callTool(server, "memory_modify", { id: "mem-1", importance: 0.2, reason: "x" });
		expect(new URL(capture.url ?? "").searchParams.get("agentId")).toBe("opencode-a");
		await callTool(server, "memory_forget", { id: "mem-1", reason: "x", agent_id: "explicit" });
		expect(new URL(capture.url ?? "").searchParams.get("agentId")).toBe("explicit");

		for (const [name, input] of [
			["knowledge_expand", { entity_name: "Signet" }],
			["knowledge_expand_session", { entity_name: "Signet" }],
			["lcm_expand", { id: "summary-one" }],
		] as const) {
			mockFetch(200, { items: [] }, capture);
			await callTool(server, name, input);
			expect(JSON.parse(capture.body ?? "{}").agentId).toBe("opencode-a");
		}

		mockFetch(200, { entities: [] }, capture);
		await callTool(server, "knowledge_list_entities", {});
		expect(new URL(capture.url ?? "").searchParams.get("agent_id")).toBe("opencode-a");
	});

	it("sends capture retry to the daemon with exact expected reason", async () => {
		const capture: { url?: string; body?: string } = {};
		mockFetch(200, { jobId: "capture:1", status: "pending", reason: null, nextAttemptAt: null }, capture);
		const scope = { agentId: "agent-a", project: "/repo", sessionKey: "session", expectedReason: "refused " };
		await callTool(server, "signet_capture_retry_dead", { ...scope, jobId: "capture:1" });
		expect(new URL(capture.url ?? "").pathname).toBe("/api/hooks/transcript-capture/capture%3A1/retry-dead");
		expect(JSON.parse(capture.body ?? "{}")).toEqual(scope);
	});

	it("refuses an all-agents memory_list from a configured agent", async () => {
		await server.close();
		server = await createMcpServer({ daemonUrl: "http://localhost:3850", version: "0.0.1-test", agentId: "all" });
		const capture: { url?: string } = {};
		mockFetch(200, { memories: [], stats: {} }, capture);

		const result = await callTool(server, "memory_list", {});
		expect(capture.url).toBeUndefined();
		expect(JSON.stringify(result)).toContain("agent_id must name one agent");
	});

	it("leaves the agent to the daemon when none is configured", async () => {
		const capture: { url?: string; body?: string } = {};
		mockFetch(200, { id: "mem-1" }, capture);

		await callTool(server, "memory_get", { id: "mem-1" });
		expect(new URL(capture.url ?? "").search).toBe("");
		await callTool(server, "memory_store", { content: "no identity" });
		expect(JSON.parse(capture.body ?? "{}")).not.toHaveProperty("agentId");
	});

	it("registers all MCP tools", () => {
		const names = getToolNames(server);
		expect(names).toContain("memory_search");
		expect(names).toContain("memory_store");
		expect(names).toContain("memory_get");
		expect(names).toContain("memory_list");
		expect(names).toContain("memory_modify");
		expect(names).toContain("memory_forget");
		expect(names).toContain("memory_feedback");
		expect(names).toContain("signet_recall");
		expect(names).toContain("signet_source_search");
		expect(names).toContain("signet_session_search");
		expect(names).toContain("signet_save_note");
		expect(names).toContain("knowledge_expand");
		expect(names).toContain("knowledge_tree");
		expect(names).toContain("knowledge_list_entities");
		expect(names).toContain("knowledge_get_entity");
		expect(names).toContain("knowledge_list_aspects");
		expect(names).toContain("knowledge_list_groups");
		expect(names).toContain("knowledge_list_claims");
		expect(names).toContain("knowledge_list_attributes");
		expect(names).toContain("signet_explain_claim");
		expect(names).toContain("knowledge_hygiene_report");
		expect(names).toContain("apply_ontology_ops");
		expect(names).toContain("entity_list");
		expect(names).toContain("entity_get");
		expect(names).toContain("entity_aspects");
		expect(names).toContain("entity_groups");
		expect(names).toContain("entity_claims");
		expect(names).toContain("entity_attributes");
		expect(names).toContain("knowledge_expand_session");
		expect(names).toContain("lcm_expand");
		expect(names).toContain("session_search");
		expect(names).toContain("agent_peers");
		expect(names).toContain("agent_context_update");
		expect(names).toContain("agent_session_inspect");
		expect(names).toContain("agent_message_send");
		expect(names).toContain("agent_message_retry");
		expect(names).toContain("agent_message_inbox");
		expect(names).toContain("agent_message_ack");
		expect(names).toContain("board_list");
		expect(names).toContain("board_read");
		expect(names).toContain("board_post");
		expect(names).toContain("board_update");
		expect(names).toContain("secret_list");
		expect(names).toContain("secret_exec");
		expect(names).toContain("secret_exec_status");
		expect(names).toContain("session_bypass");
		for (const name of GRAPHIQ_TOOL_NAMES) {
			expect(names).toContain(name);
		}
		for (const alias of GRAPHIQ_COMPAT_ALIASES) {
			expect(names).toContain(alias);
		}
		expect(names).toContain("signet_org_access");
		expect(names).toContain("signet_org_audit");
		expect(names).toContain("signet_org_job");
		expect(names).toContain("signet_org_conversion_status");
		expect(names).toContain("signet_org_conversion_retry");
		expect(names).toContain("signet_org_settings");
		expect(names).toContain("signet_org_email_status");
		expect(names).toContain("signet_org_invite_link");
		expect(names).toContain("signet_org_invite_resend");
		expect(names).toContain("signet_classify");
		expect(names).toContain("signet_operator_logs");
		expect(names).toContain("signet_operator_doctor");
		expect(names).toContain("signet_agent_set_archived");
		expect(names).toContain("signet_agent_purge");
		expect(names).toContain("signet_operator_restart");
		expect(names).toContain("signet_operator_job");
		expect(names).toContain("signet_org_user_lookup");
		expect(names).toContain("signet_org_sso_set");
		expect(names).toContain("signet_result_attribution");
		expect(names).toContain("signet_org_upgrade");
		expect(names).toContain("signet_operator_settings_get");
		expect(names).toContain("signet_operator_settings_set");

		expect(names).toContain("signet_classification_purge_author");
		expect(names).toContain("signet_classify_cancel");
		expect(names).toContain("signet_pipeline_pause");
		expect(names).toContain("memory_recover");
		expect(names).toContain("signet_capture_retry_dead");
		expect(names.length).toBe(89);
	});

	it("forwards bounded claim trace inputs to the canonical daemon route", async () => {
		const capture: { url?: string; method?: string } = {};
		mockFetch(200, { integrity: { status: "verified" } }, capture);

		await callTool(server, "signet_explain_claim", {
			entity: "Signet",
			aspect: "architecture",
			group: "ontology",
			claim: "proposal_loop",
			version_limit: 5,
			premise_limit: 7,
			reverse_limit: 9,
			max_depth: 2,
			session_key: "session-1",
			agent_id: "ant",
		});

		expect(capture.method).toBe("GET");
		expect(capture.url).toBe(
			"http://localhost:3850/api/ontology/claims/explain?entity=Signet&aspect=architecture&group=ontology&claim=proposal_loop&version_limit=5&premise_limit=7&reverse_limit=9&max_depth=2&session_key=session-1&agent_id=ant",
		);
	});

	it("registers generic code tools when GraphIQ has an active project", async () => {
		const projectDir = join(tempAgentsDir, "project");
		const dbPath = join(projectDir, ".graphiq", "graphiq.db");
		mkdirSync(dirname(dbPath), { recursive: true });
		writeFileSync(dbPath, "");
		updateGraphiqActiveProject(tempAgentsDir, {
			projectPath: projectDir,
			indexedAt: new Date("2026-04-21T00:00:00.000Z"),
		});
		enableGraphiqPluginInRegistry(tempAgentsDir);

		const graphServer = await createMcpServer({
			daemonUrl: "http://localhost:3850",
			version: "0.0.1-test",
		});
		const names = getToolNames(graphServer);
		expect(names).toContain("signet_code_search");
		expect(names).toContain("signet_code_context");
		expect(names).toContain("signet_code_blast");
		expect(names).toContain("signet_code_status");
		expect(names).toContain("signet_code_doctor");
		expect(names).toContain("signet_code_constants");
	});

	it("gates GraphIQ code tools when plugin host blocks GraphIQ", async () => {
		const projectDir = join(tempAgentsDir, "project");
		const dbPath = join(projectDir, ".graphiq", "graphiq.db");
		mkdirSync(dirname(dbPath), { recursive: true });
		writeFileSync(dbPath, "");
		updateGraphiqActiveProject(tempAgentsDir, {
			projectPath: projectDir,
			indexedAt: new Date("2026-04-21T00:00:00.000Z"),
		});
		enableGraphiqPluginInRegistry(tempAgentsDir);

		const graphServer = await createMcpServer({
			daemonUrl: "http://localhost:3850",
			version: "0.0.1-test",
			pluginHost: graphiqPolicyHost("blocked"),
		});
		const names = getToolNames(graphServer);
		for (const name of GRAPHIQ_TOOL_NAMES) {
			expect(names).toContain(name);
		}
		const result = await callTool(graphServer, "signet_code_status", {});
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("GraphIQ plugin is blocked");
	});

	it("uses fresh GraphIQ plugin policy when a project is indexed after server construction", async () => {
		const graphServer = await createMcpServer({
			daemonUrl: "http://localhost:3850",
			version: "0.0.1-test",
		});

		const projectDir = join(tempAgentsDir, "project");
		const dbPath = join(projectDir, ".graphiq", "graphiq.db");
		mkdirSync(dirname(dbPath), { recursive: true });
		writeFileSync(dbPath, "");
		updateGraphiqActiveProject(tempAgentsDir, {
			projectPath: projectDir,
			indexedAt: new Date("2026-04-21T00:00:00.000Z"),
		});
		enableGraphiqPluginInRegistry(tempAgentsDir);

		const capturePath = join(tempAgentsDir, "graphiq-args.txt");
		const binDir = join(tempAgentsDir, "bin");
		const graphiqPath = join(binDir, "graphiq");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(graphiqPath, `#!/bin/sh\necho "$@" > ${JSON.stringify(capturePath)}\n`);
		chmodSync(graphiqPath, 0o755);
		process.env.PATH = `${binDir}:${originalPath ?? ""}`;

		const result = await callTool(graphServer, "signet_code_status", {});
		expect(result.isError).toBeUndefined();
		expect(readFileSync(capturePath, "utf-8")).toContain(`status --db ${dbPath}`);
	});

	it("falls back to graphiq state file when plugin registry has no graphiq entry", async () => {
		const projectDir = join(tempAgentsDir, "project");
		const dbPath = join(projectDir, ".graphiq", "graphiq.db");
		mkdirSync(dirname(dbPath), { recursive: true });
		writeFileSync(dbPath, "");
		updateGraphiqActiveProject(tempAgentsDir, {
			projectPath: projectDir,
			indexedAt: new Date("2026-04-21T00:00:00.000Z"),
		});
		const binDir = join(tempAgentsDir, "bin");
		const graphiqPath = join(binDir, "graphiq");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(graphiqPath, "#!/bin/sh\necho graphiq status\n");
		chmodSync(graphiqPath, 0o755);
		process.env.PATH = `${binDir}:${originalPath ?? ""}`;

		const graphServer = await createMcpServer({
			daemonUrl: "http://localhost:3850",
			version: "0.0.1-test",
		});
		const result = await callTool(graphServer, "signet_code_status", {});
		expect(result.isError).toBeUndefined();
	});

	it("refuses to clear the index without explicit confirm", async () => {
		const projectDir = join(tempAgentsDir, "project");
		const dbPath = join(projectDir, ".graphiq", "graphiq.db");
		mkdirSync(dirname(dbPath), { recursive: true });
		writeFileSync(dbPath, "");
		updateGraphiqActiveProject(tempAgentsDir, {
			projectPath: projectDir,
			indexedAt: new Date("2026-04-21T00:00:00.000Z"),
		});
		enableGraphiqPluginInRegistry(tempAgentsDir);

		const capturePath = join(tempAgentsDir, "graphiq-clear-args.txt");
		const binDir = join(tempAgentsDir, "bin");
		const graphiqPath = join(binDir, "graphiq");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(graphiqPath, `#!/bin/sh\necho "$@" > ${JSON.stringify(capturePath)}\n`);
		chmodSync(graphiqPath, 0o755);
		process.env.PATH = `${binDir}:${originalPath ?? ""}`;

		const graphServer = await createMcpServer({
			daemonUrl: "http://localhost:3850",
			version: "0.0.1-test",
		});

		const refused = await callTool(graphServer, "signet_code_clear", {});
		expect(refused.isError).toBe(true);
		expect(refused.content[0]?.text).toContain("refused");
		expect(existsSync(capturePath)).toBe(false);

		const refusedFalse = await callTool(graphServer, "signet_code_clear", { confirm: false });
		expect(refusedFalse.isError).toBe(true);
		expect(existsSync(capturePath)).toBe(false);

		const confirmed = await callTool(graphServer, "signet_code_clear", { confirm: true });
		expect(confirmed.isError).toBeUndefined();
		expect(readFileSync(capturePath, "utf-8")).toContain(`clear --yes --db ${dbPath}`);
	});

	it("bounds GraphIQ code tool numeric inputs before subprocess calls", async () => {
		const projectDir = join(tempAgentsDir, "project");
		const dbPath = join(projectDir, ".graphiq", "graphiq.db");
		mkdirSync(dirname(dbPath), { recursive: true });
		writeFileSync(dbPath, "");
		updateGraphiqActiveProject(tempAgentsDir, {
			projectPath: projectDir,
			indexedAt: new Date("2026-04-21T00:00:00.000Z"),
		});
		enableGraphiqPluginInRegistry(tempAgentsDir);

		const capturePath = join(tempAgentsDir, "graphiq-args.txt");
		const binDir = join(tempAgentsDir, "bin");
		const graphiqPath = join(binDir, "graphiq");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(graphiqPath, `#!/bin/sh\necho "$@" > ${JSON.stringify(capturePath)}\n`);
		chmodSync(graphiqPath, 0o755);
		process.env.PATH = `${binDir}:${originalPath ?? ""}`;

		const graphServer = await createMcpServer({
			daemonUrl: "http://localhost:3850",
			version: "0.0.1-test",
		});

		expect(getToolPropertySchema(graphServer, "signet_code_search", "top")).toMatchObject({
			minValue: 1,
			maxValue: 100,
		});
		expect(getToolPropertySchema(graphServer, "signet_code_blast", "depth")).toMatchObject({
			minValue: 1,
			maxValue: 10,
		});
		expect(getToolPropertySchema(graphServer, "signet_code_constants", "top")).toMatchObject({
			minValue: 1,
			maxValue: 100,
		});

		await callTool(graphServer, "signet_code_search", { query: "GraphIQ", top: 10_000 });
		expect(readFileSync(capturePath, "utf-8")).toContain("search GraphIQ --top 100 --db");

		await callTool(graphServer, "signet_code_blast", { symbol: "installGraphiqPlugin", depth: -25 });
		expect(readFileSync(capturePath, "utf-8")).toContain("blast installGraphiqPlugin --depth 1 --direction both --db");
	});

	it("rejects GraphIQ positional args that would be parsed as CLI options", async () => {
		const projectDir = join(tempAgentsDir, "project");
		const dbPath = join(projectDir, ".graphiq", "graphiq.db");
		mkdirSync(dirname(dbPath), { recursive: true });
		writeFileSync(dbPath, "");
		updateGraphiqActiveProject(tempAgentsDir, {
			projectPath: projectDir,
			indexedAt: new Date("2026-04-21T00:00:00.000Z"),
		});
		enableGraphiqPluginInRegistry(tempAgentsDir);

		const capturePath = join(tempAgentsDir, "graphiq-args.txt");
		const binDir = join(tempAgentsDir, "bin");
		const graphiqPath = join(binDir, "graphiq");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(graphiqPath, `#!/bin/sh\necho "$@" > ${JSON.stringify(capturePath)}\n`);
		chmodSync(graphiqPath, 0o755);
		process.env.PATH = `${binDir}:${originalPath ?? ""}`;

		const graphServer = await createMcpServer({
			daemonUrl: "http://localhost:3850",
			version: "0.0.1-test",
		});

		const search = await callTool(graphServer, "signet_code_search", { query: "--help" });
		const searchFile = await callTool(graphServer, "signet_code_search", { query: "GraphIQ", file: "--db" });
		const context = await callTool(graphServer, "signet_code_context", { symbol: "-v" });
		const blast = await callTool(graphServer, "signet_code_blast", { symbol: "--db", depth: 2 });
		const constants = await callTool(graphServer, "signet_code_constants", { query: "--debug" });

		expect(search.isError).toBe(true);
		expect(searchFile.isError).toBe(true);
		expect(context.isError).toBe(true);
		expect(blast.isError).toBe(true);
		expect(constants.isError).toBe(true);
		expect(existsSync(capturePath)).toBe(false);
	});

	it("registers intuitive knowledge navigation aliases", async () => {
		const cap: { url?: string } = {};
		mockFetch(200, { entity: { name: "Nicholai" }, items: [] }, cap);

		const result = await callTool(server, "knowledge_tree", {
			entity: "Nicholai",
			depth: 2,
			max_aspects: 4,
			max_groups: 5,
			max_claims: 6,
			max_total_claims: 12,
			agent_id: "default",
		});

		expect(cap.url).toBe(
			"http://localhost:3850/api/knowledge/navigation/tree?entity=Nicholai&depth=2&max_aspects=4&max_groups=5&max_claims=6&max_total_claims=12&agent_id=default",
		);
		expect(result.isError).toBeUndefined();
		expect(result.content[0]?.text).toContain("Nicholai");
	});

	it("passes pagination bounds to knowledge claim listing", async () => {
		const cap: { url?: string } = {};
		mockFetch(200, { items: [], limit: 2, offset: 3, hasMore: true }, cap);

		const result = await callTool(server, "knowledge_list_claims", {
			entity: "Nicholai",
			aspect: "food",
			group: "restaurants",
			limit: 2,
			offset: 3,
		});

		expect(cap.url).toBe(
			"http://localhost:3850/api/knowledge/navigation/claims?entity=Nicholai&aspect=food&group=restaurants&limit=2&offset=3",
		);
		expect(result.isError).toBeUndefined();
	});

	it("registers a report-only knowledge hygiene tool", async () => {
		const cap: { url?: string } = {};
		mockFetch(200, { suspiciousEntities: [{ name: "The" }] }, cap);

		const result = await callTool(server, "knowledge_hygiene_report", {
			limit: 3,
			memory_limit: 4,
			agent_id: "default",
		});

		expect(cap.url).toBe("http://localhost:3850/api/knowledge/hygiene?limit=3&memory_limit=4&agent_id=default");
		expect(result.isError).toBeUndefined();
		expect(result.content[0]?.text).toContain("The");
	});

	it("routes cited Dreaming operations through the daemon apply seam", async () => {
		const cap: { url?: string; body?: string } = {};
		mockFetch(200, { ok: true, items: [] }, cap);

		const result = await callTool(server, "apply_ontology_ops", {
			agent_id: "agent-a",
			operations: [
				{
					operation: "create_entity",
					payload: { name: "Aster" },
					evidence: [
						{
							source_ref: "summary:s-1",
							source_kind: "summary",
							source_id: "s-1",
							quote: "Aster is a project.",
						},
					],
				},
			],
		});

		expect(cap.url).toBe("http://localhost:3850/api/dream/operations");
		expect(JSON.parse(cap.body ?? "{}")).toMatchObject({
			agent_id: "agent-a",
			operations: [{ operation: "create_entity" }],
		});
		expect(result.isError).toBeUndefined();
	});

	describe("memory_search", () => {
		it("calls recall endpoint with correct params", async () => {
			const cap: { url?: string; body?: string } = {};
			mockFetch(
				200,
				{
					method: "hybrid",
					results: [
						{
							id: "1",
							content: "test",
							score: 0.9,
							source: "hybrid",
							type: "fact",
							created_at: "2026-04-07T12:00:00.000Z",
						},
						{
							id: "2",
							content: "supporting rationale",
							score: 0.3,
							source: "graph",
							type: "rationale",
							created_at: "2026-04-06T12:00:00.000Z",
							supplementary: true,
						},
					],
					meta: {
						totalReturned: 2,
						hasSupplementary: true,
						noHits: false,
					},
				},
				cap,
			);

			const result = await callTool(server, "memory_search", {
				query: "test query",
				limit: 5,
				keyword_query: "test OR query",
				project: "/tmp/proj",
				type: "fact",
				tags: "release",
				who: "claude-code",
				pinned: true,
				importance_min: 0.7,
				since: "2026-01-01",
				until: "2026-04-01",
				time: {
					start: "2026-05-13T00:00:00.000Z",
					end: "2026-05-14T00:00:00.000Z",
					facets: ["session", "occurred"],
					mode: "timeline",
				},
				score_min: 0.8,
				aggregate: true,
				aggregate_budget: "medium",
				save_aggregate: false,
			});

			expect(cap.url).toBe("http://localhost:3850/api/memory/recall");
			const body = JSON.parse(cap.body ?? "{}");
			expect(body.query).toBe("test query");
			expect(body.keywordQuery).toBe("test OR query");
			expect(body.limit).toBe(5);
			expect(body.project).toBe("/tmp/proj");
			expect(body.type).toBe("fact");
			expect(body.tags).toBe("release");
			expect(body.who).toBe("claude-code");
			expect(body.pinned).toBe(true);
			expect(body.importance_min).toBe(0.7);
			expect(body.since).toBe("2026-01-01");
			expect(body.until).toBe("2026-04-01");
			expect(body.time).toEqual({
				start: "2026-05-13T00:00:00.000Z",
				end: "2026-05-14T00:00:00.000Z",
				facets: ["session", "occurred"],
				mode: "timeline",
			});
			expect(body.expand).toBeUndefined();
			expect(body.aggregate).toBe(true);
			expect(body.aggregateBudget).toBe("medium");
			expect(body.saveAggregate).toBe(false);
			expect(body.minScore).toBe(0.8);
			expect(body.score_min).toBeUndefined();
			expect(result.isError).toBeUndefined();
			expect(result.content[0]?.text).toContain("Found 1 memory (hybrid).");
			expect(result.content[0]?.text).toContain("Primary matches:");
			expect(result.content[0]?.text).not.toContain("Supporting context:");
			expect(result.content[0]?.text).not.toContain("supporting rationale");
			expect(result.content[0]?.text).toContain("id: 1; test (fact, hybrid, 2026-04-07)");
		});

		it("returns error on fetch failure", async () => {
			mockFetch(500, "Internal Server Error");

			const result = await callTool(server, "memory_search", {
				query: "failing query",
			});

			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain("Search failed");
		});

		it("returns a clear no-hit message", async () => {
			mockFetch(200, {
				method: "hybrid",
				results: [],
				meta: {
					totalReturned: 0,
					hasSupplementary: false,
					noHits: true,
				},
			});

			const result = await callTool(server, "memory_search", {
				query: "missing query",
			});

			expect(result.isError).toBeUndefined();
			expect(result.content[0]?.text).toBe("No matching memories found.");
		});

		it("omits the primary section when only supporting context survives score_min filtering", async () => {
			mockFetch(200, {
				method: "hybrid",
				results: [
					{
						id: "1",
						content: "weak primary",
						score: 0.2,
						source: "hybrid",
						type: "fact",
						created_at: "2026-04-07T12:00:00.000Z",
					},
					{
						id: "2",
						content: "strong supporting rationale",
						score: 0.92,
						source: "graph",
						type: "rationale",
						created_at: "2026-04-06T12:00:00.000Z",
						supplementary: true,
					},
				],
				meta: {
					totalReturned: 2,
					hasSupplementary: true,
					noHits: false,
				},
			});

			const result = await callTool(server, "memory_search", {
				query: "supporting only",
				score_min: 0.8,
			});

			expect(result.isError).toBeUndefined();
			expect(result.content[0]?.text).not.toContain("Primary matches:");
			expect(result.content[0]?.text).toContain("Supporting context:");
			expect(result.content[0]?.text).toContain("strong supporting rationale");
		});

		it("preserves legacy min_score as an importance_min compatibility alias", async () => {
			const cap: { body?: string } = {};
			mockFetch(
				200,
				{
					method: "hybrid",
					results: [],
					meta: {
						totalReturned: 0,
						hasSupplementary: false,
						noHits: true,
					},
				},
				cap,
			);

			const result = await callTool(server, "memory_search", {
				query: "legacy threshold",
				min_score: 0.6,
			});

			const body = JSON.parse(cap.body ?? "{}");
			expect(body.importance_min).toBe(0.6);
			expect(result.isError).toBeUndefined();
		});
	});

	describe("signet_recall", () => {
		it("calls the recall endpoint with Signet-specific tool naming", async () => {
			const cap: { url?: string; body?: string } = {};
			mockFetch(
				200,
				{
					method: "hybrid",
					results: [{ id: "sig-1", content: "Signet recall result", score: 0.91, type: "decision" }],
					meta: { totalReturned: 1, hasSupplementary: false, noHits: false },
				},
				cap,
			);

			const result = await callTool(server, "signet_recall", {
				query: "What did Signet decide?",
				session_key: "session-a",
				agent_id: "agent-a",
				include_recalled: true,
			});

			expect(cap.url).toBe("http://localhost:3850/api/memory/recall");
			const body = JSON.parse(cap.body ?? "{}");
			expect(body.query).toBe("What did Signet decide?");
			expect(body.sessionKey).toBe("session-a");
			expect(body.agentId).toBe("agent-a");
			expect(body.includeRecalled).toBe(true);
			expect(result.isError).toBeUndefined();
			expect(result.content[0]?.text).toContain("Signet recall result");
		});

		it("forwards canonical recall context fields through signet_recall", async () => {
			const cap: { body?: string } = {};
			mockFetch(
				200,
				{
					method: "hybrid",
					results: [],
					meta: { totalReturned: 0, hasSupplementary: false, noHits: true },
				},
				cap,
			);

			await callTool(server, "signet_recall", {
				query: "What happened in this session?",
				session_key: "session-b",
				agent_id: "agent-b",
				include_recalled: true,
				scope: "session",
			});

			const body = JSON.parse(cap.body ?? "{}");
			expect(body).toMatchObject({
				query: "What happened in this session?",
				limit: 10,
				sessionKey: "session-b",
				agentId: "agent-b",
				includeRecalled: true,
				scope: "session",
			});
		});
	});

	describe("signet_source_search", () => {
		it("constrains recall to source-backed artifacts", async () => {
			const cap: { url?: string; body?: string } = {};
			mockFetch(
				200,
				{
					method: "hybrid",
					results: [
						{
							id: "source-1",
							content: "Source-backed context",
							score: 0.92,
							source: "source_obsidian",
							type: "source_chunk",
							created_at: "2026-05-24T00:00:00.000Z",
							supplementary: true,
						},
					],
					meta: { totalReturned: 1, hasSupplementary: true, noHits: false },
				},
				cap,
			);

			const result = await callTool(server, "signet_source_search", {
				query: "source-backed context",
				limit: 4,
				session_key: "session-a",
				agent_id: "agent-a",
				include_recalled: true,
			});

			expect(cap.url).toBe("http://localhost:3850/api/memory/recall");
			const body = JSON.parse(cap.body ?? "{}");
			expect(body.query).toBe("source-backed context");
			expect(body.limit).toBe(4);
			expect(body.sessionKey).toBe("session-a");
			expect(body.agentId).toBe("agent-a");
			expect(body.includeRecalled).toBe(true);
			expect(body.recallSurface).toBe("tool_call");
			expect(body.sourceOnly).toBe(true);
			expect(result.isError).toBeUndefined();
			expect(result.content[0]?.text).toContain("Source-backed context");
		});
	});

	describe("session_search", () => {
		it("calls the session transcript search endpoint with lineage hints", async () => {
			const cap: { url?: string; method?: string; body?: string } = {};
			mockFetch(
				200,
				{
					query: "Juniper trunk ports",
					hits: [
						{
							sessionKey: "parent-session",
							project: "/tmp/network",
							updatedAt: "2026-03-25T10:05:00.000Z",
							excerpt: "keep the Juniper EX4300 VLAN audit focused on trunk ports",
							rank: -1.2,
						},
					],
					count: 1,
				},
				cap,
			);

			const result = await callTool(server, "session_search", {
				query: "Juniper trunk ports",
				session_key: "parent-session",
				current_session_key: "child-session",
				agent_id: "research-agent",
				project: "/tmp/network",
				limit: 3,
			});

			expect(cap.url).toBe("http://localhost:3850/api/sessions/search");
			expect(cap.method).toBe("POST");
			const body = JSON.parse(cap.body ?? "{}");
			expect(body).toEqual({
				query: "Juniper trunk ports",
				sessionKey: "parent-session",
				currentSessionKey: "child-session",
				agentId: "research-agent",
				project: "/tmp/network",
				limit: 3,
			});
			expect(result.isError).toBeUndefined();
			expect(result.content[0]?.text).toContain("Juniper EX4300 VLAN audit");
		});
	});

	describe("signet_session_search", () => {
		it("keeps transcript search on the session endpoint", async () => {
			const cap: { url?: string; body?: string } = {};
			mockFetch(200, { hits: [{ excerpt: "transcript-only evidence" }] }, cap);

			const result = await callTool(server, "signet_session_search", {
				query: "transcript evidence",
				current_session_key: "child",
			});

			expect(cap.url).toBe("http://localhost:3850/api/sessions/search");
			expect(JSON.parse(cap.body ?? "{}").currentSessionKey).toBe("child");
			expect(result.content[0]?.text).toContain("transcript-only evidence");
		});
	});

	describe("memory_store", () => {
		it("requires agent-provided prospective hints", () => {
			const schema = getRegisteredTools(server).memory_store.inputSchema as unknown as {
				safeParse: (value: unknown) => { success: boolean };
			};

			expect(schema.safeParse({ content: "Remember this fact" }).success).toBe(false);
			expect(schema.safeParse({ content: "Remember this fact", hints: [] }).success).toBe(false);
			expect(
				schema.safeParse({ content: "Remember this fact", hints: ["What fact should be remembered?"] }).success,
			).toBe(true);
		});

		it("calls remember endpoint", async () => {
			const cap: { body?: string } = {};
			mockFetch(200, { id: "abc-123", deduped: false }, cap);

			const result = await callTool(server, "memory_store", {
				content: "Remember this fact",
				importance: 0.8,
				hints: ["What fact should be remembered?"],
			});

			const body = JSON.parse(cap.body ?? "{}");
			expect(body.content).toBe("Remember this fact");
			expect(body.importance).toBe(0.8);
			expect(result.isError).toBeUndefined();
		});

		it("passes tags as structured request metadata", async () => {
			const cap: { body?: string } = {};
			mockFetch(200, { id: "abc-456" }, cap);

			await callTool(server, "memory_store", {
				content: "tagged memory",
				tags: "foo,bar",
				hints: ["How should tagged memory be found?"],
			});

			const body = JSON.parse(cap.body ?? "{}");
			expect(body.content).toBe("tagged memory");
			expect(body.tags).toBe("foo,bar");
		});

		it("passes pinned through to request body", async () => {
			const cap: { body?: string } = {};
			mockFetch(200, { id: "pin-1", deduped: false }, cap);

			await callTool(server, "memory_store", {
				content: "critical constraint",
				pinned: true,
				hints: ["What critical constraint was pinned?"],
			});

			const body = JSON.parse(cap.body ?? "{}");
			expect(body.pinned).toBe(true);
		});

		it("passes explicit temporal fields through to remember", async () => {
			const cap: { body?: string } = {};
			mockFetch(200, { id: "temporal-1", deduped: false }, cap);

			await callTool(server, "memory_store", {
				content: "We worked on exact date recall",
				hints: ["What did we work on during exact date recall?"],
				occurredAt: "2026-05-13T18:00:00.000Z",
				sourceCreatedAt: "2026-05-13T17:00:00.000Z",
			});

			const body = JSON.parse(cap.body ?? "{}");
			expect(body.occurredAt).toBe("2026-05-13T18:00:00.000Z");
			expect(body.sourceCreatedAt).toBe("2026-05-13T17:00:00.000Z");
		});

		it("passes hints, transcript, and structured graph payloads through to remember", async () => {
			const cap: { body?: string } = {};
			mockFetch(200, { id: "structured-1", hints_written: 2, structured: true }, cap);

			await callTool(server, "memory_store", {
				content: "Nicholai prefers Signet memory tools.",
				hints: ["durable memory preference", "which memory tools should be used"],
				transcript: "user: please use Signet memory tools only",
				structured: {
					entities: [
						{
							source: "Nicholai",
							relationship: "prefers",
							target: "Signet memory tools",
							confidence: 0.95,
						},
					],
					aspects: [
						{
							entityName: "Nicholai",
							aspect: "memory preference",
							attributes: [{ content: "prefers Signet memory tools", confidence: 0.95 }],
						},
					],
					hints: ["Nicholai durable facts"],
				},
			});

			const body = JSON.parse(cap.body ?? "{}");
			expect(body.hints).toEqual(["durable memory preference", "which memory tools should be used"]);
			expect(body.transcript).toBe("user: please use Signet memory tools only");
			expect(body.structured.entities[0].target).toBe("Signet memory tools");
			expect(body.structured.aspects[0].entityName).toBe("Nicholai");
			expect(body.structured.aspects[0].attributes[0].content).toBe("prefers Signet memory tools");
		});

		it("normalizes legacy structured aspect tuples before forwarding to remember", async () => {
			const cap: { body?: string } = {};
			mockFetch(200, { id: "legacy-structured-1", structured: true }, cap);

			await callTool(server, "memory_store", {
				content: "Legacy structured tuple.",
				hints: ["What legacy structured tuple was stored?"],
				structured: {
					aspects: [
						{
							entity: "Nicholai",
							aspect: "memory preference",
							value: "prefers Signet memory tools",
							confidence: 0.9,
						},
					],
				},
			});

			const body = JSON.parse(cap.body ?? "{}");
			expect(body.structured.aspects).toEqual([
				{
					entityName: "Nicholai",
					aspect: "memory preference",
					attributes: [{ content: "prefers Signet memory tools", confidence: 0.9 }],
				},
			]);
		});
	});

	describe("signet_save_note", () => {
		it("routes explicit Codex notes through the daemon mutation boundary", async () => {
			const cap: { url?: string; method?: string; body?: string } = {};
			mockFetch(
				200,
				{
					ok: true,
					path: "/tmp/.codex/memories/extensions/ad_hoc/notes/2026-05-24-bridge-note.md",
				},
				cap,
			);

			const result = await callTool(server, "signet_save_note", {
				title: "Bridge Note",
				content: "Codex should ingest this explicit Signet note.",
				tags: "codex,signet",
			});

			expect(cap.url).toBe("http://localhost:3850/api/memory/codex-native-note");
			expect(cap.method).toBe("POST");
			const body = JSON.parse(cap.body ?? "{}");
			expect(body).toEqual({
				title: "Bridge Note",
				content: "Codex should ingest this explicit Signet note.",
				tags: "codex,signet",
			});
			expect(result.isError).toBeUndefined();
			expect(result.content[0]?.text).toContain("extensions/ad_hoc/notes");
		});
	});

	describe("memory_get", () => {
		it("calls GET with correct id", async () => {
			const cap: { url?: string } = {};
			mockFetch(200, { id: "abc", content: "hello" }, cap);

			const result = await callTool(server, "memory_get", { id: "abc" });
			expect(cap.url).toBe("http://localhost:3850/api/memory/abc");
			expect(result.isError).toBeUndefined();
		});
	});

	describe("memory_list", () => {
		it("passes query params correctly", async () => {
			const cap: { url?: string } = {};
			mockFetch(200, { memories: [], total: 0 }, cap);

			await callTool(server, "memory_list", {
				limit: 10,
				type: "fact",
				author: "usr_alice",
				team: "grp_review",
				classification: "cls_hr",
			});
			expect(cap.url).toContain("limit=10");
			expect(cap.url).toContain("type=fact");
			expect(cap.url).toContain("author=usr_alice");
			expect(cap.url).toContain("team=grp_review");
			expect(cap.url).toContain("classification=cls_hr");
		});
	});

	describe("memory_modify", () => {
		it("calls PATCH with correct body", async () => {
			const cap: { method?: string; body?: string } = {};
			mockFetch(200, { status: "updated" }, cap);

			await callTool(server, "memory_modify", {
				id: "abc",
				content: "updated content",
				reason: "fixing typo",
			});

			expect(cap.method).toBe("PATCH");
			const body = JSON.parse(cap.body ?? "{}");
			expect(body.content).toBe("updated content");
			expect(body.reason).toBe("fixing typo");
		});

		it("passes pinned through to PATCH body", async () => {
			const cap: { method?: string; body?: string } = {};
			mockFetch(200, { status: "updated" }, cap);

			await callTool(server, "memory_modify", {
				id: "abc",
				pinned: true,
				reason: "promoting to pinned",
			});

			expect(cap.method).toBe("PATCH");
			const body = JSON.parse(cap.body ?? "{}");
			expect(body.pinned).toBe(true);
		});
	});

	describe("memory_forget", () => {
		it("calls DELETE with reason in body", async () => {
			const cap: { method?: string; body?: string } = {};
			mockFetch(200, { status: "forgotten" }, cap);

			await callTool(server, "memory_forget", {
				id: "abc",
				reason: "no longer relevant",
			});

			expect(cap.method).toBe("DELETE");
			const body = JSON.parse(cap.body ?? "{}");
			expect(body.reason).toBe("no longer relevant");
		});

		it("returns error on 503 (mutations frozen)", async () => {
			mockFetch(503, { error: "Mutations are frozen" });

			const result = await callTool(server, "memory_forget", {
				id: "abc",
				reason: "test",
			});

			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain("Forget failed");
		});
	});

	describe("memory_recover", () => {
		it("uses the scoped recover owner route", async () => {
			const cap: { url?: string; method?: string; body?: string } = {};
			mockFetch(200, { status: "recovered" }, cap);
			const result = await callTool(server, "memory_recover", { id: "hr/id", reason: "restore", agent_id: "hr-agent" });
			expect(result.isError).not.toBe(true);
			expect(cap.url).toContain("/api/memory/hr%2Fid/recover?agentId=hr-agent");
			expect(cap.method).toBe("POST");
			expect(JSON.parse(cap.body ?? "{}")).toEqual({ reason: "restore" });
		});
	});

	describe("memory_feedback", () => {
		it("posts ratings with optional path and reward payload", async () => {
			const cap: { method?: string; body?: string } = {};
			mockFetch(200, { ok: true, recorded: 2 }, cap);

			await callTool(server, "memory_feedback", {
				session_key: "sess-1",
				agent_id: "default",
				ratings: { mem1: 1, mem2: -0.5 },
				paths: {
					mem1: {
						entity_ids: ["ent-a", "ent-b"],
						aspect_ids: ["asp-a"],
						dependency_ids: ["dep-a"],
					},
				},
				rewards: {
					mem1: {
						forward_citation: 1,
						update_after_retrieval: 0.5,
						downstream_creation: 0,
						dead_end: 0,
					},
				},
			});

			expect(cap.method).toBe("POST");
			const body = JSON.parse(cap.body ?? "{}");
			expect(body.sessionKey).toBe("sess-1");
			expect(body.agentId).toBe("default");
			expect(body.feedback.mem1).toBe(1);
			expect(body.paths.mem1.entity_ids[0]).toBe("ent-a");
			expect(body.rewards.mem1.forward_citation).toBe(1);
		});
	});

	describe("cross-agent tools", () => {
		it("agent_peers omits agent_id by default so auth scope can supply it", async () => {
			const cap: { url?: string } = {};
			mockFetch(200, { sessions: [], count: 0 }, cap);

			await callTool(server, "agent_peers", {});
			expect(cap.url).toContain("/api/cross-agent/presence?");
			expect(cap.url).not.toContain("agent_id=");
			expect(cap.url).toContain("include_self=false");
		});

		it("agent_context_update posts only the supplied context fields to canonical presence", async () => {
			const cap: { url?: string; method?: string; body?: string } = {};
			mockFetch(200, { presence: { agentId: "a", harness: "pi", context: { task: "t" } } }, cap);

			await callTool(server, "agent_context_update", {
				session_key: "s-1",
				task: "train",
				resources: [],
				modified_files: ["a.ts"],
			});
			expect(cap.method).toBe("POST");
			expect(cap.url).toContain("/api/cross-agent/presence");
			expect(JSON.parse(cap.body ?? "{}")).toEqual({
				sessionKey: "s-1",
				context: { task: "train", resources: [], modifiedFiles: ["a.ts"] },
			});
		});

		it("agent_session_inspect encodes the target key and bounds the request", async () => {
			const cap: { url?: string; method?: string } = {};
			mockFetch(200, { presence: {}, recentMessages: [], truncated: false }, cap);

			await callTool(server, "agent_session_inspect", {
				session_key: "a/b:c",
				session_agent_id: "beta",
				caller_session_key: "me",
				max_messages: 2,
			});
			expect(cap.method ?? "GET").toBe("GET");
			expect(cap.url).toContain("/api/cross-agent/sessions/a%2Fb%3Ac/context?");
			expect(cap.url).toContain("target_agent_id=beta");
			expect(cap.url).toContain("caller_session_key=me");
			expect(cap.url).toContain("max_messages=2");
			expect(cap.url).not.toContain("agent_id=beta&agent_id");

			const registered = (
				server as unknown as { _registeredTools: Record<string, { description?: string; inputSchema: unknown }> }
			)._registeredTools;
			expect(registered.agent_session_inspect?.description).toContain("untrusted");
			expect(registered.agent_context_update?.description).toContain("untrusted");
		});

		it("agent tools advertise bounded inputs and reject out-of-range values over a real MCP transport", async () => {
			const cap: { url?: string } = {};
			mockFetch(200, { presence: {} }, cap);
			const [ct, st] = InMemoryTransport.createLinkedPair();
			const client = new Client({ name: "test-client", version: "0.0.1" });
			await server.connect(st);
			await client.connect(ct);

			const { tools } = await client.listTools();
			const inspect = tools.find((tool) => tool.name === "agent_session_inspect");
			expect(inspect).toBeDefined();
			const props = inspect?.inputSchema.properties as Record<string, { maximum?: number }> | undefined;
			expect(props?.max_messages?.maximum).toBe(5);

			const tooMany = await client
				.callTool({ name: "agent_session_inspect", arguments: { session_key: "x", max_messages: 6 } })
				.catch(() => ({ isError: true }));
			expect(tooMany.isError).toBe(true);
			expect(cap.url).toBeUndefined();

			const tooLong = await client
				.callTool({ name: "agent_context_update", arguments: { session_key: "x", task: "t".repeat(501) } })
				.catch(() => ({ isError: true }));
			expect(tooLong.isError).toBe(true);
			expect(cap.url).toBeUndefined();

			const ok = await client.callTool({ name: "agent_context_update", arguments: { session_key: "x", task: "ok" } });
			expect(ok.isError).toBeFalsy();
			expect(cap.url).toContain("/api/cross-agent/presence");
		});

		it("agent_message_send posts message payload", async () => {
			const cap: { method?: string; body?: string } = {};
			mockFetch(200, { message: { id: "m1" } }, cap);

			await callTool(server, "agent_message_send", {
				from_agent_id: "alpha",
				to_agent_id: "beta",
				type: "assist_request",
				content: "Can you review this approach?",
			});

			expect(cap.method).toBe("POST");
			const body = JSON.parse(cap.body ?? "{}");
			expect(body.fromAgentId).toBe("alpha");
			expect(body.toAgentId).toBe("beta");
			expect(body.type).toBe("assist_request");
			expect(body.content).toContain("review this approach");
		});

		it("agent_message_send maps ACP fields when via=acp", async () => {
			const cap: { method?: string; body?: string } = {};
			mockFetch(200, { message: { id: "m-acp" } }, cap);

			await callTool(server, "agent_message_send", {
				from_agent_id: "alpha",
				content: "Can you sanity-check this release?",
				via: "acp",
				acp_base_url: "https://acp.example.com",
				acp_target_agent_name: "peer-helper",
				acp_timeout_ms: 7000,
			});

			expect(cap.method).toBe("POST");
			const body = JSON.parse(cap.body ?? "{}");
			expect(body.via).toBe("acp");
			expect(body.acp.baseUrl).toBe("https://acp.example.com");
			expect(body.acp.targetAgentName).toBe("peer-helper");
			expect(body.acp.timeoutMs).toBe(7000);
		});

		it("agent_message_retry posts the scoped retry", async () => {
			const cap: { url?: string; method?: string; body?: string } = {};
			mockFetch(200, { message: { deliveryState: "delivered" } }, cap);

			await callTool(server, "agent_message_retry", {
				message_id: "msg-1",
				agent_id: "alpha",
			});

			expect(cap.method).toBe("POST");
			expect(cap.url).toContain("/api/cross-agent/messages/msg-1/retry");
			expect(JSON.parse(cap.body ?? "{}")).toEqual({ agentId: "alpha" });
		});

		it("agent_message_inbox calls messages endpoint", async () => {
			const cap: { url?: string } = {};
			mockFetch(200, { items: [], count: 0 }, cap);

			await callTool(server, "agent_message_inbox", {
				agent_id: "beta",
				limit: 25,
			});

			expect(cap.url).toContain("/api/cross-agent/messages?");
			expect(cap.url).toContain("agent_id=beta");
			expect(cap.url).toContain("limit=25");
		});

		it("agent_message_inbox omits agent_id by default so auth scope can supply it", async () => {
			const cap: { url?: string } = {};
			mockFetch(200, { items: [], count: 0 }, cap);

			await callTool(server, "agent_message_inbox", {});

			expect(cap.url).toContain("/api/cross-agent/messages?");
			expect(cap.url).not.toContain("agent_id=");
		});

		it("agent_message_ack posts the scoped acknowledgement", async () => {
			const cap: { url?: string; method?: string; body?: string } = {};
			mockFetch(200, { messageId: "msg-1", acknowledgedAt: "2026-08-08T00:00:00.000Z" }, cap);

			await callTool(server, "agent_message_ack", {
				message_id: "msg-1",
				agent_id: "beta",
				session_key: "session-beta",
			});

			expect(cap.method).toBe("POST");
			expect(cap.url).toContain("/api/cross-agent/messages/msg-1/ack");
			expect(JSON.parse(cap.body ?? "{}")).toEqual({
				agentId: "beta",
				sessionKey: "session-beta",
			});
		});
	});

	describe("message board tools", () => {
		function recordFetches(data: unknown = { ok: true }): Array<{ url: string; method: string; body?: string }> {
			const calls: Array<{ url: string; method: string; body?: string }> = [];
			globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
				calls.push({
					url: typeof input === "string" ? input : input.toString(),
					method: init?.method ?? "GET",
					body: init?.body as string | undefined,
				});
				return new Response(JSON.stringify(data), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}) as unknown as typeof fetch;
			return calls;
		}

		it("board_post starts a thread without thread_id and replies with thread_id", async () => {
			const calls = recordFetches();
			await callTool(server, "board_post", {
				topic: "release",
				title: "Checklist",
				body: "What is left?",
				tags: ["blocking"],
				session_key: "s1",
				harness: "claude-code",
			});
			await callTool(server, "board_post", { thread_id: "t 1", body: "Docs.", reply_to_post_id: "p1" });

			expect(calls[0]?.method).toBe("POST");
			expect(calls[0]?.url).toContain("/api/board/threads");
			expect(JSON.parse(calls[0]?.body ?? "{}")).toMatchObject({
				topic: "release",
				title: "Checklist",
				tags: ["blocking"],
				sessionKey: "s1",
				harness: "claude-code",
			});
			expect(calls[1]?.url).toContain("/api/board/threads/t%201/posts");
			expect(JSON.parse(calls[1]?.body ?? "{}")).toMatchObject({ body: "Docs.", replyToPostId: "p1" });
		});

		it("board_read fetches the thread and marks it read", async () => {
			const calls = recordFetches({ posts: [{ id: "p3" }], readThroughPostId: "p3" });
			await callTool(server, "board_read", { thread_id: "t1", agent_id: "beta" });
			expect(calls.map((call) => [call.method, new URL(call.url).pathname])).toEqual([
				["GET", "/api/board/threads/t1"],
				["POST", "/api/board/threads/t1/read"],
			]);
			expect(calls[0]?.url).toContain("agent_id=beta");
			expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({ agentId: "beta", throughPostId: "p3" });
		});

		it("board_read does not mark read for an offset page", async () => {
			const calls = recordFetches();
			await callTool(server, "board_read", { thread_id: "t1", agent_id: "beta", offset: 5 });
			expect(calls.map((call) => call.method)).toEqual(["GET"]);
		});

		it("board_update patches thread state", async () => {
			const calls = recordFetches();
			await callTool(server, "board_update", { thread_id: "t1", status: "resolved", pinned: true });
			expect(calls[0]?.method).toBe("PATCH");
			expect(JSON.parse(calls[0]?.body ?? "{}")).toMatchObject({ status: "resolved", pinned: true });
		});
	});

	describe("schema compatibility", () => {
		it("no tool schema emits propertyNames (OpenAI compat)", async () => {
			const [ct, st] = InMemoryTransport.createLinkedPair();
			const client = new Client({ name: "test-client", version: "0.0.1" });
			await server.connect(st);
			await client.connect(ct);

			const { tools } = await client.listTools();
			for (const tool of tools) {
				const schema = JSON.stringify(tool.inputSchema);
				expect(schema, `tool '${tool.name}' schema contains 'propertyNames' — rejected by OpenAI`).not.toContain(
					"propertyNames",
				);
			}
		});
	});
});
