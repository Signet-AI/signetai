import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import {
	AuthRateLimiter,
	createAuthMiddleware,
	createToken,
	parseAuthConfig,
	requirePermission,
	requireRateLimit,
} from "../../auth";
import { setSecretKeyringForTests } from "@signet/core";
import { getOrCreateInferenceRouter, resetInferenceRouterForTests } from "./router";
import { storeOAuthCredentials } from "../providers/oauth";
import { invalidateSecretsCache } from "../../secrets/secrets";
import { mountInferenceRoutes } from "../../http/routes/inference";
import type {
	TelemetryCollector,
	TelemetryEvent,
	TelemetryEventType,
	TelemetryProperties,
} from "../../telemetry/usage/telemetry";

let app: Hono;
let dir = "";
let prev: string | undefined;
let auth = "";

function writeRoutingFixture(root: string): void {
	mkdirSync(join(root, "memory"), { recursive: true });
	writeFileSync(
		join(root, "agent.yaml"),
		`inference:
  defaultPolicy: auto
  targets:
    remote:
      executor: openrouter
      endpoint: https://openrouter.ai/api/v1
      models:
        sonnet:
          model: anthropic/claude-sonnet-4.6
          reasoning: medium
          toolUse: true
          streaming: true
    local:
      executor: ollama
      endpoint: http://127.0.0.1:11434
      models:
        gemma:
          model: gemma4
          reasoning: medium
          streaming: true
  policies:
    auto:
      mode: automatic
      defaultTargets:
        - remote/sonnet
        - local/gemma
  taskClasses:
    casual_chat:
      preferredTargets:
        - local/gemma
  agents:
    rose:
      defaultPolicy: auto
      roster:
        - local/gemma
  workloads:
    interactive:
      policy: auto
      taskClass: casual_chat
    aggregateRecall:
      target: local/gemma
`,
	);
}

function writeStreamingRoutingFixture(root: string, endpoint: string): void {
	mkdirSync(join(root, "memory"), { recursive: true });
	writeFileSync(
		join(root, "agent.yaml"),
		`inference:
  defaultPolicy: auto
  targets:
    fake:
      executor: openai-compatible
      endpoint: ${endpoint}
      models:
        stream:
          model: fake-stream
          reasoning: medium
          streaming: true
  policies:
    auto:
      mode: automatic
      defaultTargets:
        - fake/stream
  workloads:
    interactive:
      policy: auto
`,
	);
}

function writeAcpxInferenceFixture(root: string): { readonly argsPath: string; readonly promptPath: string } {
	mkdirSync(join(root, "memory"), { recursive: true });
	const bin = join(root, "fake-acpx.sh");
	const argsPath = join(root, "acpx-args.txt");
	const promptPath = join(root, "acpx-prompt.txt");
	writeFileSync(
		bin,
		`#!/usr/bin/env bash
printf '%s\n' "$@" > ${JSON.stringify(argsPath)}
cat > ${JSON.stringify(promptPath)}
printf 'acpx:%s\n' "$(cat ${JSON.stringify(promptPath)})"
`,
	);
	chmodSync(bin, 0o755);
	writeFileSync(
		join(root, "agent.yaml"),
		`inference:
  defaultPolicy: background-acpx
  targets:
    background-acpx:
      executor: acpx
      acpx:
        agent: codex
        bin: ${bin}
        permissions: deny-all
        hooks: disabled
        terminal: false
      models:
        default:
          model: gpt-5.4-mini
          reasoning: medium
          toolUse: true
  policies:
    background-acpx:
      mode: strict
      defaultTargets:
        - background-acpx/default
  workloads:
    default:
      policy: background-acpx
`,
	);
	return { argsPath, promptPath };
}

function writeAcpxInferenceFixtureWithoutHooks(root: string): {
	readonly promptPath: string;
	readonly hooksPath: string;
} {
	mkdirSync(join(root, "memory"), { recursive: true });
	const bin = join(root, "fake-acpx.sh");
	const promptPath = join(root, "acpx-prompt.txt");
	const hooksPath = join(root, "acpx-hooks.txt");
	writeFileSync(
		bin,
		`#!/usr/bin/env bash
cat > ${JSON.stringify(promptPath)}
printf '%s' "\${SIGNET_NO_HOOKS:-}" > ${JSON.stringify(hooksPath)}
printf 'acpx:%s\n' "$(cat ${JSON.stringify(promptPath)})"
	`,
	);
	chmodSync(bin, 0o755);
	writeFileSync(
		join(root, "agent.yaml"),
		`inference:
  defaultPolicy: background-acpx
  targets:
    background-acpx:
      executor: acpx
      acpx:
        agent: codex
        bin: ${bin}
      models:
        default:
          model: gpt-5.4-mini
  policies:
    background-acpx:
      mode: strict
      defaultTargets:
        - background-acpx/default
  workloads:
    default:
      policy: background-acpx
	`,
	);
	return { promptPath, hooksPath };
}

function writeAccountFallbackRoutingFixture(
	root: string,
	endpoints: {
		readonly primary: string;
		readonly secondary: string;
		readonly backup: string;
	},
): void {
	mkdirSync(join(root, "memory"), { recursive: true });
	writeFileSync(
		join(root, "agent.yaml"),
		`inference:
  defaultPolicy: auto
  accounts:
    shared:
      kind: api
      providerFamily: openai-compatible
      label: Shared account
    backup:
      kind: api
      providerFamily: openai-compatible
      label: Backup account
  targets:
    primary:
      executor: openai-compatible
      account: shared
      endpoint: ${endpoints.primary}
      models:
        fast:
          model: primary-fast
          reasoning: medium
          streaming: true
    secondary:
      executor: openai-compatible
      account: shared
      endpoint: ${endpoints.secondary}
      models:
        deep:
          model: secondary-deep
          reasoning: medium
          streaming: true
    backup:
      executor: openai-compatible
      account: backup
      endpoint: ${endpoints.backup}
      models:
        safe:
          model: backup-safe
          reasoning: medium
          streaming: true
  policies:
    auto:
      mode: automatic
      defaultTargets:
        - primary/fast
        - secondary/deep
        - backup/safe
      fallbackTargets:
        - secondary/deep
        - backup/safe
  workloads:
    interactive:
      policy: auto
`,
	);
}

function containsSecretLeak(value: string): boolean {
	return [
		"super secret prompt",
		"sk-test-123456",
		"sess-raw-123",
		"Bearer top-secret-token",
		'"prompt":"super secret prompt"',
	].some((needle) => value.includes(needle));
}

