import { afterEach, describe, expect, it, mock } from "bun:test";
import { setSecretKeyringForTests } from "@signet/core";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	registerOAuthProviderForTests,
	resetOAuthStateForTests,
	resolveOAuthCredential,
	storeOAuthCredentials,
} from "../providers/oauth";
import {
	PiAgentSessionTimeoutError,
	getOrCreateInferenceRouter,
	promptPiAgentSession,
	resetInferenceRouterForTests,
} from "./router";
import {
	acquireLlmConcurrencyPermit,
	configureLlmConcurrency,
	getLlmConcurrencyStatus,
	withLlmConcurrency,
} from "./provider";
import {
	invalidateSecretsCache,
	migrateSecretsToBitwarden,
	putSecret,
	setActiveSecretProvider,
} from "../../secrets/secrets";
import { openRuntimeConfig, reloadRuntimeConfig } from "../../config/runtime-config-store";
import {
	BITWARDEN_SESSION_SECRET,
	type BitwardenClient,
	setBitwardenClientFactoryForTests,
} from "../../secrets/bitwarden";

const GATEWAY_KEY = "SIGNET_ROUTER_TEST_GATEWAY_KEY";

const originalFetch = globalThis.fetch;
const originalOpenRouterApiKey = process.env.OPENROUTER_API_KEY;
const originalOpenAiApiKey = process.env.OPENAI_API_KEY;
const originalSignetPath = process.env.SIGNET_PATH;
const REVOKED_OAUTH_PROVIDER_ID = "signet-router-review-oauth";
function openAiSseResponse(
	content: string,
	usage?: { readonly prompt_tokens: number; readonly completion_tokens: number },
): Response {
	const chunks = [
		`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`,
		`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], ...(usage ? { usage } : {}) })}\n\n`,
		"data: [DONE]\n\n",
	];
	return new Response(chunks.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function writeDreamingAcpxAgentFixture(
	root: string,
	holdPath?: string,
): {
	readonly argsPath: string;
	readonly mcpConfigPathPath: string;
	readonly mcpConfigCopyPath: string;
} {
	mkdirSync(join(root, "memory"), { recursive: true });
	const bin = join(root, "fake-dreaming-acpx.sh");
	const argsPath = join(root, "acpx-args.txt");
	const mcpConfigPathPath = join(root, "acpx-mcp-path.txt");
	const mcpConfigCopyPath = join(root, "acpx-mcp.json");
	const holdCommand = holdPath ? `while [ ! -f ${JSON.stringify(holdPath)} ]; do sleep 0.01; done` : ":";
	writeFileSync(
		bin,
		`#!/usr/bin/env bash
printf '%s\\n' "$@" > ${JSON.stringify(argsPath)}
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--mcp-config" ]; then
    printf '%s' "$2" > ${JSON.stringify(mcpConfigPathPath)}
    cp "$2" ${JSON.stringify(mcpConfigCopyPath)}
    break
  fi
  shift
done
cat >/dev/null
${holdCommand}
printf 'dreaming agent completed\\n'
`,
	);
	chmodSync(bin, 0o755);
	writeFileSync(
		join(root, "agent.yaml"),
		`inference:
  defaultPolicy: dreaming
  targets:
    dreaming:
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
  policies:
    dreaming:
      mode: strict
      defaultTargets:
        - dreaming/default
  workloads:
    memoryExtraction:
      policy: dreaming
`,
	);
	return { argsPath, mcpConfigPathPath, mcpConfigCopyPath };
}

function writeMinimalRoutingConfig(root: string, policy?: string): void {
	mkdirSync(join(root, "memory"), { recursive: true });
	writeFileSync(
		join(root, "agent.yaml"),
		policy
			? `inference:
  defaultPolicy: ${policy}
  targets:
    local:
      executor: ollama
      endpoint: http://127.0.0.1:11434
      models:
        default:
          model: gemma4
  policies:
    ${policy}:
      mode: strict
      defaultTargets:
        - local/default
  workloads:
    interactive:
      policy: ${policy}
`
			: `inference:
  enabled: false
`,
	);
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	resetOAuthStateForTests();
	invalidateSecretsCache();
	if (originalSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = originalSignetPath;
	if (originalOpenRouterApiKey === undefined) {
		delete process.env.OPENROUTER_API_KEY;
	} else {
		process.env.OPENROUTER_API_KEY = originalOpenRouterApiKey;
	}
	if (originalOpenAiApiKey === undefined) {
		delete process.env.OPENAI_API_KEY;
	} else {
		process.env.OPENAI_API_KEY = originalOpenAiApiKey;
	}
	resetInferenceRouterForTests();
});

describe("InferenceRouter config caching", () => {
	it("does not invalidate on nested agents or unrelated root config changes (#1409)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-watcher-config-"));
		try {
			mkdirSync(join(dir, "agents", "worker"), { recursive: true });
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  defaultPolicy: local
  targets:
    local:
      executor: openai-compatible
      endpoint: http://127.0.0.1:1234/v1
      models:
        default:
          model: local-model
  policies:
    local:
      mode: automatic
      defaultTargets:
        - local/default
  workloads:
    interactive:
      policy: local
`,
			);

			let probeCount = 0;
			globalThis.fetch = mock((input: string | URL | Request) => {
				if (String(input).endsWith("/models")) probeCount += 1;
				return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
			}) as unknown as typeof fetch;

			openRuntimeConfig(dir);
			const router = getOrCreateInferenceRouter(dir);
			expect((await router.status()).ok).toBe(true);
			expect(probeCount).toBe(1);

			const nestedAgentConfig = join(dir, "agents", "worker", "agent.yaml");
			const unrelatedRootConfig = join(dir, "config.yaml");
			writeFileSync(nestedAgentConfig, "inference:\n  enabled: false\n");
			writeFileSync(unrelatedRootConfig, "memory:\n  pipelineV2:\n    enabled: false\n");
			expect((await router.status()).ok).toBe(true);
			expect(probeCount).toBe(1);

			const routerConfig = join(dir, "agent.yaml");
			writeFileSync(routerConfig, readFileSync(routerConfig, "utf-8").replace("local-model", "reloaded-model"));
			expect(reloadRuntimeConfig(dir)?.valid).toBe(true);
			expect((await router.status()).ok).toBe(true);
			expect(probeCount).toBe(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	for (const scope of ["target", "account"] as const) {
		it(`retries a blocked ${scope} only after a new config is accepted, even with the same bytes`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "signet-router-blocked-"));
			const file = join(dir, "agent.yaml");
			const secret = "SIGNET_ROUTER_BLOCKED_TEST_KEY";
			let authorized = false;
			let prompts = 0;
			const gateway = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: (request) => {
					if (request.method === "GET") return Response.json({ data: [] });
					prompts += 1;
					return authorized ? openAiSseResponse("ok") : Response.json({ error: "unauthorized" }, { status: 401 });
				},
			});
			const account = `accounts:\n    main:\n      kind: api\n      providerFamily: openai-compatible\n      credentialRef: ${secret}\n  `;
			const good = `inference:\n  ${scope === "account" ? account : ""}targets:\n    box:\n      executor: openai-compatible\n      endpoint: ${gateway.url.origin}/v1\n${scope === "account" ? "      account: main\n" : ""}      models:\n        default:\n          model: m\n  workloads:\n    interactive:\n      target: box/default\n`;
			process.env[secret] = "key";
			try {
				writeFileSync(file, good);
				openRuntimeConfig(dir);
				const router = getOrCreateInferenceRouter(dir);
				const ask = async () => (await router.execute({ operation: "interactive" }, "hi", { timeoutMs: 5000 })).ok;
				expect(await ask()).toBe(false);
				const blockedAfter = prompts;
				expect(blockedAfter).toBeGreaterThan(0);
				authorized = true;

				rmSync(file);
				expect(reloadRuntimeConfig(dir)?.valid).toBe(false);
				expect(await ask()).toBe(false);
				writeFileSync(file, `${good}search:\n  min_score: 2\n`);
				expect(reloadRuntimeConfig(dir)?.valid).toBe(false);
				expect(await ask()).toBe(false);
				expect(prompts).toBe(blockedAfter);

				writeFileSync(file, good);
				expect(reloadRuntimeConfig(dir)?.valid).toBe(true);
				expect(await ask()).toBe(true);
			} finally {
				delete process.env[secret];
				gateway.stop(true);
				rmSync(dir, { recursive: true, force: true });
			}
		}, 20_000);
	}

	it("reuses the cached config until explicit invalidation", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-config-cache-"));
		try {
			writeMinimalRoutingConfig(dir, "first");
			const router = getOrCreateInferenceRouter(dir);
			expect(await router.hasWorkload("interactive")).toBe(true);

			writeMinimalRoutingConfig(dir);
			expect(await router.hasWorkload("interactive")).toBe(true);

			router.invalidateConfig();
			expect(await router.hasWorkload("interactive")).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("coalesces concurrent first loads", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-config-concurrent-"));
		try {
			writeMinimalRoutingConfig(dir, "concurrent");
			const router = getOrCreateInferenceRouter(dir);
			const results = await Promise.all(Array.from({ length: 32 }, () => router.hasWorkload("interactive")));
			expect(results).toEqual(Array.from({ length: 32 }, () => true));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves structured malformed-config errors after invalidation", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-config-invalid-"));
		try {
			writeMinimalRoutingConfig(dir, "valid");
			const router = getOrCreateInferenceRouter(dir);
			expect(await router.hasWorkload("interactive")).toBe(true);
			writeFileSync(join(dir, "agent.yaml"), "inference: [\\n");
			router.invalidateConfig();

			const result = await router.execute(
				{ operation: "interactive", promptPreview: "malformed config" },
				"must not execute",
			);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.code).toBe("invalid-config");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("InferenceRouter legacy API credentials", () => {
	it("does not count an in-flight ACPX agent as a Pi session", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-dreaming-acpx-diagnostics-"));
		const releasePath = join(dir, "release");
		const fixture = writeDreamingAcpxAgentFixture(dir, releasePath);
		try {
			const router = getOrCreateInferenceRouter(dir);
			const run = router.runAgent(
				{ operation: "memory_extraction", agentId: "agent-a", promptPreview: "diagnostics" },
				"Use the supplied evidence.",
				[],
				{
					acpxMcp: {
						agentId: "agent-a",
						passId: "pass-a",
						daemonUrl: "http://127.0.0.1:3850",
					},
				},
			);
			const deadline = Date.now() + 2_000;
			while (!existsSync(fixture.argsPath) && Date.now() < deadline)
				await new Promise((resolve) => setTimeout(resolve, 10));
			expect(existsSync(fixture.argsPath)).toBe(true);
			expect(router.getBackgroundWorkloadDiagnostics("agent-a")).toMatchObject({ active: 1, agentSessions: 0 });
			writeFileSync(releasePath, "release");
			expect((await run).ok).toBe(true);
		} finally {
			writeFileSync(releasePath, "release");
			await new Promise((resolve) => setTimeout(resolve, 20));
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("runs an ACPX agent with one ephemeral agent-scoped Dreaming MCP binding", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-dreaming-acpx-"));
		const fixture = writeDreamingAcpxAgentFixture(dir);
		try {
			const router = getOrCreateInferenceRouter(dir);
			const result = await router.runAgent(
				{ operation: "memory_extraction", promptPreview: "consolidate selected evidence" },
				"Use the supplied evidence and daemon tools.",
				[],
				{
					acpxMcp: {
						agentId: "agent-a",
						passId: "pass-a",
						daemonUrl: "http://127.0.0.1:3850",
						authorizationToken: "scoped-agent-token",
					},
				},
			);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.decision.targetRef).toBe("dreaming/default");
			expect(result.value.attempts).toEqual([expect.objectContaining({ targetRef: "dreaming/default", ok: true })]);
			expect(result.value.attribution).toEqual({
				executor: "acpx",
				provider: "codex",
				model: "gpt-5.4-mini",
				locality: "remote",
			});

			const args = readFileSync(fixture.argsPath, "utf8").trim().split("\n");
			expect(args).toContain("--mcp-config");
			const mcpConfigPath = readFileSync(fixture.mcpConfigPathPath, "utf8");
			expect(args[args.indexOf("--mcp-config") + 1]).toBe(mcpConfigPath);
			const mcpConfig = JSON.parse(readFileSync(fixture.mcpConfigCopyPath, "utf8")) as {
				mcpServers: Array<{
					name: string;
					env: Array<{ name: string; value: string }>;
				}>;
			};
			expect(mcpConfig.mcpServers).toHaveLength(1);
			expect(mcpConfig.mcpServers[0]).toMatchObject({ name: "signet_dreaming" });
			expect(mcpConfig.mcpServers[0]?.env).toEqual(
				expect.arrayContaining([
					{ name: "SIGNET_DREAMING_AGENT_ID", value: "agent-a" },
					{ name: "SIGNET_DREAMING_PASS_ID", value: "pass-a" },
					{ name: "SIGNET_DAEMON_URL", value: "http://127.0.0.1:3850" },
					{ name: "SIGNET_TOKEN", value: "scoped-agent-token" },
				]),
			);
			expect(existsSync(mcpConfigPath)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("routes a second agent's Dreaming pass to the same workspace target as the default agent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-dreaming-second-agent-"));
		const fixture = writeDreamingAcpxAgentFixture(dir);
		try {
			const router = getOrCreateInferenceRouter(dir);
			const workspace = await router.explain({ agentId: "default", operation: "memory_extraction" });
			const second = await router.explain({ agentId: "main", operation: "memory_extraction" });
			expect(workspace.ok && second.ok).toBe(true);
			if (!workspace.ok || !second.ok) return;
			expect(second.value.targetRef).toBe(workspace.value.targetRef);
			const result = await router.runAgent(
				{ agentId: "main", operation: "memory_extraction", promptPreview: "curate the main scope" },
				"Use the supplied evidence and daemon tools.",
				[],
				{
					acpxMcp: {
						agentId: "main",
						passId: "pass-main",
						daemonUrl: "http://127.0.0.1:3850",
						authorizationToken: "main-scoped-token",
					},
				},
			);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.decision.targetRef).toBe(workspace.value.targetRef);
			const mcpConfig = JSON.parse(readFileSync(fixture.mcpConfigCopyPath, "utf8")) as {
				mcpServers: Array<{ env: Array<{ name: string; value: string }> }>;
			};
			expect(mcpConfig.mcpServers[0]?.env).toEqual(
				expect.arrayContaining([
					{ name: "SIGNET_DREAMING_AGENT_ID", value: "main" },
					{ name: "SIGNET_TOKEN", value: "main-scoped-token" },
				]),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("attributes a Dreaming run to the fallback target that succeeds", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-dreaming-fallback-"));
		const failedBin = join(dir, "failed-agent.sh");
		const fallbackBin = join(dir, "fallback-agent.sh");
		writeFileSync(
			failedBin,
			"#!/usr/bin/env bash\ncat >/dev/null\nprintf '[acpx] tokens: input=900 output=10 total=910\\n' >&2\nexit 1\n",
		);
		writeFileSync(fallbackBin, "#!/usr/bin/env bash\ncat >/dev/null\nprintf 'fallback agent completed\\n'\n");
		chmodSync(failedBin, 0o755);
		chmodSync(fallbackBin, 0o755);
		mkdirSync(join(dir, "memory"), { recursive: true });
		writeFileSync(
			join(dir, "agent.yaml"),
			`inference:
  defaultPolicy: dreaming
  targets:
    primary:
      executor: acpx
      acpx:
        agent: codex
        bin: ${failedBin}
      models:
        default:
          model: gpt-primary
    fallback:
      executor: acpx
      acpx:
        agent: codex
        bin: ${fallbackBin}
      models:
        default:
          model: gpt-fallback
  policies:
    dreaming:
      mode: automatic
      defaultTargets:
        - primary/default
      fallbackTargets:
        - fallback/default
  workloads:
    memoryExtraction:
      policy: dreaming
`,
		);
		try {
			const router = getOrCreateInferenceRouter(dir);
			const result = await router.runAgent(
				{ operation: "memory_extraction", promptPreview: "fallback attribution" },
				"Use the supplied evidence and daemon tools.",
				[],
				{
					acpxMcp: {
						agentId: "agent-fallback",
						passId: "pass-fallback",
						daemonUrl: "http://127.0.0.1:3850",
					},
				},
			);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.attempts.map((attempt) => [attempt.targetRef, attempt.ok])).toEqual([
				["primary/default", false],
				["fallback/default", true],
			]);
			expect(result.value.attempts[0]?.usage).toMatchObject({ inputTokens: 900, outputTokens: 10, totalTokens: 910 });
			expect(result.value.attribution).toEqual({
				executor: "acpx",
				provider: "codex",
				model: "gpt-fallback",
				locality: "remote",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("enforces the agent-session deadline when the agent loop never returns (#1168)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-agent-deadline-"));
		const bin = join(dir, "fake-sleeping-agent.sh");
		writeFileSync(
			bin,
			`#!/usr/bin/env bash
printf '%s\\n' "$@" > ${JSON.stringify(join(dir, "args.txt"))}
sleep 60
printf 'never reached\\n'
`,
		);
		chmodSync(bin, 0o755);
		writeFileSync(
			join(dir, "agent.yaml"),
			`inference:
  defaultPolicy: dreaming
  targets:
    dreaming:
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
  policies:
    dreaming:
      mode: strict
      defaultTargets:
        - dreaming/default
  workloads:
    memoryExtraction:
      policy: dreaming
`,
		);
		try {
			const router = getOrCreateInferenceRouter(dir);
			const startedAt = Date.now();
			const result = await router.runAgent(
				{ operation: "memory_extraction", promptPreview: "consolidate" },
				"Use the supplied evidence and daemon tools.",
				[],
				{
					timeoutMs: 200,
					acpxMcp: {
						agentId: "agent-deadline",
						passId: "pass-deadline",
						daemonUrl: "http://127.0.0.1:3850",
						authorizationToken: "scoped-agent-token",
					},
				},
			);
			const elapsed = Date.now() - startedAt;
			expect(elapsed).toBeLessThan(5_000);
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(JSON.stringify(result.error)).toMatch(/timeout|deadline/i);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("routes Pi agent sessions through the global LLM semaphore (#1333)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-pi-concurrency-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		writeFileSync(
			join(dir, "agent.yaml"),
			`inference:
  defaultPolicy: pi-test
  targets:
    pi-test:
      executor: openai-compatible
      endpoint: http://127.0.0.1:1234/v1
      models:
        default:
          model: pi-test-model
  policies:
    pi-test:
      mode: strict
      defaultTargets:
        - pi-test/default
  workloads:
    memoryExtraction:
      policy: pi-test
`,
		);
		const originalLimit = getLlmConcurrencyStatus().limit;
		let releaseBlocker: (() => void) | undefined;
		let workerServer: ReturnType<typeof Bun.serve> | undefined;
		try {
			configureLlmConcurrency(1);
			let chatRequests = 0;
			let hangChatRequests = false;
			globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/models") || url.endsWith("/props")) return new Response("not found", { status: 404 });
				const method = init?.method ?? (input instanceof Request ? input.method : "GET");
				if (method !== "POST") return new Response(null, { status: 200 });
				chatRequests++;
				if (hangChatRequests) {
					const signal = input instanceof Request ? input.signal : init?.signal;
					return new Promise<Response>((_, reject) => {
						signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
					});
				}
				return openAiSseResponse("agent completed", { prompt_tokens: 3, completion_tokens: 1 });
			}) as unknown as typeof fetch;

			const blocker = withLlmConcurrency(
				() =>
					new Promise<void>((resolve) => {
						releaseBlocker = resolve;
					}),
				5_000,
				"test-blocker",
			);
			await new Promise((resolve) => setTimeout(resolve, 10));

			workerServer = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch: (request: Request) =>
					request.method === "POST"
						? globalThis.fetch(request.url, { method: request.method, signal: request.signal })
						: new Response("", { status: 405 }),
			});
			writeFileSync(
				join(dir, "agent.yaml"),
				readFileSync(join(dir, "agent.yaml"), "utf8").replace(
					"http://127.0.0.1:1234/v1",
					`http://127.0.0.1:${workerServer.port}/v1`,
				),
			);
			const router = getOrCreateInferenceRouter(dir);
			const run = router.runAgent(
				{ operation: "memory_extraction", promptPreview: "pi concurrency" },
				"Use the supplied daemon tools.",
				[],
				{ timeoutMs: 5_000 },
			);
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(chatRequests).toBe(0);

			releaseBlocker?.();
			await blocker;
			const result = await run;
			expect(result.ok).toBe(true);
			expect(chatRequests).toBe(1);
			expect(getLlmConcurrencyStatus().running).toBe(0);

			hangChatRequests = true;
			const timedOut = await router.runAgent(
				{ operation: "memory_extraction", promptPreview: "pi timeout" },
				"Use the supplied daemon tools.",
				[],
				{ timeoutMs: 1500 },
			);
			expect(timedOut.ok).toBe(false);
			expect(chatRequests).toBe(2);
			expect(getLlmConcurrencyStatus().running).toBe(0);
			for (let i = 0; i < 20 && getLlmConcurrencyStatus().running !== 0; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(getLlmConcurrencyStatus().running).toBe(0);
		} finally {
			workerServer?.stop(true);
			releaseBlocker?.();
			configureLlmConcurrency(originalLimit);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("normalizes an occupied Pi permit timeout and suppresses fallback (#1332)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-pi-permit-timeout-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		writeFileSync(
			join(dir, "agent.yaml"),
			`inference:
  defaultPolicy: pi-test
  targets:
    pi-test:
      executor: openai-compatible
      endpoint: http://127.0.0.1:1234/v1
      models:
        default:
          model: pi-test-model
    fallback:
      executor: openai-compatible
      endpoint: http://127.0.0.1:1234/v1
      models:
        default:
          model: fallback-model
  policies:
    pi-test:
      mode: automatic
      defaultTargets:
        - pi-test/default
      fallbackTargets:
        - fallback/default
  workloads:
    memoryExtraction:
      policy: pi-test
`,
		);
		const originalLimit = getLlmConcurrencyStatus().limit;
		let releaseBlocker: (() => void) | undefined;
		globalThis.fetch = mock(async (input: RequestInfo | URL) => {
			if (String(input).endsWith("/models")) return new Response("not found", { status: 404 });
			return openAiSseResponse("should not reach");
		}) as unknown as typeof fetch;
		try {
			configureLlmConcurrency(1);
			const blocker = withLlmConcurrency(
				() =>
					new Promise<void>((resolve) => {
						releaseBlocker = resolve;
					}),
				5_000,
				"test-blocker",
			);
			await new Promise((resolve) => setTimeout(resolve, 10));
			const router = getOrCreateInferenceRouter(dir);
			const startedAt = Date.now();
			const result = await router.runAgent(
				{ operation: "memory_extraction", promptPreview: "occupied permit" },
				"Use the supplied daemon tools.",
				[],
				{ timeoutMs: 25 },
			);
			const elapsed = Date.now() - startedAt;
			releaseBlocker?.();
			await blocker;
			expect(elapsed).toBeLessThan(150);
			expect(result.ok).toBe(false);
			if (!result.ok) {
				const details = JSON.stringify(result.error);
				expect(details).toMatch(/deadline/);
				expect(details).toContain("pi-test/default");
				expect(details).not.toContain("fallback/default");
			}
		} finally {
			releaseBlocker?.();
			configureLlmConcurrency(originalLimit);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("allows a Pi agent session with timeoutMs: 0 to complete without a deadline (#1416)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-pi-no-deadline-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		writeFileSync(
			join(dir, "agent.yaml"),
			`inference:
  defaultPolicy: pi-test
  targets:
    pi-test:
      executor: openai-compatible
      endpoint: http://127.0.0.1:1234/v1
      models:
        default:
          model: pi-test-model
  policies:
    pi-test:
      mode: strict
      defaultTargets:
        - pi-test/default
  workloads:
    memoryExtraction:
      policy: pi-test
`,
		);
		let workerServer: ReturnType<typeof Bun.serve> | undefined;
		let chatRequests = 0;
		globalThis.fetch = mock(async (input: RequestInfo | URL) => {
			if (String(input).endsWith("/models") || String(input).endsWith("/props"))
				return new Response("not found", { status: 404 });
			chatRequests++;
			return openAiSseResponse("agent completed", { prompt_tokens: 3, completion_tokens: 1 });
		}) as unknown as typeof fetch;
		try {
			workerServer = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch: (request: Request) =>
					request.method === "POST"
						? globalThis.fetch(request.url, { method: request.method, signal: request.signal })
						: new Response("", { status: 405 }),
			});
			writeFileSync(
				join(dir, "agent.yaml"),
				readFileSync(join(dir, "agent.yaml"), "utf8").replace(
					"http://127.0.0.1:1234/v1",
					`http://127.0.0.1:${workerServer.port}/v1`,
				),
			);
			const router = getOrCreateInferenceRouter(dir);
			const progress: unknown[] = [];
			const result = await router.runAgent(
				{ operation: "memory_extraction", promptPreview: "zero timeout" },
				"Use the supplied daemon tools.",
				[],
				{ timeoutMs: 0, onUsage: (attempts) => progress.push(attempts.at(-1)) },
			);
			expect(result.ok).toBe(true);
			expect(chatRequests).toBe(1);
			expect(progress[0]).toMatchObject({ targetRef: "pi-test/default", ok: false, running: true });
			if (!result.ok) return;
			expect(result.value.attempts[0]).toMatchObject({ ok: true });
			expect(result.value.attempts[0]).not.toHaveProperty("running");
		} finally {
			workerServer?.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("bills only metered calls and names the account that served each attempt", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-billing-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		process.env.OPENAI_API_KEY = "test-billing-key";
		let chatRequests = 0;
		let rejectSubscription = false;
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request: Request) {
				if (request.method !== "POST") return new Response("not found", { status: 404 });
				chatRequests++;
				if (rejectSubscription && chatRequests === 1)
					return Response.json(
						{ error: { message: "The model is not supported when using Codex with a ChatGPT account." } },
						{ status: 400 },
					);
				return openAiSseResponse("agent completed", { prompt_tokens: 100_000, completion_tokens: 10_000 });
			},
		});
		const endpoint = `http://127.0.0.1:${server.port}/v1`;
		writeFileSync(
			join(dir, "agent.yaml"),
			`inference:
  defaultPolicy: billing
  accounts:
    plan:
      kind: subscription_session
      providerFamily: deepseek
      credentialRef: OPENAI_API_KEY
    metered:
      kind: api
      providerFamily: deepseek
      credentialRef: OPENAI_API_KEY
  targets:
    plan:
      executor: openai-compatible
      account: plan
      endpoint: ${endpoint}
      models:
        default:
          model: deepseek-flash
    metered:
      executor: openai-compatible
      account: metered
      endpoint: ${endpoint}
      models:
        default:
          model: deepseek-flash
  policies:
    billing:
      mode: automatic
      defaultTargets:
        - plan/default
      fallbackTargets:
        - metered/default
  workloads:
    memoryExtraction:
      policy: billing
`,
		);
		try {
			const router = getOrCreateInferenceRouter(dir);
			const served = await router.runAgent(
				{ operation: "memory_extraction", promptPreview: "subscription billing" },
				"Use the supplied daemon tools.",
				[],
				{ timeoutMs: 5_000 },
			);
			expect(served.ok).toBe(true);
			if (!served.ok) return;
			const [subscription] = served.value.attempts;
			expect(subscription).toMatchObject({
				targetRef: "plan/default",
				account: "plan",
				kind: "subscription_session",
				ok: true,
				billedCost: 0,
			});
			expect(subscription?.usage?.totalCost).toBeGreaterThan(0);

			chatRequests = 0;
			rejectSubscription = true;
			const fellBack = await router.runAgent(
				{ operation: "memory_extraction", promptPreview: "subscription fallback" },
				"Use the supplied daemon tools.",
				[],
				{ timeoutMs: 5_000 },
			);
			expect(fellBack.ok).toBe(true);
			if (!fellBack.ok) return;
			const [rejected, metered] = fellBack.value.attempts;
			expect(rejected).toMatchObject({
				targetRef: "plan/default",
				account: "plan",
				kind: "subscription_session",
				ok: false,
			});
			expect(rejected?.billedCost ?? 0).toBe(0);
			expect(metered).toMatchObject({ targetRef: "metered/default", account: "metered", kind: "api", ok: true });
			expect(metered?.usage?.totalCost).toBeGreaterThan(0);
			expect(metered?.billedCost).toBe(metered?.usage?.totalCost ?? null);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("bills nothing for a ChatGPT sign-in whatever kind its account declares", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-codex-billing-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		let keyringValue: string | undefined;
		setSecretKeyringForTests({
			platform: process.platform,
			service: "inference-router-test",
			account: dir,
			get: async () => (keyringValue === undefined ? { state: "missing" } : { state: "found", value: keyringValue }),
			set: async (value) => {
				keyringValue = value;
				return { state: "found", value };
			},
		});
		const events = [
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "message", id: "msg_1", role: "assistant", content: [] },
			},
			{ type: "response.output_text.delta", output_index: 0, delta: "agent completed" },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					phase: "final_answer",
					content: [{ type: "output_text", text: "agent completed" }],
				},
			},
			{
				type: "response.completed",
				response: {
					id: "resp_1",
					status: "completed",
					usage: {
						input_tokens: 44_366,
						output_tokens: 5_063,
						total_tokens: 49_429,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			},
		];
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request: Request) {
				if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/codex/responses"))
					return new Response("not found", { status: 404 });
				return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			},
		});
		const accountClaim = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-test" } }),
		).toString("base64url");
		const config = (kind: string) => `inference:
  defaultPolicy: chatgpt
  accounts:
    chatgpt:
      kind: ${kind}
      providerFamily: openai-codex
  targets:
    chatgpt-dreaming:
      executor: openai-codex
      account: chatgpt
      endpoint: http://127.0.0.1:${server.port}
      models:
        default:
          model: gpt-6.1-sol
  policies:
    chatgpt:
      mode: strict
      defaultTargets:
        - chatgpt-dreaming/default
  workloads:
    memoryExtraction:
      policy: chatgpt
`;
		try {
			process.env.SIGNET_PATH = dir;
			invalidateSecretsCache();
			await storeOAuthCredentials("openai-codex", {
				refresh: "refresh-token",
				access: `e30.${accountClaim}.signature`,
				expires: Date.now() + 3_600_000,
			});
			for (const kind of ["subscription_session", "api"]) {
				writeFileSync(join(dir, "agent.yaml"), config(kind));
				resetInferenceRouterForTests();
				const result = await getOrCreateInferenceRouter(dir).runAgent(
					{ operation: "memory_extraction", promptPreview: "chatgpt billing" },
					"Use the supplied daemon tools.",
					[],
					{ timeoutMs: 10_000 },
				);
				expect(result.ok).toBe(true);
				if (!result.ok) return;
				const [attempt] = result.value.attempts;
				expect(attempt).toMatchObject({
					targetRef: "chatgpt-dreaming/default",
					account: "chatgpt",
					kind: "subscription_session",
					ok: true,
					billedCost: 0,
				});
				expect(attempt?.usage?.inputTokens).toBe(44_366);
				expect(attempt?.usage?.totalCost).toBeGreaterThan(0);
			}
		} finally {
			server.stop(true);
			setSecretKeyringForTests(null);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reports usage a Pi agent session spent before it failed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-failed-usage-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		process.env.OPENAI_API_KEY = "test-billing-key";
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request: Request) {
				if (request.method !== "POST") return new Response("not found", { status: 404 });
				const chunks = [
					`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`,
					`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5_000, completion_tokens: 200 } })}\n\n`,
					`data: ${JSON.stringify({ error: { message: "upstream failed after usage" } })}\n\n`,
				];
				return new Response(chunks.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
			},
		});
		writeFileSync(
			join(dir, "agent.yaml"),
			`inference:
  defaultPolicy: metered
  accounts:
    metered:
      kind: api
      providerFamily: deepseek
      credentialRef: OPENAI_API_KEY
  targets:
    metered:
      executor: openai-compatible
      account: metered
      endpoint: http://127.0.0.1:${server.port}/v1
      models:
        default:
          model: deepseek-flash
  policies:
    metered:
      mode: strict
      defaultTargets:
        - metered/default
  workloads:
    memoryExtraction:
      policy: metered
`,
		);
		try {
			const result = await getOrCreateInferenceRouter(dir).runAgent(
				{ operation: "memory_extraction", promptPreview: "failed usage" },
				"Use the supplied daemon tools.",
				[],
				{ timeoutMs: 5_000 },
			);
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.attempts).toEqual([
				expect.objectContaining({
					targetRef: "metered/default",
					account: "metered",
					kind: "api",
					ok: false,
					usage: expect.objectContaining({ inputTokens: 5_000, outputTokens: 200 }),
				}),
			]);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps the Pi agent permit until timeout abort cleanup settles (#1333)", async () => {
		const originalLimit = getLlmConcurrencyStatus().limit;
		let settleAbort: (() => void) | undefined;
		let settlePrompt: (() => void) | undefined;
		try {
			configureLlmConcurrency(1);
			const abortSettled = new Promise<void>((resolve) => {
				settleAbort = resolve;
			});
			const promptSettled = new Promise<void>((resolve) => {
				settlePrompt = resolve;
			});
			let aborts = 0;
			const session = {
				prompt: () => promptSettled,
				abort: () => {
					aborts++;
					return abortSettled.then(() => {
						settlePrompt?.();
					});
				},
				dispose: () => {},
				getActiveToolNames: () => [],
				getFailureMessage: () => undefined,
				getStats: () => undefined,
			};
			const release = await acquireLlmConcurrencyPermit(5000, "pi-agent");
			const timedOut = await promptPiAgentSession(session, "cancel", 20).then(
				() => {
					throw new Error("expected Pi agent timeout");
				},
				(error) => error,
			);
			expect(timedOut).toBeInstanceOf(PiAgentSessionTimeoutError);
			if (!(timedOut instanceof PiAgentSessionTimeoutError)) return;
			expect(aborts).toBe(1);
			expect(getLlmConcurrencyStatus().running).toBe(1);

			settleAbort?.();
			await timedOut.cleanup;
			release();
			expect(getLlmConcurrencyStatus().running).toBe(0);
		} finally {
			settleAbort?.();
			configureLlmConcurrency(originalLimit);
		}
	});

	it("keeps credential access failures visible without rejecting the whole routing snapshot", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-credential-failure-"));
		try {
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  defaultPolicy: strict
  accounts:
    subscription:
      kind: subscription_session
      providerFamily: openai-codex
  targets:
    subscription:
      kind: subscription_session
      executor: openai-codex
      account: subscription
      models:
        default:
          model: gpt-6-luna
  policies:
    strict:
      mode: strict
      defaultTargets:
        - subscription/default
`,
			);
			const router = getOrCreateInferenceRouter(dir);
			Object.defineProperty(router, "resolveCredential", {
				value: async () => {
					throw new Error("Native keyring helper deadline exceeded");
				},
			});
			const status = await router.status(true);
			expect(status.ok).toBe(true);
			if (!status.ok) return;
			expect(status.value.runtimeSnapshot.targets["subscription/default"]).toMatchObject({
				available: false,
				accountState: "unknown",
				unavailableReason: "Native keyring helper deadline exceeded",
			});
			const probe = await router.execute({ operation: "interactive" }, "Respond with exactly OK.", { refresh: true });
			expect(probe.ok).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("isolates a rejected OAuth refresh from healthy fallback targets", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-oauth-refresh-"));
		let keyringValue: string | undefined;
		setSecretKeyringForTests({
			platform: process.platform,
			service: "inference-router-test",
			account: dir,
			get: async () => (keyringValue === undefined ? { state: "missing" } : { state: "found", value: keyringValue }),
			set: async (value) => {
				keyringValue = value;
				return { state: "found", value };
			},
		});
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  defaultPolicy: auto
  accounts:
    revoked:
      kind: subscription_session
      providerFamily: ${REVOKED_OAUTH_PROVIDER_ID}
  targets:
    revoked:
      kind: subscription_session
      executor: ${REVOKED_OAUTH_PROVIDER_ID}
      account: revoked
      models:
        default:
          model: unavailable
    healthy:
      executor: openai-compatible
      endpoint: http://127.0.0.1:1234/v1
      models:
        default:
          model: healthy-local
  policies:
    auto:
      mode: automatic
      defaultTargets:
        - revoked/default
        - healthy/default
  workloads:
    interactive:
      policy: auto
`,
			);

			process.env.SIGNET_PATH = dir;
			invalidateSecretsCache();
			registerOAuthProviderForTests({
				id: REVOKED_OAUTH_PROVIDER_ID,
				name: "Revoked review OAuth",
				oauth: {
					name: "Revoked review OAuth",
					async login() {
						throw new Error("login not used");
					},
					async refresh() {
						throw new Error("revoked refresh token");
					},
					async toAuth(credentials) {
						return { apiKey: credentials.access };
					},
				},
			});
			await storeOAuthCredentials(REVOKED_OAUTH_PROVIDER_ID, {
				refresh: "refresh-revoked",
				access: "access-expired",
				expires: Date.now() - 1,
			});

			globalThis.fetch = mock((input: string | URL | Request) => {
				const url = String(input);
				if (url.endsWith("/models")) {
					return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
				}
				return Promise.resolve(openAiSseResponse("healthy fallback answer"));
			}) as unknown as typeof fetch;

			const router = getOrCreateInferenceRouter(dir);
			const status = await router.status(true);
			expect(status.ok).toBe(true);
			if (!status.ok) return;
			expect(status.value.runtimeSnapshot.targets["revoked/default"]?.accountState).toBe("expired");
			expect(status.value.runtimeSnapshot.targets["healthy/default"]?.accountState).toBe("ready");

			const result = await router.execute(
				{ operation: "interactive", promptPreview: "fallback after revoked OAuth" },
				"Answer through the healthy target",
				{ maxTokens: 64, timeoutMs: 1000 },
			);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.text).toBe("healthy fallback answer");
			expect(result.value.decision.targetRef).toBe("healthy/default");
		} finally {
			setSecretKeyringForTests(null);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("coalesces async config refreshes and cleans up runtime probe flights (#1327, #1329)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-snapshot-flight-"));
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  defaultPolicy: local
  targets:
    local:
      executor: openai-compatible
      endpoint: http://127.0.0.1:1234/v1
      models:
        default:
          model: local-model
  policies:
    local:
      mode: automatic
      defaultTargets:
        - local/default
  workloads:
    interactive:
      policy: local
