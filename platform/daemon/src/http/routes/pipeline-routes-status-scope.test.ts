import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import type { DreamingWorkerHandle } from "../../dreaming/passes/worker";

const previousSignetPath = process.env.SIGNET_PATH;
let agentsDir: string;
let appFactory: typeof import("hono").Hono;
let registerPipelineRoutes: typeof import("./pipeline-routes").registerPipelineRoutes;
let createIdentityMiddleware: typeof import("../../auth/identity-middleware").createIdentityMiddleware;
let createToken: typeof import("../../auth").createToken;
let setDreamingWorker: typeof import("../../workers/index").setDreamingWorker;
let closeDbAccessor: typeof import("../../db/owner/accessor").closeDbAccessor;
let state: typeof import("./state.js");

const scanFailures = [{ agentId: "foreign-scan-agent", failedAt: "2026-12-21T00:00:00.000Z" }];

async function makeApp(mode: "local" | "team"): Promise<Hono> {
	writeFileSync(join(agentsDir, "agent.yaml"), `embedding:\n  provider: none\nauth:\n  mode: ${mode}\n`);
	state.reloadAuthState(agentsDir);
	const app = new appFactory();
	app.use("*", createIdentityMiddleware(state.authConfig, state.authSecret));
	registerPipelineRoutes(app);
	return app;
}

beforeAll(async () => {
	agentsDir = mkdtempSync(join(tmpdir(), "signet-status-scope-"));
	mkdirSync(join(agentsDir, "memory"), { recursive: true });
	mkdirSync(join(agentsDir, ".daemon"), { recursive: true });
	writeFileSync(join(agentsDir, ".daemon", "auth-secret"), "test-secret-key-32-bytes-min!!!!");
	process.env.SIGNET_PATH = agentsDir;
	appFactory = (await import("hono")).Hono;
	({ registerPipelineRoutes } = await import("./pipeline-routes"));
	({ createIdentityMiddleware } = await import("../../auth/identity-middleware"));
	({ createToken } = await import("../../auth"));
	({ setDreamingWorker } = await import("../../workers/index"));
	({ closeDbAccessor } = await import("../../db/owner/accessor"));
	state = await import("./state.js");
	await initTestDbAccessor(join(agentsDir, "memory", "memories.db"));
	setDreamingWorker({
		running: false,
		scheduler: { status: "idle", reason: null, checkedAt: null, scanFailures },
	} as unknown as DreamingWorkerHandle);
});

afterAll(async () => {
	setDreamingWorker(null);
	await closeDbAccessor();
	rmSync(agentsDir, { recursive: true, force: true });
	if (previousSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousSignetPath;
});

describe("Dreaming scheduler status visibility", () => {
	it("omits scan failures from /api/status for an agent-scoped token", async () => {
		const app = await makeApp("team");
		if (!state.authSecret) throw new Error("expected auth secret");
		const token = createToken(
			state.authSecret,
			{ sub: "status-scope", role: "agent", scope: { agent: "default" } },
			60,
		);
		const response = await app.request("http://localhost/api/status", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).not.toContain("foreign-scan-agent");
		expect(JSON.parse(text).pipeline.dreaming).toEqual({ status: "idle", reason: null, checkedAt: null });
	});

	it("keeps scan failures for the local operator", async () => {
		const app = await makeApp("local");
		const response = await app.request("http://localhost/api/status");
		expect(response.status).toBe(200);
		expect((await response.json()).pipeline.dreaming).toEqual({
			status: "idle",
			reason: null,
			checkedAt: null,
			scanFailures,
		});
	});
});