interface FakeOpenAiServer {
	readonly url: string;
	stop(): void;
}

function startFakeOpenAiServer(
	mode:
		| "success"
		| "slow_success"
		| "slow_stream"
		| "error"
		| "rate_limit"
		| "payment_required"
		| "unauthorized"
		| "secret_error",
): FakeOpenAiServer {
	const server = Bun.serve({
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			if (url.pathname.endsWith("/models")) {
				return Response.json({
					object: "list",
					data: [{ id: "fake-stream", object: "model" }],
				});
			}

			if (url.pathname.endsWith("/chat/completions")) {
				return req.json().then(async (body: unknown) => {
					const payload = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
					if (mode === "rate_limit") {
						return new Response("rate limited", { status: 429 });
					}
					if (mode === "payment_required") {
						return new Response("insufficient credits", { status: 402 });
					}
					if (mode === "unauthorized") {
						return new Response("unauthorized", { status: 401 });
					}
					if (mode === "secret_error") {
						return new Response(
							'{"prompt":"super secret prompt","content":"super secret prompt","api_key":"sk-test-123456","sessionRef":"sess-raw-123","authorization":"Bearer top-secret-token"}',
							{ status: 401 },
						);
					}
					if (mode === "slow_success" && payload.stream !== true) {
						await new Promise((resolve) => setTimeout(resolve, 100));
					}
					if (payload.stream === true) {
						const encoder = new TextEncoder();
						const stream = new ReadableStream<Uint8Array>({
							start(controller) {
								let closed = false;
								const safeClose = () => {
									if (closed) return;
									closed = true;
									controller.close();
								};
								const safeEnqueue = (text: string) => {
									if (closed) return;
									try {
										controller.enqueue(encoder.encode(text));
									} catch {
										closed = true;
									}
								};
								safeEnqueue(
									`data: ${JSON.stringify({
										id: "fake-stream",
										object: "chat.completion.chunk",
										choices: [{ index: 0, delta: { content: "hel" }, finish_reason: null }],
									})}\n\n`,
								);
								setTimeout(
									() => {
										if (mode === "error") {
											safeClose();
											return;
										}
										safeEnqueue(
											`data: ${JSON.stringify({
												id: "fake-stream",
												object: "chat.completion.chunk",
												choices: [{ index: 0, delta: { content: "lo" }, finish_reason: null }],
											})}\n\n`,
										);
										safeEnqueue(
											`data: ${JSON.stringify({
												id: "fake-stream",
												object: "chat.completion.chunk",
												choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
												usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
											})}\n\n`,
										);
										safeEnqueue("data: [DONE]\n\n");
										safeClose();
									},
									mode === "slow_stream" ? 250 : 20,
								);
							},
						});
						return new Response(stream, {
							headers: {
								"content-type": "text/event-stream",
							},
						});
					}

					return Response.json({
						id: "fake-completion",
						object: "chat.completion",
						choices: [{ message: { content: "hello" } }],
						usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
					});
				});
			}

			return new Response("not found", { status: 404 });
		},
	});

	return {
		url: `http://127.0.0.1:${server.port}`,
		stop() {
			server.stop(true);
		},
	};
}

function createInferenceTestApp(
	root: string,
	opts?: {
		readonly enforceDaemonPermissions?: boolean;
		readonly inferenceExplainMax?: number;
		readonly inferenceExecuteMax?: number;
		readonly inferenceGatewayMax?: number;
		readonly telemetry?: TelemetryCollector;
		readonly concurrency?: {
			readonly execute?: number;
			readonly nativeStream?: number;
			readonly gatewayStream?: number;
			readonly total?: number;
		};
	},
): {
	readonly app: Hono;
	readonly secret: Buffer;
} {
	resetInferenceRouterForTests();
	getOrCreateInferenceRouter(root);

	const cfg = parseAuthConfig(
		{
			mode: "team",
			rateLimits: {
				inferenceExplain: { windowMs: 60_000, max: opts?.inferenceExplainMax ?? 120 },
				inferenceExecute: { windowMs: 60_000, max: opts?.inferenceExecuteMax ?? 20 },
				inferenceGateway: { windowMs: 60_000, max: opts?.inferenceGatewayMax ?? 30 },
			},
		},
		root,
	);
	const secret = Buffer.alloc(32, 7);
	const app = new Hono();
	app.use("*", createAuthMiddleware(cfg, secret));

	if (opts?.enforceDaemonPermissions !== false) {
		const explainLimiter = new AuthRateLimiter(
			cfg.rateLimits.inferenceExplain.windowMs,
			cfg.rateLimits.inferenceExplain.max,
		);
		const executeLimiter = new AuthRateLimiter(
			cfg.rateLimits.inferenceExecute.windowMs,
			cfg.rateLimits.inferenceExecute.max,
		);
		const gatewayLimiter = new AuthRateLimiter(
			cfg.rateLimits.inferenceGateway.windowMs,
			cfg.rateLimits.inferenceGateway.max,
		);
		app.use("/api/inference", async (c, next) => {
			if (c.req.method === "GET") {
				return requirePermission("diagnostics", cfg)(c, next);
			}
			return requirePermission("admin", cfg)(c, next);
		});
		app.use("/api/inference/*", async (c, next) => {
			if (c.req.method === "GET") {
				return requirePermission("diagnostics", cfg)(c, next);
			}
			return requirePermission("admin", cfg)(c, next);
		});
		app.use("/v1/*", async (c, next) => requirePermission("admin", cfg)(c, next));
		app.use("/api/inference/explain", async (c, next) => {
			if (c.req.method !== "POST") return next();
			return requireRateLimit("inferenceExplain", explainLimiter, cfg)(c, next);
		});
		app.use("/api/inference/execute", async (c, next) => {
			if (c.req.method !== "POST") return next();
			return requireRateLimit("inferenceExecute", executeLimiter, cfg)(c, next);
		});
		app.use("/api/inference/stream", async (c, next) => {
			if (c.req.method !== "POST") return next();
			return requireRateLimit("inferenceExecute", executeLimiter, cfg)(c, next);
		});
		app.use("/v1/chat/completions", async (c, next) =>
			requireRateLimit("inferenceGateway", gatewayLimiter, cfg)(c, next),
		);
	}

	mountInferenceRoutes(app, {
		getAuthMode: () => cfg.mode,
		getTelemetry: () => opts?.telemetry,
		concurrency: opts?.concurrency,
	});
	return { app, secret };
}