`,
			);

			let probeCount = 0;
			let releaseProbe: ((response: Response) => void) | undefined;
			let resolveProbeStarted: (() => void) | undefined;
			const probeStarted = new Promise<void>((resolve) => {
				resolveProbeStarted = resolve;
			});
			globalThis.fetch = mock((input: string | URL | Request) => {
				if (String(input).endsWith("/models")) {
					probeCount += 1;
					resolveProbeStarted?.();
					return new Promise<Response>((resolve) => {
						releaseProbe = resolve;
					});
				}
				return Promise.resolve(openAiSseResponse("unused"));
			}) as unknown as typeof fetch;

			const router = getOrCreateInferenceRouter(dir);
			const first = router.status(true);
			const second = router.status(true);
			await probeStarted;
			expect(probeCount).toBe(1);
			if (!releaseProbe) throw new Error("runtime snapshot probe did not start");
			releaseProbe(new Response(JSON.stringify({ data: [] }), { status: 200 }));

			const results = await Promise.all([first, second]);
			expect(results[0]?.ok).toBe(true);
			expect(results[1]?.ok).toBe(true);
			if (!results[0]?.ok || !results[1]?.ok) return;
			expect(results[0].value.runtimeSnapshot).toBe(results[1].value.runtimeSnapshot);
			expect(results[0].value.runtimeSnapshot.targets["local/default"]?.available).toBe(true);
			expect(results[1].value.runtimeSnapshot.targets["local/default"]?.available).toBe(true);

			globalThis.fetch = mock((input: string | URL | Request) => {
				if (String(input).endsWith("/models")) {
					probeCount += 1;
					return Promise.reject(new Error("probe timeout"));
				}
				return Promise.resolve(openAiSseResponse("unused"));
			}) as unknown as typeof fetch;
			const failed = await router.status(true);
			expect(failed.ok).toBe(true);
			if (!failed.ok) return;
			expect(failed.value.runtimeSnapshot.targets["local/default"]?.available).toBe(false);

			globalThis.fetch = mock((input: string | URL | Request) => {
				if (String(input).endsWith("/models")) {
					probeCount += 1;
					return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
				}
				return Promise.resolve(openAiSseResponse("unused"));
			}) as unknown as typeof fetch;
			const recovered = await router.status(true);
			expect(recovered.ok).toBe(true);
			if (!recovered.ok) return;
			expect(recovered.value.runtimeSnapshot.targets["local/default"]?.available).toBe(true);
			expect(probeCount).toBe(3);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not reuse or cache a stale snapshot across credential invalidation (#1329)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-invalidation-flight-"));
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  defaultPolicy: local
  targets:
    local:
      executor: openai-compatible
      endpoint: http://127.0.0.1:1234/v1
      models:
        default:
          model: local-model
  policies:
    local:
      mode: automatic
      defaultTargets:
        - local/default
  workloads:
    interactive:
      policy: local
`,
			);

			let probeCount = 0;
			let releaseStaleProbe: ((response: Response) => void) | undefined;
			let resolveStaleProbeStarted: (() => void) | undefined;
			let resolveFreshProbeStarted: (() => void) | undefined;
			const staleProbeStarted = new Promise<void>((resolve) => {
				resolveStaleProbeStarted = resolve;
			});
			const freshProbeStarted = new Promise<void>((resolve) => {
				resolveFreshProbeStarted = resolve;
			});
			globalThis.fetch = mock((input: string | URL | Request) => {
				if (String(input).endsWith("/models")) {
					probeCount += 1;
					if (probeCount === 1) {
						resolveStaleProbeStarted?.();
						return new Promise<Response>((resolve) => {
							releaseStaleProbe = resolve;
						});
					}
					resolveFreshProbeStarted?.();
					return Promise.reject(new Error("fresh probe failed"));
				}
				return Promise.resolve(openAiSseResponse("unused"));
			}) as unknown as typeof fetch;

			const router = getOrCreateInferenceRouter(dir);
			const stale = router.status(true);
			await staleProbeStarted;
			router.invalidateCredentialState();
			const fresh = router.status(true);
			await freshProbeStarted;
			expect(probeCount).toBe(2);

			const freshResult = await fresh;
			expect(freshResult.ok).toBe(true);
			if (!freshResult.ok) return;
			expect(freshResult.value.runtimeSnapshot.targets["local/default"]?.available).toBe(false);
			if (!releaseStaleProbe) throw new Error("stale runtime snapshot probe did not start");
			releaseStaleProbe(new Response(JSON.stringify({ data: [] }), { status: 200 }));

			const staleResult = await stale;
			expect(staleResult.ok).toBe(true);
			if (!staleResult.ok) return;
			expect(staleResult.value.runtimeSnapshot.targets["local/default"]?.available).toBe(true);

			const cachedResult = await router.status();
			expect(cachedResult.ok).toBe(true);
			if (!cachedResult.ok) return;
			expect(cachedResult.value.runtimeSnapshot.targets["local/default"]?.available).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("requires an explicit inference workload instead of compiling legacy pipeline routing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-no-legacy-routing-"));
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  pipelineV2:
    extraction:
      provider: openrouter
      model: openai/gpt-4o-mini
      endpoint: https://openrouter.ai/api/v1
