import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Glob } from "bun";
import ts from "typescript";

const sourceRoot = join(import.meta.dir, "..", "..");
const methods = new Set(["get", "post", "put", "patch", "delete", "all"]);
const captureRetry = "POST /api/hooks/transcript-capture/:jobId/retry-dead";
const sessionInput =
	/\b(?:sessionKey|session_key|sessionId|session_id|caller_session_key|fromSessionKey|toSessionKey)\b|x-signet-session-(?:key|id)|\/:sessionKey\b|\/api\/sessions\/:key/;
const validators = new Set([
	"validateSessionControl",
	"authorizeSessionRead",
	"readableSessionPresence",
	"resolveRouteReadScope",
]);

const exempt: Readonly<Record<string, string>> = {
	"POST /api/inference/oauth/login/:id": "OAuth provider login session, not a Signet session",
	"POST /api/inference/oauth/complete": "OAuth provider login session, not a Signet session",
	"GET /api/sources/imports/export/transcripts": "export reads through the transcript import owner's scope",
	"POST /api/knowledge/expand/session": "expands knowledge from the caller's read scope, not a stored session",
	"GET /api/telemetry/memory-search": "telemetry filter scoped by the caller's agent",
	"GET /api/telemetry/memory-search/export": "telemetry filter scoped by the caller's agent",
};

interface Registration {
	readonly signature: string;
	readonly file: string;
	readonly body: string;
}

function calledNames(node: ts.Node): Set<string> {
	const names = new Set<string>();
	const visit = (child: ts.Node): void => {
		if (ts.isCallExpression(child)) {
			const callee = child.expression;
			if (ts.isIdentifier(callee)) names.add(callee.text);
			else if (ts.isPropertyAccessExpression(callee)) names.add(callee.name.text);
		}
		ts.forEachChild(child, visit);
	};
	visit(node);
	return names;
}

async function sessionRoutes(): Promise<{
	readonly routes: readonly Registration[];
	readonly authorized: Set<string>;
}> {
	const routes: Registration[] = [];
	const authorized = new Set<string>();
	for await (const file of new Glob("**/*.ts").scan({ cwd: sourceRoot })) {
		if (file.includes(".test.") || file.split("/").includes("__tests__")) continue;
		const text = await readFile(join(sourceRoot, file), "utf8");
		const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
		const helpers = new Map<string, Set<string>>();
		const visit = (node: ts.Node): void => {
			if (ts.isFunctionDeclaration(node) && node.name && node.body) helpers.set(node.name.text, calledNames(node.body));
			if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
				const arg = node.arguments[0];
				if (
					methods.has(node.expression.name.text) &&
					arg &&
					ts.isStringLiteralLike(arg) &&
					arg.text.startsWith("/api/")
				) {
					const body = node.getText(source);
					if (sessionInput.test(body))
						routes.push({ signature: `${node.expression.name.text.toUpperCase()} ${arg.text}`, file, body });
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
		for (const route of routes.filter((entry) => entry.file === file)) {
			const handler = ts.createSourceFile("handler.ts", route.body, ts.ScriptTarget.Latest, true);
			const names = calledNames(handler);
			const viaHelper = [...names].some((name) => [...(helpers.get(name) ?? [])].some((call) => validators.has(call)));
			const ownedJobScope =
				route.signature === captureRetry &&
				["requirePermission", "isolationPrincipal", "retryDeadCaptureJob"].every((name) => names.has(name));
			if ([...names].some((name) => validators.has(name)) || viaHelper || ownedJobScope)
				authorized.add(route.signature);
		}
	}
	return { routes, authorized };
}

describe("session-addressed route inventory", () => {
	it("routes every session-addressed handler through the stored-session validator", async () => {
		const { routes, authorized } = await sessionRoutes();
		const missing = routes
			.filter((route) => !authorized.has(route.signature) && !(route.signature in exempt))
			.map((route) => `${route.file} ${route.signature}`);
		expect(missing).toEqual([]);
		expect(routes.length).toBeGreaterThan(30);
	});

	it("keeps every exemption current and necessary", async () => {
		const { routes, authorized } = await sessionRoutes();
		const signatures = new Set(routes.map((route) => route.signature));
		const stale = Object.keys(exempt).filter((signature) => !signatures.has(signature) || authorized.has(signature));
		expect(stale).toEqual([]);
	});

	it("leaves no presence-only session validator behind", async () => {
		const offenders: string[] = [];
		for await (const file of new Glob("**/*.ts").scan({ cwd: sourceRoot })) {
			if (file.includes(".test.")) continue;
			const text = await readFile(join(sourceRoot, file), "utf8");
			if (/\bvalidateSessionAgentBinding\b|\bgetAgentPresenceForSession\(/.test(text)) offenders.push(file);
		}
		expect(offenders).toEqual([]);
	});
});
