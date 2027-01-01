import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import ts from "typescript";
import { SignetClient } from "../../../../../libs/sdk/src/index";
import { reservePort } from "../../../../../tests/support/reserve-port";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { localPrincipal } from "../../auth/principal";
import { closeDbAccessor } from "../../db/owner/accessor";
import { registerHooksRoutes } from "./hooks-routes";
import { registerKnowledgeRoutes } from "./knowledge-routes";
import { registerTelemetryRoutes } from "./telemetry-routes";

const previousPath = process.env.SIGNET_PATH;
const sdk = resolve(import.meta.dir, "../../../../../libs/sdk/src/index");
let dir = "";
let client: SignetClient;
let server: ReturnType<typeof Bun.serve> | undefined;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "signet-sdk-responses-"));
	process.env.SIGNET_PATH = dir;
	await initTestDbAccessor(join(dir, "memory.db"), { agentsDir: dir });
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("principal", localPrincipal());
		c.set("author", { userId: null, credential: "local" });
		await next();
	});
	registerHooksRoutes(app);
	registerKnowledgeRoutes(app);
	registerTelemetryRoutes(app);
	const port = await reservePort();
	server = Bun.serve({ port, hostname: "127.0.0.1", fetch: app.fetch });
	client = new SignetClient({ daemonUrl: `http://127.0.0.1:${port}` });
});

afterEach(async () => {
	await server?.stop(true);
	await closeDbAccessor();
	if (previousPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousPath;
	rmSync(dir, { recursive: true, force: true });
});

function typeErrors(answers: Readonly<Record<string, unknown>>): readonly string[] {
	const file = join(dir, "answers.ts");
	const lines = Object.entries(answers).map(
		([method, answer]) =>
			`export const ${method}: Awaited<ReturnType<SignetClient["${method}"]>> = ${JSON.stringify(answer)};`,
	);
	writeFileSync(file, [`import type { SignetClient } from ${JSON.stringify(sdk)};`, ...lines, ""].join("\n"));
	const program = ts.createProgram([file], {
		strict: true,
		noEmit: true,
		skipLibCheck: true,
		types: [],
		target: ts.ScriptTarget.ESNext,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
	});
	return program
		.getSemanticDiagnostics(program.getSourceFile(file))
		.map((item) => ts.flattenDiagnosticMessageText(item.messageText, " "));
}

test("an empty memory search telemetry export is an empty string", async () => {
	expect(await client.exportMemorySearchTelemetry()).toBe("");
});

test("synthesis and entity health types describe what the daemon answers", async () => {
	const getSynthesisConfig = await client.getSynthesisConfig();
	const requestSynthesis = await client.requestSynthesis();
	const getEntityHealth = await client.getEntityHealth();
	expect(typeErrors({ getSynthesisConfig, requestSynthesis, getEntityHealth })).toEqual([]);
	expect(getEntityHealth).toEqual([]);
}, 60_000);