`,
			);

			const router = getOrCreateInferenceRouter(dir);
			expect(await router.hasWorkload("memory_extraction")).toBe(false);
			const result = await router.execute(
				{ operation: "memory_extraction", promptPreview: "must use the canonical workload" },
				"Do not infer a legacy route",
			);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.code).toBe("no-candidates");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("passes explicit OpenRouter reasoning controls through routed targets", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-openrouter-reasoning-"));
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  defaultPolicy: mercury
  accounts:
    openrouter-api:
      kind: api
      providerFamily: openrouter
      credentialRef: OPENROUTER_API_KEY
  targets:
    mercury:
      executor: openrouter
      account: openrouter-api
      openrouter:
        reasoning:
          enabled: false
          max_tokens: 0
      models:
        default:
          model: inception/mercury-2
          reasoning: medium
  policies:
    mercury:
      mode: automatic
      allow:
        - mercury/default
      defaultTargets:
        - mercury/default
  workloads:
    memoryExtraction:
      target: mercury/default
      taskClass: memory_extraction
`,
			);

			process.env.OPENROUTER_API_KEY = "test-openrouter-key";
			let requestBody: Record<string, unknown> | null = null;
			globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/chat/completions") && typeof init?.body === "string") {
					const parsed: unknown = JSON.parse(init.body);
					if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
						requestBody = parsed as Record<string, unknown>;
					}
				}
				if (url.endsWith("/models")) {
					return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
				}
				return Promise.resolve(openAiSseResponse("mercury answer"));
			}) as unknown as typeof fetch;

			const router = getOrCreateInferenceRouter(dir);
			const result = await router.execute(
				{
					operation: "session_synthesis",
					promptPreview: "aggregate recall",
					expectedOutputTokens: 64,
				},
				"Summarize evidence",
				{ maxTokens: 64, timeoutMs: 1000 },
			);

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.text).toBe("mercury answer");
			expect(result.value.decision.targetRef).toBe("mercury/default");
			expect(requestBody?.reasoning).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("forwards per-call reasoning effort when OpenRouter reasoning is enabled (#959)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-openrouter-reasoning-on-"));
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  defaultPolicy: flash
  accounts:
    openrouter-api:
      kind: api
      providerFamily: openrouter
      credentialRef: OPENROUTER_API_KEY
  targets:
    flash:
      executor: openrouter
      account: openrouter-api
      openrouter:
        reasoning:
          enabled: true
      models:
        default:
          model: deepseek/deepseek-v4-flash
  policies:
    flash:
      mode: automatic
      allow:
        - flash/default
      defaultTargets:
        - flash/default
  workloads:
    memoryExtraction:
      target: flash/default
      taskClass: memory_extraction