function createTelemetryRecorder(): {
	readonly collector: TelemetryCollector;
	readonly events: TelemetryEvent[];
} {
	const events: TelemetryEvent[] = [];
	return {
		events,
		collector: {
			enabled: true,
			anonymizeAgentId(agentId: string): string {
				return createHash("sha256").update(agentId).digest("hex").slice(0, 16);
			},
			record(event: TelemetryEventType, properties: TelemetryProperties): void {
				events.push({
					id: `evt_${events.length + 1}`,
					event,
					timestamp: new Date().toISOString(),
					properties,
				});
			},
			async flush(): Promise<void> {},
			start(): void {},
			async stop(): Promise<void> {},
			query(opts?: {
				event?: TelemetryEventType;
				since?: string;
				until?: string;
				limit?: number;
			}): readonly TelemetryEvent[] {
				return events
					.filter((event) => !opts?.event || event.event === opts.event)
					.filter((event) => !opts?.since || event.timestamp >= opts.since)
					.filter((event) => !opts?.until || event.timestamp <= opts.until)
					.slice(0, opts?.limit ?? events.length);
			},
		},
	};
}

async function readNextSseEvent(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	bufferRef: { value: string },
): Promise<{ event?: string; data: string } | null> {
	const decoder = new TextDecoder();

	while (true) {
		const boundary = bufferRef.value.indexOf("\n\n");
		if (boundary >= 0) {
			const block = bufferRef.value.slice(0, boundary);
			bufferRef.value = bufferRef.value.slice(boundary + 2);
			const lines = block.split(/\r?\n/);
			const event = lines
				.flatMap((line) => (line.startsWith("event:") ? [line.slice("event:".length).trim()] : []))
				.at(0);
			const data = lines
				.flatMap((line) => (line.startsWith("data:") ? [line.slice("data:".length).trimStart()] : []))
				.join("\n");
			return { event, data };
		}

		const next = await reader.read();
		if (next.done) return null;
		bufferRef.value += decoder.decode(next.value, { stream: true });
	}
}