`,
			);

			process.env.OPENROUTER_API_KEY = "test-openrouter-key";
			let requestBody: Record<string, unknown> | null = null;
			globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/chat/completions") && typeof init?.body === "string") {
					const parsed: unknown = JSON.parse(init.body);
					if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
						requestBody = parsed as Record<string, unknown>;
					}
				}
				if (url.endsWith("/models")) {
					return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
				}
				return Promise.resolve(openAiSseResponse("flash answer"));
			}) as unknown as typeof fetch;

			const router = getOrCreateInferenceRouter(dir);
			const result = await router.execute(
				{ operation: "session_synthesis", promptPreview: "synthesize" },
				"Summarize",
				{ maxTokens: 64, timeoutMs: 1000 },
			);

			expect(result.ok).toBe(true);
			expect(requestBody?.reasoning).toEqual({ effort: "high" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not enable reasoning for a medium-depth model by default (#959)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-reasoning-medium-default-"));
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  defaultPolicy: med
  accounts:
    openrouter-api:
      kind: api
      providerFamily: openrouter
      credentialRef: OPENROUTER_API_KEY
  targets:
    med:
      executor: openrouter
      account: openrouter-api
      models:
        default:
          model: openai/gpt-4o-mini
          # reasoning omitted -> parses to default "medium"
  policies:
    med:
      mode: automatic
      allow:
        - med/default
      defaultTargets:
        - med/default
  workloads:
    memoryExtraction:
      target: med/default
      taskClass: memory_extraction
`,
			);

			process.env.OPENROUTER_API_KEY = "test-openrouter-key";
			let requestBody: Record<string, unknown> | null = null;
			globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/chat/completions") && typeof init?.body === "string") {
					const parsed: unknown = JSON.parse(init.body);
					if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
						requestBody = parsed as Record<string, unknown>;
					}
				}
				if (url.endsWith("/models")) {
					return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
				}
				return Promise.resolve(openAiSseResponse("med answer"));
			}) as unknown as typeof fetch;

			const router = getOrCreateInferenceRouter(dir);
			const result = await router.execute(
				{ operation: "session_synthesis", promptPreview: "synthesize" },
				"Summarize",
				{ maxTokens: 64, timeoutMs: 1000 },
			);

			expect(result.ok).toBe(true);
			const effort = (requestBody?.reasoning as { effort?: string } | undefined)?.effort;
			expect(effort === "medium" || effort === "high").toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("aggregate_recall suppresses reasoning even on a reasoning:high target (#959)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-aggregate-reasoning-"));
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  defaultPolicy: deep
  accounts:
    openrouter-api:
      kind: api
      providerFamily: openrouter
      credentialRef: OPENROUTER_API_KEY
  targets:
    deep:
      executor: openrouter
      account: openrouter-api
      models:
        default:
          model: deepseek/deepseek-v4-flash
          reasoning: high
  policies:
    deep:
      mode: automatic
      allow:
        - deep/default
      defaultTargets:
        - deep/default
  workloads:
    aggregateRecall:
      target: deep/default
      taskClass: session_synthesis
`,
			);

			process.env.OPENROUTER_API_KEY = "test-openrouter-key";
			let requestBody: Record<string, unknown> | null = null;
			globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/chat/completions") && typeof init?.body === "string") {
					const parsed: unknown = JSON.parse(init.body);
					if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
						requestBody = parsed as Record<string, unknown>;
					}
				}
				if (url.endsWith("/models")) {
					return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
				}
				return Promise.resolve(openAiSseResponse("aggregate answer"));
			}) as unknown as typeof fetch;

			const router = getOrCreateInferenceRouter(dir);
			const result = await router.execute(
				{ operation: "aggregate_recall", promptPreview: "what is signet" },
				"Synthesize",
				{ maxTokens: 300, timeoutMs: 1000 },
			);

			expect(result.ok).toBe(true);
			const effort = (requestBody?.reasoning as { effort?: string } | undefined)?.effort;
			expect(effort === "high" || effort === "medium").toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

function chatgptToken(accountId: string): string {
	const claims = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
	).toString("base64url");
	return `header.${claims}.signature`;
}

interface CapturedRequest {
	readonly url: string;
	readonly headers: Headers;
}

async function withChatgptAccount(
	accountId: string,
	models: (request: CapturedRequest) => Promise<Response>,
	run: (dir: string, requests: CapturedRequest[]) => Promise<void>,
): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "signet-router-chatgpt-models-"));
	let keyringValue: string | undefined;
	setSecretKeyringForTests({
		platform: process.platform,
		service: "inference-router-test",
		account: dir,
		get: async () => (keyringValue === undefined ? { state: "missing" } : { state: "found", value: keyringValue }),
		set: async (value) => {
			keyringValue = value;
			return { state: "found", value };
		},
	});
	try {
		mkdirSync(join(dir, "memory"), { recursive: true });
		writeFileSync(
			join(dir, "agent.yaml"),
			`inference:
  defaultPolicy: auto
  accounts:
    chatgpt:
      kind: subscription_session
      providerFamily: openai-codex
  targets:
    chatgpt:
      kind: subscription_session
      executor: openai-codex
      account: chatgpt
      models:
        rejected:
          model: gpt-6.2-sol
        offered:
          model: gpt-6-luna
  policies:
    auto:
      mode: automatic
      defaultTargets:
        - chatgpt/rejected
        - chatgpt/offered
  workloads:
    interactive:
      policy: auto