describe("inference routing api", () => {
	beforeAll(async () => {
		prev = process.env.SIGNET_PATH;
		dir = mkdtempSync(join(tmpdir(), "signet-daemon-routing-"));
		writeRoutingFixture(dir);
		process.env.SIGNET_PATH = dir;
		const fixture = createInferenceTestApp(dir, { enforceDaemonPermissions: false });
		app = fixture.app;
		auth = createToken(fixture.secret, { sub: "admin", scope: {}, role: "admin" }, 60);
	});

	afterAll(() => {
		resetInferenceRouterForTests();
		if (prev === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
		if (prev !== undefined) process.env.SIGNET_PATH = prev;
		rmSync(dir, { recursive: true, force: true });
	});

	it("exposes inference routing status", async () => {
		const res = await app.request(
			new Request("http://localhost/api/inference/status", {
				headers: { Authorization: `Bearer ${auth}` },
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			enabled?: boolean;
			source?: string;
			targetRefs?: string[];
			policies?: string[];
			workloadBindings?: { aggregateRecall?: string };
		};
		expect(body.enabled).toBe(true);
		expect(body.source).toBe("explicit");
		expect(body.targetRefs).toContain("local/gemma");
		expect(body.policies).toContain("auto");
		expect(body.workloadBindings?.aggregateRecall).toBe("local/gemma");
	});

	it("exposes the pi-ai provider, OAuth, and model catalog without hiding resolver failures", async () => {
		const res = await app.request(
			new Request("http://localhost/api/inference/catalog", {
				headers: { Authorization: `Bearer ${auth}` },
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			providers: string[];
			oauthProviders: Array<{ id: string; name: string }>;
			models: Record<string, Array<{ id: string }>>;
			modelErrors: Record<string, string>;
		};
		expect(body.providers).toContain("openrouter");
		expect(body.oauthProviders.some((provider) => provider.id === "anthropic")).toBe(true);
		expect(body.models.openrouter?.length).toBeGreaterThan(0);
		expect(body.modelErrors).toEqual({});
	});

	it("validates OAuth route inputs and never returns credential fields", async () => {
		const providersRes = await app.request(
			new Request("http://localhost/api/inference/oauth/providers", {
				headers: { Authorization: `Bearer ${auth}` },
			}),
		);
		expect(providersRes.status).toBe(200);
		const providersText = await providersRes.text();
		expect(providersText).not.toContain('"access"');
		expect(providersText).not.toContain('"refresh"');

		const unknownLogin = await app.request(
			new Request("http://localhost/api/inference/oauth/login/missing-provider", {
				method: "POST",
				headers: { Authorization: `Bearer ${auth}` },
			}),
		);
		expect(unknownLogin.status).toBe(404);

		const invalidComplete = await app.request(
			new Request("http://localhost/api/inference/oauth/complete", {
				method: "POST",
				headers: {
					Authorization: `Bearer ${auth}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ sessionId: "missing" }),
			}),
		);
		expect(invalidComplete.status).toBe(400);
	});

	it("lists gateway models including automatic routing alias", async () => {
		const res = await app.request(
			new Request("http://localhost/v1/models", {
				headers: { Authorization: `Bearer ${auth}` },
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			data?: Array<{ id?: string }>;
		};
		const ids = (body.data ?? []).flatMap((entry) => (typeof entry.id === "string" ? [entry.id] : []));
		expect(ids).toContain("signet:auto");
		expect(ids).toContain("policy:auto");
		expect(ids).toContain("local/gemma");
	});
});

describe("inference catalog for a signed-in ChatGPT account", () => {
	const originalFetch = globalThis.fetch;

	async function catalogFor(
		accountId: string,
		models: Response,
	): Promise<{
		readonly models: Record<string, Array<{ id: string }>>;
		readonly modelAccess: Record<string, { state: string; reason?: string; models?: readonly string[] }>;
	}> {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-chatgpt-catalog-"));
		const previous = process.env.SIGNET_PATH;
		let keyringValue: string | undefined;
		setSecretKeyringForTests({
			platform: process.platform,
			service: "inference-catalog-test",
			account: root,
			get: async () => (keyringValue === undefined ? { state: "missing" } : { state: "found", value: keyringValue }),
			set: async (value) => {
				keyringValue = value;
				return { state: "found", value };
			},
		});
		try {
			writeRoutingFixture(root);
			process.env.SIGNET_PATH = root;
			invalidateSecretsCache();
			const claims = Buffer.from(
				JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
			).toString("base64url");
			await storeOAuthCredentials("openai-codex", {
				refresh: "refresh-chatgpt",
				access: `header.${claims}.signature`,
				expires: Date.now() + 60 * 60_000,
			});
			globalThis.fetch = (async (input: string | URL | Request) => {
				if (String(input).startsWith("https://chatgpt.com/backend-api/codex/models")) return models;
				throw new Error(`unexpected fetch ${String(input)}`);
			}) as typeof fetch;
			const fixture = createInferenceTestApp(root, { enforceDaemonPermissions: false });
			const token = createToken(fixture.secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const res = await fixture.app.request(
				new Request("http://localhost/api/inference/catalog", { headers: { Authorization: `Bearer ${token}` } }),
			);
			expect(res.status).toBe(200);
			return await res.json();
		} finally {
			globalThis.fetch = originalFetch;
			setSecretKeyringForTests(null);
			invalidateSecretsCache();
			resetInferenceRouterForTests();
			if (previous === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
			else process.env.SIGNET_PATH = previous;
			rmSync(root, { recursive: true, force: true });
		}
	}

	it("reports the signed-in account's model list without hiding catalog models", async () => {
		const body = await catalogFor(
			"catalog-verified-account",
			new Response(
				JSON.stringify({ models: [{ slug: "gpt-6-luna" }, { slug: "gpt-6-sol" }, { slug: "gpt-reserve" }] }),
			),
		);
		expect(body.models["openai-codex"]?.map((model) => model.id)).toContain("gpt-6.2-sol");
		expect(body.modelAccess["openai-codex"]).toEqual({
			state: "listed",
			models: ["gpt-6-luna", "gpt-6-sol", "gpt-reserve"],
		});
		expect(body.models.openrouter?.length).toBeGreaterThan(0);
	});

	it("keeps the full catalog and reports it unverified when the account list is unavailable", async () => {
		const body = await catalogFor("catalog-unverified-account", new Response("unavailable", { status: 503 }));
		expect(body.models["openai-codex"]?.map((model) => model.id)).toContain("gpt-6.2-sol");
		expect(body.modelAccess["openai-codex"]).toEqual({
			state: "unverified",
			reason: "ChatGPT model list request failed with HTTP 503",
		});
	});
});

describe("inference route hardening", () => {
	it("keeps status diagnostics-readable but blocks execution without admin", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-auth-"));
		writeRoutingFixture(root);
		try {
			const { app, secret } = createInferenceTestApp(root);
			const operatorToken = createToken(secret, { sub: "operator", scope: {}, role: "operator" }, 60);

			const statusRes = await app.request(
				new Request("http://localhost/api/inference/status", {
					headers: { Authorization: `Bearer ${operatorToken}` },
				}),
			);
			expect(statusRes.status).toBe(200);

			const executeRes = await app.request(
				new Request("http://localhost/api/inference/execute", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${operatorToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ prompt: "hi there" }),
				}),
			);
			expect(executeRes.status).toBe(403);

			const providersRes = await app.request(
				new Request("http://localhost/api/inference/oauth/providers", {
					headers: { Authorization: `Bearer ${operatorToken}` },
				}),
			);
			expect(providersRes.status).toBe(200);

			const disconnectRes = await app.request(
				new Request("http://localhost/api/inference/oauth/disconnect/anthropic", {
					method: "POST",
					headers: { Authorization: `Bearer ${operatorToken}` },
				}),
			);
			expect(disconnectRes.status).toBe(403);
		} finally {
			resetInferenceRouterForTests();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects mismatched scoped agent ids on route requests", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-scope-"));
		writeRoutingFixture(root);
		try {
			const { app, secret } = createInferenceTestApp(root, { enforceDaemonPermissions: false });
			const scopedToken = createToken(secret, { sub: "rose-bot", scope: { agent: "rose" }, role: "agent" }, 60);
			const res = await app.request(
				new Request("http://localhost/api/inference/explain", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${scopedToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ agentId: "miles", operation: "interactive" }),
				}),
			);
			expect(res.status).toBe(403);
			const body = (await res.json()) as { error?: string };
			expect(body.error).toContain("scope restricted to agent 'rose'");
		} finally {
			resetInferenceRouterForTests();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects explicit target overrides outside the scoped agent roster", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-override-"));
		writeRoutingFixture(root);
		try {
			const { app, secret } = createInferenceTestApp(root, { enforceDaemonPermissions: false });
			const scopedToken = createToken(secret, { sub: "rose-bot", scope: { agent: "rose" }, role: "agent" }, 60);
			const res = await app.request(
				new Request("http://localhost/api/inference/explain", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${scopedToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						explicitTargets: ["remote/sonnet"],
					}),
				}),
			);
			expect(res.status).toBe(400);
			const body = (await res.json()) as { error?: string };
			expect(body.error).toContain("Explicit target overrides are not allowed");
		} finally {
			resetInferenceRouterForTests();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rate limits repeated gateway calls independently of diagnostics", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-rate-"));
		writeRoutingFixture(root);
		try {
			const { app, secret } = createInferenceTestApp(root, { inferenceGatewayMax: 1 });
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const first = await app.request(
				new Request("http://localhost/v1/chat/completions", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						model: "signet:auto",
						messages: [{ role: "user", content: "hello" }],
					}),
				}),
			);
			expect(first.status).not.toBe(429);

			const second = await app.request(
				new Request("http://localhost/v1/chat/completions", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						model: "signet:auto",
						messages: [{ role: "user", content: "hello again" }],
					}),
				}),
			);
			expect(second.status).toBe(429);

			const statusRes = await app.request(
				new Request("http://localhost/api/inference/status", {
					headers: { Authorization: `Bearer ${adminToken}` },
				}),
			);
			expect(statusRes.status).toBe(200);
		} finally {
			resetInferenceRouterForTests();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("executes ACPX targets through the inference execute endpoint", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-acpx-"));
		const fixture = writeAcpxInferenceFixture(root);
		try {
			const { app, secret } = createInferenceTestApp(root);
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const res = await app.request(
				new Request("http://localhost/api/inference/execute", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ prompt: "through acpx", operation: "default" }),
				}),
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				readonly text?: string;
				readonly decision?: { readonly targetRef?: string };
			};
			expect(body.text).toBe("acpx:through acpx");
			expect(body.decision?.targetRef).toBe("background-acpx/default");
			expect(readFileSync(fixture.promptPath, "utf-8")).toBe("through acpx");
			const args = readFileSync(fixture.argsPath, "utf-8").trim().split("\n");
			expect(args).toContain("--model");
			expect(args[args.indexOf("--model") + 1]).toBe("gpt-5.4-mini");
			expect(args).toContain("--deny-all");
			expect(args).toContain("--no-terminal");
			expect(args.slice(-4)).toEqual(["codex", "exec", "--file", "-"]);

			const statusRes = await app.request(
				new Request("http://localhost/api/inference/status", {
					headers: { Authorization: `Bearer ${adminToken}` },
				}),
			);
			expect(statusRes.status).toBe(200);
			const statusBody = (await statusRes.json()) as {
				readonly targets?: Record<
					string,
					{ readonly acpx?: { readonly agent?: string; readonly modelSelection?: string } }
				>;
			};
			expect(statusBody.targets?.["background-acpx"]?.acpx).toEqual({
				agent: "codex",
				modelSelection: "acp",
			});
		} finally {
			resetInferenceRouterForTests();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("can force ACPX hooks off for sterile background router calls", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-acpx-hooks-"));
		const fixture = writeAcpxInferenceFixtureWithoutHooks(root);
		try {
			const router = getOrCreateInferenceRouter(root);
			const result = await router.execute({ operation: "tool_planning" }, "sterile aggregate prompt", {
				acpxHooks: "disabled",
			});
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.text).toBe("acpx:sterile aggregate prompt");
			expect(readFileSync(fixture.promptPath, "utf-8")).toBe("sterile aggregate prompt");
			expect(readFileSync(fixture.hooksPath, "utf-8")).toBe("1");
		} finally {
			resetInferenceRouterForTests();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rate limits repeated execute calls independently of diagnostics", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-execute-rate-"));
		writeRoutingFixture(root);
		try {
			const { app, secret } = createInferenceTestApp(root, { inferenceExecuteMax: 1 });
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const first = await app.request(
				new Request("http://localhost/api/inference/execute", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "hello there",
					}),
				}),
			);
			expect(first.status).not.toBe(429);

			const second = await app.request(
				new Request("http://localhost/api/inference/execute", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "hello again",
					}),
				}),
			);
			expect(second.status).toBe(429);

			const statusRes = await app.request(
				new Request("http://localhost/api/inference/status", {
					headers: { Authorization: `Bearer ${adminToken}` },
				}),
			);
			expect(statusRes.status).toBe(200);
		} finally {
			resetInferenceRouterForTests();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects oversized execute prompts before provider execution", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-prompt-limit-"));
		writeRoutingFixture(root);
		try {
			const { app, secret } = createInferenceTestApp(root);
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const res = await app.request(
				new Request("http://localhost/api/inference/execute", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "x".repeat(200_001),
					}),
				}),
			);
			expect(res.status).toBe(413);
		} finally {
			resetInferenceRouterForTests();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects malformed Signet gateway hint headers", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-header-limit-"));
		writeRoutingFixture(root);
		try {
			const { app, secret } = createInferenceTestApp(root);
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const res = await app.request(
				new Request("http://localhost/v1/chat/completions", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
						"x-signet-agent-id": "bad value!",
					},
					body: JSON.stringify({
						model: "signet:auto",
						messages: [{ role: "user", content: "hello" }],
					}),
				}),
			);
			expect(res.status).toBe(400);
			const body = (await res.json()) as { error?: { message?: string } };
			expect(body.error?.message).toContain("x-signet-agent-id contains unsupported characters");
		} finally {
			resetInferenceRouterForTests();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects hostile remote overrides for local_only requests", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-local-only-"));
		writeRoutingFixture(root);
		try {
			const { app, secret } = createInferenceTestApp(root, { enforceDaemonPermissions: false });
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const res = await app.request(
				new Request("http://localhost/api/inference/explain", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						privacy: "local_only",
						explicitTargets: ["remote/sonnet"],
					}),
				}),
			);
			expect(res.status).toBe(400);
			const body = (await res.json()) as { error?: string };
			expect(body.error).toContain("Explicit target overrides are not allowed");
		} finally {
			resetInferenceRouterForTests();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("inference session and quota state", () => {
	it("marks shared-account routes as rate limited after a 429 and reroutes future calls", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-rate-state-"));
		const primary = startFakeOpenAiServer("rate_limit");
		const secondary = startFakeOpenAiServer("success");
		const backup = startFakeOpenAiServer("success");
		writeAccountFallbackRoutingFixture(root, {
			primary: primary.url,
			secondary: secondary.url,
			backup: backup.url,
		});
		try {
			const { app, secret } = createInferenceTestApp(root);
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);

			const executeRes = await app.request(
				new Request("http://localhost/api/inference/execute", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "hello there",
					}),
				}),
			);
			expect(executeRes.status).toBe(200);
			const executeBody = (await executeRes.json()) as {
				text?: string;
				attempts?: Array<{ targetRef?: string; ok?: boolean; error?: string }>;
			};
			expect(executeBody.text).toBe("hello");
			expect(executeBody.attempts?.map((attempt) => attempt.targetRef)).toEqual([
				"primary/fast",
				"secondary/deep",
				"backup/safe",
			]);
			expect(executeBody.attempts?.[0]?.ok).toBe(false);
			expect(executeBody.attempts?.[0]?.error).toContain("429");
			expect(executeBody.attempts?.[1]?.ok).toBe(false);
			expect(executeBody.attempts?.[2]?.ok).toBe(true);

			const statusRes = await app.request(
				new Request("http://localhost/api/inference/status", {
					headers: { Authorization: `Bearer ${adminToken}` },
				}),
			);
			expect(statusRes.status).toBe(200);
			const statusBody = (await statusRes.json()) as {
				runtimeSnapshot?: {
					targets?: Record<string, { accountState?: string; health?: string; available?: boolean }>;
				};
			};
			expect(statusBody.runtimeSnapshot?.targets?.["primary/fast"]?.accountState).toBe("rate_limited");
			expect(statusBody.runtimeSnapshot?.targets?.["secondary/deep"]?.accountState).toBe("rate_limited");
			expect(statusBody.runtimeSnapshot?.targets?.["backup/safe"]?.accountState).toBe("ready");

			const explainRes = await app.request(
				new Request("http://localhost/api/inference/explain", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ operation: "interactive" }),
				}),
			);
			expect(explainRes.status).toBe(200);
			const explainBody = (await explainRes.json()) as {
				targetRef?: string;
				trace?: {
					candidates?: Array<{ targetRef?: string; blockedBy?: string[] }>;
				};
			};
			expect(explainBody.targetRef).toBe("backup/safe");
			const blocked = Object.fromEntries(
				(explainBody.trace?.candidates ?? []).map((candidate) => [
					candidate.targetRef ?? "",
					candidate.blockedBy ?? [],
				]),
			);
			expect(JSON.stringify(blocked["primary/fast"])).toContain("rate_limited");
			expect(JSON.stringify(blocked["secondary/deep"])).toContain("rate_limited");
		} finally {
			resetInferenceRouterForTests();
			primary.stop();
			secondary.stop();
			backup.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("marks exhausted API credits as rate limited and uses configured fallbacks", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-credit-state-"));
		const primary = startFakeOpenAiServer("payment_required");
		const secondary = startFakeOpenAiServer("success");
		const backup = startFakeOpenAiServer("success");
		writeAccountFallbackRoutingFixture(root, {
			primary: primary.url,
			secondary: secondary.url,
			backup: backup.url,
		});
		try {
			const { app, secret } = createInferenceTestApp(root);
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);

			const executeRes = await app.request(
				new Request("http://localhost/api/inference/execute", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "hello there",
					}),
				}),
			);
			expect(executeRes.status).toBe(200);
			const executeBody = (await executeRes.json()) as {
				text?: string;
				attempts?: Array<{ targetRef?: string; ok?: boolean; error?: string }>;
			};
			expect(executeBody.text).toBe("hello");
			expect(executeBody.attempts?.map((attempt) => attempt.targetRef)).toEqual([
				"primary/fast",
				"secondary/deep",
				"backup/safe",
			]);
			expect(executeBody.attempts?.[0]?.ok).toBe(false);
			expect(executeBody.attempts?.[0]?.error).toContain("402");
			expect(executeBody.attempts?.[1]?.ok).toBe(false);
			expect(executeBody.attempts?.[2]?.ok).toBe(true);

			const statusRes = await app.request(
				new Request("http://localhost/api/inference/status", {
					headers: { Authorization: `Bearer ${adminToken}` },
				}),
			);
			expect(statusRes.status).toBe(200);
			const statusBody = (await statusRes.json()) as {
				runtimeSnapshot?: {
					targets?: Record<string, { accountState?: string }>;
				};
			};
			expect(statusBody.runtimeSnapshot?.targets?.["primary/fast"]?.accountState).toBe("rate_limited");
			expect(statusBody.runtimeSnapshot?.targets?.["secondary/deep"]?.accountState).toBe("rate_limited");
			expect(statusBody.runtimeSnapshot?.targets?.["backup/safe"]?.accountState).toBe("ready");
		} finally {
			resetInferenceRouterForTests();
			primary.stop();
			secondary.stop();
			backup.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("marks auth failures as expired and reroutes future calls", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-auth-state-"));
		const primary = startFakeOpenAiServer("unauthorized");
		const secondary = startFakeOpenAiServer("success");
		const backup = startFakeOpenAiServer("success");
		writeAccountFallbackRoutingFixture(root, {
			primary: primary.url,
			secondary: secondary.url,
			backup: backup.url,
		});
		try {
			const { app, secret } = createInferenceTestApp(root);
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);

			const executeRes = await app.request(
				new Request("http://localhost/api/inference/execute", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "hello there",
					}),
				}),
			);
			expect(executeRes.status).toBe(200);
			const executeBody = (await executeRes.json()) as {
				attempts?: Array<{ targetRef?: string; ok?: boolean; error?: string }>;
			};
			expect(executeBody.attempts?.map((attempt) => attempt.targetRef)).toEqual([
				"primary/fast",
				"secondary/deep",
				"backup/safe",
			]);
			expect(executeBody.attempts?.[0]?.error).toContain("401");
			expect(executeBody.attempts?.[1]?.ok).toBe(false);
			expect(executeBody.attempts?.[2]?.ok).toBe(true);

			const statusRes = await app.request(
				new Request("http://localhost/api/inference/status", {
					headers: { Authorization: `Bearer ${adminToken}` },
				}),
			);
			expect(statusRes.status).toBe(200);
			const statusBody = (await statusRes.json()) as {
				runtimeSnapshot?: {
					targets?: Record<string, { accountState?: string }>;
				};
			};
			expect(statusBody.runtimeSnapshot?.targets?.["primary/fast"]?.accountState).toBe("expired");
			expect(statusBody.runtimeSnapshot?.targets?.["secondary/deep"]?.accountState).toBe("expired");
			expect(statusBody.runtimeSnapshot?.targets?.["backup/safe"]?.accountState).toBe("ready");

			const explainRes = await app.request(
				new Request("http://localhost/api/inference/explain", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ operation: "interactive" }),
				}),
			);
			expect(explainRes.status).toBe(200);
			const explainBody = (await explainRes.json()) as {
				targetRef?: string;
				trace?: {
					candidates?: Array<{ targetRef?: string; blockedBy?: string[] }>;
				};
			};
			expect(explainBody.targetRef).toBe("backup/safe");
			const blocked = Object.fromEntries(
				(explainBody.trace?.candidates ?? []).map((candidate) => [
					candidate.targetRef ?? "",
					candidate.blockedBy ?? [],
				]),
			);
			expect(JSON.stringify(blocked["primary/fast"])).toContain("expired");
			expect(JSON.stringify(blocked["secondary/deep"])).toContain("expired");
		} finally {
			resetInferenceRouterForTests();
			primary.stop();
			secondary.stop();
			backup.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("inference redaction", () => {
	it("redacts secret-bearing upstream error details from execute, status, and explain surfaces", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-redaction-"));
		const primary = startFakeOpenAiServer("secret_error");
		const secondary = startFakeOpenAiServer("success");
		const backup = startFakeOpenAiServer("success");
		writeAccountFallbackRoutingFixture(root, {
			primary: primary.url,
			secondary: secondary.url,
			backup: backup.url,
		});
		try {
			const { app, secret } = createInferenceTestApp(root);
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);

			const executeRes = await app.request(
				new Request("http://localhost/api/inference/execute", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "hello there",
					}),
				}),
			);
			expect(executeRes.status).toBe(200);
			const executeBody = (await executeRes.json()) as {
				attempts?: Array<{ targetRef?: string; error?: string }>;
			};
			const executeError = executeBody.attempts?.[0]?.error ?? "";
			expect(executeError).toContain("[redacted");
			expect(containsSecretLeak(executeError)).toBe(false);

			const statusRes = await app.request(
				new Request("http://localhost/api/inference/status", {
					headers: { Authorization: `Bearer ${adminToken}` },
				}),
			);
			expect(statusRes.status).toBe(200);
			const statusBody = (await statusRes.json()) as {
				runtimeSnapshot?: {
					targets?: Record<string, { unavailableReason?: string }>;
				};
			};
			const primaryReason = statusBody.runtimeSnapshot?.targets?.["primary/fast"]?.unavailableReason ?? "";
			const secondaryReason = statusBody.runtimeSnapshot?.targets?.["secondary/deep"]?.unavailableReason ?? "";
			expect(primaryReason).toContain("[redacted");
			expect(secondaryReason).toContain("[redacted");
			expect(containsSecretLeak(primaryReason)).toBe(false);
			expect(containsSecretLeak(secondaryReason)).toBe(false);

			const explainRes = await app.request(
				new Request("http://localhost/api/inference/explain", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ operation: "interactive" }),
				}),
			);
			expect(explainRes.status).toBe(200);
			const explainBody = (await explainRes.json()) as {
				trace?: {
					candidates?: Array<{ targetRef?: string; blockedBy?: string[] }>;
				};
			};
			const blocked = Object.fromEntries(
				(explainBody.trace?.candidates ?? []).map((candidate) => [
					candidate.targetRef ?? "",
					candidate.blockedBy ?? [],
				]),
			);
			const primaryBlocked = JSON.stringify(blocked["primary/fast"] ?? []);
			const secondaryBlocked = JSON.stringify(blocked["secondary/deep"] ?? []);
			expect(primaryBlocked).toContain("[redacted");
			expect(secondaryBlocked).toContain("[redacted");
			expect(containsSecretLeak(primaryBlocked)).toBe(false);
			expect(containsSecretLeak(secondaryBlocked)).toBe(false);
		} finally {
			resetInferenceRouterForTests();
			primary.stop();
			secondary.stop();
			backup.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("inference telemetry", () => {
	it("records route explain telemetry without prompt leakage", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-telemetry-route-"));
		const fake = startFakeOpenAiServer("slow_stream");
		writeStreamingRoutingFixture(root, fake.url);
		const telemetry = createTelemetryRecorder();
		try {
			const { app, secret } = createInferenceTestApp(root, { telemetry: telemetry.collector });
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const res = await app.request(
				new Request("http://localhost/api/inference/explain", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						promptPreview: "super secret prompt that should never hit telemetry",
					}),
				}),
			);
			expect(res.status).toBe(200);
			const routeEvent = telemetry.events.find((event) => event.event === "inference.route");
			expect(routeEvent).toBeTruthy();
			expect(routeEvent?.properties.surface).toBe("native");
			expect(routeEvent?.properties.operation).toBe("interactive");
			expect(routeEvent?.properties.success).toBe(true);
			expect(routeEvent?.properties.selectedTarget).toBe("fake/stream");
			expect(JSON.stringify(routeEvent)).not.toContain("super secret prompt");
		} finally {
			resetInferenceRouterForTests();
			fake.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("records execution and fallback telemetry for routed retries", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-telemetry-execute-"));
		const primary = startFakeOpenAiServer("rate_limit");
		const secondary = startFakeOpenAiServer("success");
		const backup = startFakeOpenAiServer("success");
		const telemetry = createTelemetryRecorder();
		writeAccountFallbackRoutingFixture(root, {
			primary: primary.url,
			secondary: secondary.url,
			backup: backup.url,
		});
		try {
			const { app, secret } = createInferenceTestApp(root, { telemetry: telemetry.collector });
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const res = await app.request(
				new Request("http://localhost/api/inference/execute", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "super secret prompt that should never hit telemetry",
					}),
				}),
			);
			expect(res.status).toBe(200);
			const executeEvent = telemetry.events.find((event) => event.event === "inference.execute");
			const fallbackEvent = telemetry.events.find((event) => event.event === "inference.fallback");
			expect(executeEvent).toBeTruthy();
			expect(fallbackEvent).toBeTruthy();
			expect(executeEvent?.properties.surface).toBe("native");
			expect(executeEvent?.properties.success).toBe(true);
			expect(executeEvent?.properties.selectedTarget).toBe("primary/fast");
			expect(executeEvent?.properties.finalTarget).toBe("backup/safe");
			expect(executeEvent?.properties.fallbackCount).toBe(2);
			expect(executeEvent?.properties.failedCount).toBe(2);
			expect(executeEvent?.properties.errorCode).toBe("RATE_LIMITED");
			expect(fallbackEvent?.properties.failedTargets).toBe("primary/fast,secondary/deep");
			expect(JSON.stringify(executeEvent)).not.toContain("super secret prompt");
			expect(JSON.stringify(fallbackEvent)).not.toContain("super secret prompt");

			const historyRes = await app.request(
				new Request("http://localhost/api/inference/history?failures=1&limit=10", {
					headers: { Authorization: `Bearer ${adminToken}` },
				}),
			);
			expect(historyRes.status).toBe(200);
			const historyBody = (await historyRes.json()) as {
				enabled?: boolean;
				events?: Array<{ event?: string; attemptPath?: string; failedTargets?: string | null }>;
				summary?: { total?: number; fallbacks?: number };
			};
			expect(historyBody.enabled).toBe(true);
			expect(historyBody.summary?.fallbacks).toBeGreaterThanOrEqual(1);
			expect(historyBody.events?.some((event) => event.event === "inference.fallback")).toBe(true);
			expect(JSON.stringify(historyBody)).toContain("primary/fast -> secondary/deep -> backup/safe");
			expect(JSON.stringify(historyBody)).not.toContain("super secret prompt");
		} finally {
			resetInferenceRouterForTests();
			primary.stop();
			secondary.stop();
			backup.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("inference concurrency", () => {
	it("rejects execute calls when the in-flight execute cap is saturated", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-execute-concurrency-"));
		const fake = startFakeOpenAiServer("slow_success");
		writeStreamingRoutingFixture(root, fake.url);
		try {
			const { app, secret } = createInferenceTestApp(root, {
				concurrency: { execute: 1, nativeStream: 10, gatewayStream: 10, total: 10 },
			});
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const first = app.request(
				new Request("http://localhost/api/inference/execute", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "hold the slot",
					}),
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 20));

			const second = await app.request(
				new Request("http://localhost/api/inference/execute", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "should be rejected",
					}),
				}),
			);
			expect(second.status).toBe(429);
			const secondBody = (await second.json()) as { error?: string; details?: { kind?: string } };
			expect(secondBody.error).toContain("execute inference concurrency limit reached");
			expect(secondBody.details?.kind).toBe("execute");

			const firstRes = await first;
			expect(firstRes.status).toBe(200);
		} finally {
			resetInferenceRouterForTests();
			fake.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects native streams when stream capacity is saturated and reports active counts", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-stream-concurrency-"));
		const fake = startFakeOpenAiServer("slow_stream");
		writeStreamingRoutingFixture(root, fake.url);
		try {
			const { app, secret } = createInferenceTestApp(root, {
				concurrency: { execute: 10, nativeStream: 1, gatewayStream: 10, total: 10 },
			});
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const first = await app.request(
				new Request("http://localhost/api/inference/stream", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "hold the stream",
					}),
				}),
			);
			expect(first.status).toBe(200);
			const reader = first.body?.getReader();
			expect(reader).toBeTruthy();
			if (!reader) return;
			const buffer = { value: "" };
			const meta = await readNextSseEvent(reader, buffer);
			expect(meta?.event).toBe("meta");

			const status = await app.request(
				new Request("http://localhost/api/inference/status", {
					headers: { Authorization: `Bearer ${adminToken}` },
				}),
			);
			expect(status.status).toBe(200);
			const statusBody = (await status.json()) as {
				concurrency?: {
					active?: { nativeStream?: number; total?: number };
					limits?: { nativeStream?: number };
				};
			};
			expect(statusBody.concurrency?.active?.nativeStream).toBe(1);
			expect(statusBody.concurrency?.limits?.nativeStream).toBe(1);

			const second = await app.request(
				new Request("http://localhost/api/inference/stream", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "should be rejected",
					}),
				}),
			);
			expect(second.status).toBe(429);
			const secondBody = (await second.json()) as { error?: string; details?: { kind?: string } };
			expect(secondBody.error).toContain("nativeStream inference concurrency limit reached");
			expect(secondBody.details?.kind).toBe("nativeStream");
			await reader.cancel();
		} finally {
			resetInferenceRouterForTests();
			fake.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("inference streaming", () => {
	it("streams gateway chat completions over SSE", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-stream-gateway-"));
		const fake = startFakeOpenAiServer("success");
		writeStreamingRoutingFixture(root, fake.url);
		try {
			const { app, secret } = createInferenceTestApp(root);
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const res = await app.request(
				new Request("http://localhost/v1/chat/completions", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						model: "signet:auto",
						stream: true,
						messages: [{ role: "user", content: "hello" }],
					}),
				}),
			);
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain("text/event-stream");
			expect(res.headers.get("x-signet-request-id")).toBeTruthy();

			const reader = res.body?.getReader();
			expect(reader).toBeTruthy();
			if (!reader) return;

			const buffer = { value: "" };
			const events: Array<{ event?: string; data: string }> = [];
			while (events.length < 5) {
				const next = await readNextSseEvent(reader, buffer);
				if (!next) break;
				events.push(next);
				if (next.data === "[DONE]") break;
			}

			const payloads = events
				.filter((entry) => entry.data !== "[DONE]")
				.map((entry) => JSON.parse(entry.data) as Record<string, unknown>);
			expect(payloads[0]?.choices).toBeTruthy();
			expect(JSON.stringify(payloads)).toContain("hel");
			expect(JSON.stringify(payloads)).toContain("lo");
			expect(events.at(-1)?.data).toBe("[DONE]");
		} finally {
			resetInferenceRouterForTests();
			fake.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("supports cancelling native inference streams", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-stream-cancel-"));
		const fake = startFakeOpenAiServer("success");
		writeStreamingRoutingFixture(root, fake.url);
		try {
			const { app, secret } = createInferenceTestApp(root);
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const res = await app.request(
				new Request("http://localhost/api/inference/stream", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "hello",
					}),
				}),
			);
			expect(res.status).toBe(200);
			const requestId = res.headers.get("x-signet-request-id");
			expect(requestId).toBeTruthy();
			if (!requestId) return;

			const reader = res.body?.getReader();
			expect(reader).toBeTruthy();
			if (!reader) return;
			const buffer = { value: "" };

			const meta = await readNextSseEvent(reader, buffer);
			expect(meta?.event).toBe("meta");
			const delta = await readNextSseEvent(reader, buffer);
			expect(delta?.event).toBe("delta");

			const cancelRes = await app.request(
				new Request(`http://localhost/api/inference/requests/${requestId}`, {
					method: "DELETE",
					headers: { Authorization: `Bearer ${adminToken}` },
				}),
			);
			expect(cancelRes.status).toBe(200);

			let cancelled = false;
			for (let i = 0; i < 5; i++) {
				const next = await readNextSseEvent(reader, buffer);
				if (!next) break;
				if (next.event === "cancelled") {
					cancelled = true;
					break;
				}
			}
			expect(cancelled).toBe(true);
		} finally {
			resetInferenceRouterForTests();
			fake.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns degraded partial output when the upstream stream dies mid-flight", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-inference-stream-error-"));
		const fake = startFakeOpenAiServer("error");
		writeStreamingRoutingFixture(root, fake.url);
		try {
			const { app, secret } = createInferenceTestApp(root);
			const adminToken = createToken(secret, { sub: "admin", scope: {}, role: "admin" }, 60);
			const res = await app.request(
				new Request("http://localhost/api/inference/stream", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						operation: "interactive",
						prompt: "hello",
					}),
				}),
			);
			expect(res.status).toBe(200);

			const reader = res.body?.getReader();
			expect(reader).toBeTruthy();
			if (!reader) return;
			const buffer = { value: "" };

			await readNextSseEvent(reader, buffer);
			const delta = await readNextSseEvent(reader, buffer);
			expect(delta?.event).toBe("delta");
			expect(delta?.data).toContain("hel");

			let errorPayload: Record<string, unknown> | null = null;
			for (let i = 0; i < 5; i++) {
				const next = await readNextSseEvent(reader, buffer);
				if (!next) break;
				if (next.event === "error") {
					errorPayload = JSON.parse(next.data) as Record<string, unknown>;
					break;
				}
			}

			expect(errorPayload).toBeTruthy();
			expect(JSON.stringify(errorPayload)).toContain("partialText");
			expect(JSON.stringify(errorPayload)).toContain("hel");
		} finally {
			resetInferenceRouterForTests();
			fake.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