`,
		);
		process.env.SIGNET_PATH = dir;
		invalidateSecretsCache();
		await storeOAuthCredentials("openai-codex", {
			refresh: "refresh-chatgpt",
			access: chatgptToken(accountId),
			expires: Date.now() + 60 * 60_000,
		});
		const requests: CapturedRequest[] = [];
		globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
			const request = { url: String(input), headers: new Headers(init?.headers) };
			requests.push(request);
			if (request.url.startsWith("https://chatgpt.com/backend-api/codex/models")) return models(request);
			if (request.url.startsWith("https://chatgpt.com/backend-api/codex/responses")) {
				return Promise.resolve(
					new Response(JSON.stringify({ error: { message: "captured inference request" } }), { status: 400 }),
				);
			}
			return Promise.reject(new Error(`unexpected fetch ${request.url}`));
		}) as unknown as typeof fetch;
		await run(dir, requests);
	} finally {
		setSecretKeyringForTests(null);
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("InferenceRouter ChatGPT account models", () => {
	const listed = (): Promise<Response> =>
		Promise.resolve(new Response(JSON.stringify({ models: [{ slug: "gpt-6-luna" }, { slug: "gpt-6-sol" }] })));

	it("requests the account model list with the inference request's client identity", async () => {
		const originalWebSocket = globalThis.WebSocket;
		const websocketHeaders: Headers[] = [];
		class RefusedWebSocket {
			constructor(_url: string | URL, options?: { readonly headers?: HeadersInit }) {
				websocketHeaders.push(new Headers(options?.headers));
				throw new Error("websocket refused in test");
			}
		}
		Object.defineProperty(globalThis, "WebSocket", { value: RefusedWebSocket, configurable: true, writable: true });
		try {
			await withChatgptAccount("account-identity", listed, async (dir, requests) => {
				const router = getOrCreateInferenceRouter(dir);
				await router.execute({ operation: "interactive", explicitTargets: ["chatgpt/offered"] }, "Hi", {
					maxTokens: 8,
					timeoutMs: 5000,
				});
				await router.status(true);
				const inference = requests.find((request) => request.url.includes("/codex/responses"));
				const list = requests.find((request) => request.url.includes("/codex/models"));
				expect(inference).toBeDefined();
				expect(list).toBeDefined();
				if (!inference || !list) return;
				for (const name of ["originator", "user-agent", "authorization", "chatgpt-account-id"]) {
					expect(list.headers.get(name)).toBe(inference.headers.get(name));
				}
				expect(list.headers.get("originator")).toBeTruthy();
				expect(websocketHeaders.length).toBeGreaterThan(0);
				for (const ws of websocketHeaders) {
					expect(ws.get("originator")).toBe(list.headers.get("originator"));
					expect(ws.get("user-agent")).toBe(list.headers.get("user-agent"));
				}
				const version = new URL(list.url).searchParams.get("client_version");
				expect(inference.headers.get("user-agent")?.startsWith(`pi/${version} `)).toBe(true);
			});
		} finally {
			Object.defineProperty(globalThis, "WebSocket", { value: originalWebSocket, configurable: true, writable: true });
		}
	});

	it("reports a model the account does not list without blocking routing to it", async () => {
		await withChatgptAccount("account-omits-model", listed, async (dir) => {
			const router = getOrCreateInferenceRouter(dir);
			const status = await router.status(true);
			expect(status.ok).toBe(true);
			if (!status.ok) return;
			expect(status.value.runtimeSnapshot.targets["chatgpt/rejected"]?.available).toBe(true);
			expect(status.value.modelAccess["chatgpt/offered"]).toEqual({ state: "listed", model: "gpt-6-luna" });
			expect(status.value.modelAccess["chatgpt/rejected"]).toMatchObject({
				state: "not_listed",
				model: "gpt-6.2-sol",
			});
			const pinned = await router.explain({ operation: "interactive", explicitTargets: ["chatgpt/rejected"] });
			expect(pinned.ok && pinned.value.targetRef).toBe("chatgpt/rejected");
		});
	});

	it("never waits for the account model list on the routing path", async () => {
		let release: (() => void) | undefined;
		const pending = (): Promise<Response> =>
			new Promise((resolve) => {
				release = () => resolve(new Response(JSON.stringify({ models: [{ slug: "gpt-6-luna" }] })));
			});
		await withChatgptAccount("account-slow-list", pending, async (dir, requests) => {
			const router = getOrCreateInferenceRouter(dir);
			const listRequests = (): number => requests.filter((request) => request.url.includes("/codex/models")).length;
			const deadline = <T>(work: Promise<T>): Promise<T | "timed out"> =>
				Promise.race([work, new Promise<"timed out">((resolve) => setTimeout(() => resolve("timed out"), 1000))]);

			const decision = await deadline(router.explain({ operation: "interactive" }, true));
			expect(decision).not.toBe("timed out");
			expect(listRequests()).toBe(0);

			const status = await deadline(router.status(false));
			expect(status).not.toBe("timed out");
			if (status === "timed out" || !status.ok) return;
			expect(status.value.modelAccess["chatgpt/rejected"]).toEqual({
				state: "unverified",
				model: "gpt-6.2-sol",
				reason: "ChatGPT model list is still loading",
			});
			await Bun.sleep(20);
			expect(listRequests()).toBe(1);
			release?.();
			await Bun.sleep(20);
			const warmed = await router.status(false);
			expect(warmed.ok && warmed.value.modelAccess["chatgpt/offered"]?.state).toBe("listed");
		});
	});

	it("does not let a model list fetched before sign-out repopulate the cache", async () => {
		const releases: Array<() => void> = [];
		const pending = (): Promise<Response> =>
			new Promise((resolve) => {
				releases.push(() => resolve(new Response(JSON.stringify({ models: [{ slug: "gpt-6-luna" }] }))));
			});
		await withChatgptAccount("account-signed-out", pending, async (dir) => {
			const router = getOrCreateInferenceRouter(dir);
			await router.status(false);
			await Bun.sleep(20);
			expect(releases).toHaveLength(1);
			router.invalidateCredentialState("openai-codex");
			releases[0]?.();
			await Bun.sleep(20);
			const status = await router.status(false);
			expect(status.ok && status.value.modelAccess["chatgpt/offered"]?.state).toBe("unverified");
		});
	});

	it("keeps a model rejection block when the provider rotates the sign-in tokens", async () => {
		const originalWebSocket = globalThis.WebSocket;
		class RefusedWebSocket {
			constructor() {
				throw new Error("websocket refused in test");
			}
		}
		Object.defineProperty(globalThis, "WebSocket", { value: RefusedWebSocket, configurable: true, writable: true });
		try {
			await withChatgptAccount("account-rotates-tokens", listed, async (dir) => {
				globalThis.fetch = mock((input: string | URL | Request) => {
					const url = String(input instanceof Request ? input.url : input);
					if (url.includes("/codex/models")) return listed();
					return Promise.resolve(
						new Response(
							JSON.stringify({
								error: {
									message: "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
								},
							}),
							{ status: 400, headers: { "content-type": "application/json" } },
						),
					);
				}) as unknown as typeof fetch;
				const router = getOrCreateInferenceRouter(dir);
				await router.execute({ operation: "interactive", explicitTargets: ["chatgpt/rejected"] }, "Hi", {
					maxTokens: 8,
					timeoutMs: 5000,
				});
				const blocked = await router.status(true);
				expect(blocked.ok && blocked.value.runtimeSnapshot.targets["chatgpt/rejected"]?.available).toBe(false);
				await storeOAuthCredentials("openai-codex", {
					refresh: "refresh-rotated-by-provider",
					access: chatgptToken("account-rotates-tokens"),
					expires: Date.now() + 60 * 60_000,
				});
				const rotated = await router.status(true);
				expect(rotated.ok && rotated.value.runtimeSnapshot.targets["chatgpt/rejected"]?.available).toBe(false);
				expect(rotated.ok && rotated.value.recentFailures["chatgpt/rejected"]?.error).toContain(
					"model is not supported",
				);
			});
		} finally {
			Object.defineProperty(globalThis, "WebSocket", { value: originalWebSocket, configurable: true, writable: true });
		}
	});

	it("keeps targets usable and reports an unverified model list when the account list is unavailable", async () => {
		await withChatgptAccount(
			"account-list-unavailable",
			() => Promise.resolve(new Response("upstream unavailable", { status: 503 })),
			async (dir) => {
				const router = getOrCreateInferenceRouter(dir);
				const status = await router.status(true);
				expect(status.ok).toBe(true);
				if (!status.ok) return;
				expect(status.value.runtimeSnapshot.targets["chatgpt/rejected"]?.available).toBe(true);
				expect(status.value.modelAccess["chatgpt/rejected"]).toEqual({
					state: "unverified",
					model: "gpt-6.2-sol",
					reason: "ChatGPT model list request failed with HTTP 503",
				});
			},
		);
	});

	function writeRejectionConfig(dir: string, primaryModel: string, credentialRef: string | null = null): void {
		mkdirSync(join(dir, "memory"), { recursive: true });
		writeFileSync(
			join(dir, "agent.yaml"),
			`inference:
  defaultPolicy: auto
${
	credentialRef
		? `  accounts:
    gateway:
      kind: api
      providerFamily: openai-compatible
      credentialRef: ${JSON.stringify(credentialRef)}
`
		: ""
}  targets:
    primary:
      executor: openai-compatible
      endpoint: http://127.0.0.1:1234/v1
${credentialRef ? "      account: gateway\n" : ""}      models:
        default:
          model: ${primaryModel}
    fallback:
      executor: openai-compatible
      endpoint: http://127.0.0.1:1235/v1
      models:
        default:
          model: healthy-model
  policies:
    auto:
      mode: automatic
      defaultTargets:
        - primary/default
        - fallback/default
  workloads:
    interactive:
      policy: auto
`,
		);
		globalThis.fetch = mock((input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith("/models")) {
				return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
			}
			if (url.startsWith("http://127.0.0.1:1234")) {
				return Promise.resolve(
					new Response(
						JSON.stringify({
							error: {
								message: "The 'retired-model' model is not supported when using Codex with a ChatGPT account.",
							},
						}),
						{ status: 400, headers: { "content-type": "application/json" } },
					),
				);
			}
			return Promise.resolve(openAiSseResponse("fallback answer"));
		}) as unknown as typeof fetch;
	}

	async function rejectPrimary(dir: string): Promise<ReturnType<typeof getOrCreateInferenceRouter>> {
		const router = getOrCreateInferenceRouter(dir);
		const result = await router.execute({ operation: "interactive" }, "Answer", { maxTokens: 16, timeoutMs: 1000 });
		expect(result.ok && result.value.attempts.map((attempt) => [attempt.targetRef, attempt.ok])).toEqual([
			["primary/default", false],
			["fallback/default", true],
		]);
		return router;
	}

	async function primaryState(
		router: ReturnType<typeof getOrCreateInferenceRouter>,
		refresh: boolean,
	): Promise<{ readonly available: boolean | undefined; readonly failure: string | undefined }> {
		const status = await router.status(refresh);
		if (!status.ok) throw new Error(status.error.message);
		return {
			available: status.value.runtimeSnapshot.targets["primary/default"]?.available,
			failure: status.value.recentFailures["primary/default"]?.error,
		};
	}

	it("keeps a model rejection block through refreshed status and route checks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-model-rejected-refresh-"));
		try {
			writeRejectionConfig(dir, "retired-model");
			const router = await rejectPrimary(dir);
			expect(await primaryState(router, true)).toEqual({
				available: false,
				failure: expect.stringContaining("model is not supported"),
			});
			const decision = await router.explain({ operation: "interactive" }, true);
			expect(decision.ok && decision.value.targetRef).toBe("fallback/default");
			router.invalidateConfig();
			expect((await primaryState(router, false)).available).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("drops a target's block and failure record when its configuration changes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-model-rejected-config-"));
		try {
			writeRejectionConfig(dir, "retired-model");
			const router = await rejectPrimary(dir);
			writeRejectionConfig(dir, "replacement-model");
			router.invalidateConfig();
			expect(await primaryState(router, false)).toEqual({ available: true, failure: undefined });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("drops a target's block only when its own account credential changes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-model-rejected-credential-"));
		process.env.SIGNET_ROUTER_TEST_GATEWAY_KEY = "gateway-key";
		try {
			writeRejectionConfig(dir, "retired-model", GATEWAY_KEY);
			const router = await rejectPrimary(dir);
			router.invalidateCredentialState("anthropic");
			expect((await primaryState(router, false)).available).toBe(false);
			router.invalidateCredentialState("openai-compatible");
			expect(await primaryState(router, false)).toEqual({ available: true, failure: undefined });
		} finally {
			Reflect.deleteProperty(process.env, "SIGNET_ROUTER_TEST_GATEWAY_KEY");
			rmSync(dir, { recursive: true, force: true });
		}
	});

	interface GatewayContext {
		readonly dir: string;
		readonly keyringReads: () => number;
		readonly probes: () => number;
		readonly used: readonly (string | null)[];
		readonly bitwarden: Map<string, string>;
	}

	function fakeBitwarden(store: Map<string, string>): BitwardenClient {
		return {
			async status() {
				return { status: "unlocked" };
			},
			async listFolders() {
				return [];
			},
			async listItems() {
				return [...store.keys()].map((name) => ({ id: name, name }));
			},
			async getItem(id) {
				return { id, name: id, login: { password: store.get(id) ?? null } };
			},
			async putSecret(name, value) {
				store.set(name, value);
				return { id: name, name };
			},
			async deleteSecret(name) {
				return store.delete(name);
			},
			async resolveSecret(ref) {
				const value = store.get(decodeURIComponent(ref.replace(/^bw:\/\/name\//, "")));
				if (value === undefined) throw new Error(`missing Bitwarden item ${ref}`);
				return value;
			},
		};
	}

	async function withGatewaySecret(
		run: (context: GatewayContext) => Promise<void>,
		options: {
			readonly credentialRef?: string;
			readonly prepare?: (bitwarden: Map<string, string>) => Promise<void>;
		} = {},
	): Promise<void> {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-gateway-secret-"));
		let keyringValue: string | undefined;
		let reads = 0;
		let probes = 0;
		const bitwarden = new Map<string, string>();
		setBitwardenClientFactoryForTests(async () => fakeBitwarden(bitwarden));
		setSecretKeyringForTests({
			platform: process.platform,
			service: "inference-router-test",
			account: dir,
			get: async () => {
				reads += 1;
				return keyringValue === undefined ? { state: "missing" } : { state: "found", value: keyringValue };
			},
			set: async (value) => {
				keyringValue = value;
				return { state: "found", value };
			},
		});
		try {
			writeRejectionConfig(dir, "retired-model", options.credentialRef ?? GATEWAY_KEY);
			process.env.SIGNET_PATH = dir;
			invalidateSecretsCache();
			if (options.prepare) await options.prepare(bitwarden);
			else await putSecret(GATEWAY_KEY, "revoked-gateway-key");
			const used: (string | null)[] = [];
			globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
				const url = String(input instanceof Request ? input.url : input);
				if (url.endsWith("/models")) {
					probes += 1;
					return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
				}
				if (url.startsWith("http://127.0.0.1:1234")) {
					const authorization = (input instanceof Request ? input.headers : new Headers(init?.headers)).get(
						"authorization",
					);
					used.push(authorization);
					if (authorization === "Bearer revoked-gateway-key") {
						return Promise.resolve(
							new Response(JSON.stringify({ error: { message: "Unauthorized: invalid api key" } }), { status: 401 }),
						);
					}
					return Promise.resolve(openAiSseResponse("primary answer"));
				}
				return Promise.resolve(openAiSseResponse("fallback answer"));
			}) as unknown as typeof fetch;
			await run({ dir, keyringReads: () => reads, probes: () => probes, used, bitwarden });
		} finally {
			setBitwardenClientFactoryForTests(null);
			setSecretKeyringForTests(null);
			rmSync(dir, { recursive: true, force: true });
		}
	}

	async function expectPrimaryUses(
		router: ReturnType<typeof getOrCreateInferenceRouter>,
		used: readonly (string | null)[],
		key: string,
	): Promise<void> {
		const result = await router.execute({ operation: "interactive" }, "Answer", { maxTokens: 16, timeoutMs: 1000 });
		expect(result.ok && result.value.text).toBe("primary answer");
		expect(used.at(-1)).toBe(`Bearer ${key}`);
	}

	async function activateBitwarden(bitwarden: Map<string, string>, value: string): Promise<void> {
		await putSecret(BITWARDEN_SESSION_SECRET, "bw-session");
		bitwarden.set(GATEWAY_KEY, value);
		await setActiveSecretProvider("bitwarden");
	}

	it("releases an authentication block when the account's secret is replaced through the daemon", async () => {
		await withGatewaySecret(async ({ dir, used }) => {
			const router = await rejectPrimary(dir);
			expect((await primaryState(router, true)).available).toBe(false);
			await putSecret(GATEWAY_KEY, "rotated-gateway-key");
			await expectPrimaryUses(router, used, "rotated-gateway-key");
			expect(JSON.stringify(await router.status())).not.toContain("rotated-gateway-key");
		});
	});

	it("releases an authentication block when Bitwarden migration overwrites the account's secret", async () => {
		await withGatewaySecret(
			async ({ dir, used, bitwarden }) => {
				const router = await rejectPrimary(dir);
				expect((await primaryState(router, true)).available).toBe(false);
				const migration = await migrateSecretsToBitwarden({ overwrite: true, dryRun: false, deleteLocal: false });
				expect(migration.migratedCount).toBeGreaterThan(0);
				expect(bitwarden.get(GATEWAY_KEY)).toBe("rotated-gateway-key");
				await expectPrimaryUses(router, used, "rotated-gateway-key");
			},
			{
				prepare: async (bitwarden) => {
					await putSecret(GATEWAY_KEY, "rotated-gateway-key");
					await activateBitwarden(bitwarden, "revoked-gateway-key");
				},
			},
		);
	});

	it("releases a block on an explicit Bitwarden reference when its item is replaced", async () => {
		await withGatewaySecret(
			async ({ dir, used, bitwarden }) => {
				const router = await rejectPrimary(dir);
				expect((await primaryState(router, true)).available).toBe(false);
				await putSecret(GATEWAY_KEY, "rotated-gateway-key");
				expect(bitwarden.get(GATEWAY_KEY)).toBe("rotated-gateway-key");
				await expectPrimaryUses(router, used, "rotated-gateway-key");
			},
			{
				credentialRef: `bw://name/${GATEWAY_KEY}`,
				prepare: (bitwarden) => activateBitwarden(bitwarden, "revoked-gateway-key"),
			},
		);
	});

	it("releases a block when the active secret provider switches to one holding a valid key", async () => {
		await withGatewaySecret(
			async ({ dir, used }) => {
				const router = await rejectPrimary(dir);
				expect((await primaryState(router, true)).available).toBe(false);
				await setActiveSecretProvider("bitwarden");
				await expectPrimaryUses(router, used, "rotated-gateway-key");
			},
			{
				prepare: async (bitwarden) => {
					await putSecret(GATEWAY_KEY, "revoked-gateway-key");
					await putSecret(BITWARDEN_SESSION_SECRET, "bw-session");
					bitwarden.set(GATEWAY_KEY, "rotated-gateway-key");
				},
			},
		);
	});

	it("releases a block on a user secret whose name looks like an OAuth session", async () => {
		await withGatewaySecret(
			async ({ dir, used }) => {
				const router = await rejectPrimary(dir);
				expect((await primaryState(router, true)).available).toBe(false);
				await putSecret("SIGNET_OAUTH_USER_KEY", "rotated-gateway-key");
				await expectPrimaryUses(router, used, "rotated-gateway-key");
			},
			{
				credentialRef: "SIGNET_OAUTH_USER_KEY",
				prepare: () => putSecret("SIGNET_OAUTH_USER_KEY", "revoked-gateway-key"),
			},
		);
	});

	it("keeps API account blocks and caches when an OAuth sign-in refreshes its tokens", async () => {
		await withGatewaySecret(async ({ dir, probes }) => {
			registerOAuthProviderForTests({
				id: REVOKED_OAUTH_PROVIDER_ID,
				name: "Rotating OAuth",
				oauth: {
					name: "Rotating OAuth",
					async login() {
						throw new Error("login not used");
					},
					async refresh(credentials) {
						return { ...credentials, refresh: "refresh-rotated-by-provider", expires: Date.now() + 60 * 60_000 };
					},
					async toAuth(credentials) {
						return { apiKey: credentials.access };
					},
				},
			});
			await storeOAuthCredentials(REVOKED_OAUTH_PROVIDER_ID, {
				refresh: "refresh-original",
				access: "access-original",
				expires: Date.now() - 1,
			});
			const router = await rejectPrimary(dir);
			expect((await primaryState(router, false)).available).toBe(false);
			const before = probes();
			const refreshed = await resolveOAuthCredential(REVOKED_OAUTH_PROVIDER_ID);
			expect(refreshed?.credentials.refresh).toBe("refresh-rotated-by-provider");
			expect((await primaryState(router, false)).available).toBe(false);
			expect(probes()).toBe(before);
		});
	});

	it("keeps an authentication block when only the process environment key changes", async () => {
		await withGatewaySecret(async ({ dir }) => {
			const router = await rejectPrimary(dir);
			process.env.SIGNET_ROUTER_TEST_GATEWAY_KEY = "environment-gateway-key";
			try {
				expect((await primaryState(router, true)).available).toBe(false);
			} finally {
				Reflect.deleteProperty(process.env, "SIGNET_ROUTER_TEST_GATEWAY_KEY");
			}
		});
	});

	it("does not read the secret store to check a blocked target during a snapshot rebuild", async () => {
		await withGatewaySecret(async ({ dir, keyringReads }) => {
			const router = await rejectPrimary(dir);
			const before = keyringReads();
			expect((await primaryState(router, true)).available).toBe(false);
			expect(keyringReads() - before).toBe(0);
		});
	});

	it("releases an accountless target's block when all credentials are invalidated", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-accountless-credential-"));
		try {
			writeRejectionConfig(dir, "retired-model");
			const router = await rejectPrimary(dir);
			expect((await primaryState(router, false)).available).toBe(false);
			router.invalidateCredentialState();
			expect(await primaryState(router, false)).toEqual({ available: true, failure: undefined });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("blocks a target and reports the failure after the provider rejects its model", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-model-rejected-"));
		try {
			writeRejectionConfig(dir, "retired-model");
			const router = getOrCreateInferenceRouter(dir);
			const result = await router.execute({ operation: "interactive" }, "Answer", { maxTokens: 16, timeoutMs: 1000 });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.text).toBe("fallback answer");
			expect(result.value.attempts.map((attempt) => [attempt.targetRef, attempt.ok])).toEqual([
				["primary/default", false],
				["fallback/default", true],
			]);
			const status = await router.status();
			expect(status.ok).toBe(true);
			if (!status.ok) return;
			const primary = status.value.runtimeSnapshot.targets["primary/default"];
			expect(primary?.available).toBe(false);
			expect(primary?.unavailableReason).toContain("model is not supported");
			expect(status.value.recentFailures["primary/default"]?.error).toContain("model is not supported");
			expect(status.value.recentFailures["fallback/default"]).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("InferenceRouter background quiescence", () => {
	it("aborts active routed inference and rejects new work until resumed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-quiescence-"));
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  defaultPolicy: background
  accounts:
    openrouter-api:
      kind: api
      providerFamily: openrouter
      credentialRef: OPENROUTER_API_KEY
  targets:
    background:
      executor: openrouter
      account: openrouter-api
      models:
        default:
          model: openai/gpt-4o-mini
    fallback:
      executor: openrouter
      account: openrouter-api
      models:
        default:
          model: openai/gpt-4o-mini
  policies:
    background:
      mode: automatic
      allow: [background/default, fallback/default]
      defaultTargets: [background/default, fallback/default]
  workloads:
    memoryExtraction:
      policy: background
      taskClass: memory_extraction
`,
			);

			process.env.OPENROUTER_API_KEY = "test-openrouter-key";
			let chatRequests = 0;
			let completeChat = false;
			let markStarted: (() => void) | undefined;
			const started = new Promise<void>((resolve) => {
				markStarted = resolve;
			});
			globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
				if (String(input).endsWith("/models")) {
					return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
				}
				chatRequests += 1;
				markStarted?.();
				if (completeChat) return Promise.resolve(openAiSseResponse("resumed answer"));
				return new Promise<Response>((_resolve, reject) => {
					if (init?.signal?.aborted) {
						reject(new DOMException("aborted", "AbortError"));
						return;
					}
					init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
						once: true,
					});
				});
			}) as unknown as typeof fetch;

			const router = getOrCreateInferenceRouter(dir);
			const active = router.execute({ operation: "memory_extraction", promptPreview: "extract" }, "Extract facts", {
				timeoutMs: 30_000,
			});
			await started;
			expect(router.getBackgroundWorkloadDiagnostics("default")).toMatchObject({
				active: 1,
				agentSessions: 0,
				byOperation: { memory_extraction: 1 },
			});
			expect(router.getBackgroundWorkloadDiagnostics("default").oldestAgeMs).toBeGreaterThan(0);
			expect(router.getBackgroundWorkloadDiagnostics("other").active).toBe(0);

			expect(await router.quiesceBackgroundInference(1_000)).toEqual({
				activeAtStart: 1,
				aborted: 1,
				remaining: 0,
				timedOut: false,
			});
			expect((await active).ok).toBe(false);
			expect(
				(await router.execute({ operation: "memory_extraction", promptPreview: "blocked" }, "Must not start")).ok,
			).toBe(false);
			expect(chatRequests).toBe(1);

			completeChat = true;
			router.resumeBackgroundInference();
			const resumed = await router.execute(
				{ operation: "memory_extraction", promptPreview: "resumed" },
				"Start after resume",
			);
			expect(resumed.ok).toBe(true);
			expect(chatRequests).toBe(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("InferenceRouter config reference validation (#1005)", () => {
	it("surfaces no configIssues for a fully-resolved config", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-valid-"));
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  defaultPolicy: auto
  accounts:
    anthropic:
      kind: api
      providerFamily: anthropic
      credentialRef: ANTHROPIC_API_KEY
  targets:
    remote:
      executor: anthropic
      account: anthropic
      models:
        sonnet:
          model: claude-sonnet
  policies:
    auto:
      mode: automatic
      defaultTargets:
        - remote/sonnet
`,
			);
			const router = getOrCreateInferenceRouter(dir);
			await router.validateConfigReferences();
			const status = await router.status(true);
			expect(status.ok).toBe(true);
			if (!status.ok) return;
			expect(status.value.configIssues).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("loads a config with dangling policy defaultTargets and surfaces them as warning configIssues", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-dangling-"));
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  defaultPolicy: auto
  targets:
    real:
      executor: ollama
      models:
        default:
          model: gemma
  policies:
    auto:
      mode: automatic
      defaultTargets:
        - ghost/default
        - real/default
`,
			);
			const router = getOrCreateInferenceRouter(dir);
			const status = await router.status(true);
			expect(status.ok).toBe(true);
			if (!status.ok) return;
			const fields = status.value.configIssues.map((i) => i.field);
			expect(fields).toContain("policies.auto.defaultTargets");
			expect(status.value.configIssues.every((i) => i.severity === "warning")).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("returns a structured invalid-config error from status when defaultPolicy points at a missing policy", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-router-broken-"));
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(
				join(dir, "agent.yaml"),
				`inference:
  defaultPolicy: background-acpx
  targets:
    background:
      executor: acpx
      acpx:
        agent: codex
      models:
        default:
          model: gpt
  policies:
    background:
      mode: automatic
      defaultTargets:
        - background/default
`,
			);
			const router = getOrCreateInferenceRouter(dir);
			await router.validateConfigReferences();
			const status = await router.status(true);
			expect(status.ok).toBe(false);
			if (status.ok) return;
			expect(status.error.code).toBe("invalid-config");
			expect(status.error.message).toContain('defaultPolicy="background-acpx"');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
