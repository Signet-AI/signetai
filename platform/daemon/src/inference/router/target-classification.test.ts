import { afterEach, describe, expect, it } from "bun:test";
import { classifyRoutingTarget, makeRoutingTargetRef, parseRoutingConfig, resolveRoutingDecision } from "@signet/core";
import { createRoutingProvider } from "./provider-factory";
import { normalizeOpenAiBaseUrl } from "./target-transport";

const ready = { available: true, health: "healthy", circuitOpen: false, accountState: "ready" } as const;

const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
});

function gateway(): { readonly url: string; readonly requests: { path: string; body: Record<string, unknown> }[] } {
	const requests: { path: string; body: Record<string, unknown> }[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
			requests.push({ path: new URL(request.url).pathname, body });
			if (body.stream === true) {
				const chunks = [{ delta: { content: "ok" } }, { delta: {}, finish_reason: "stop" }];
				const events = chunks.map((choice) => `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`);
				return new Response(`${events.join("")}data: [DONE]\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			}
			return Response.json({
				id: "x",
				object: "chat.completion",
				created: 0,
				model: String(body.model ?? ""),
				choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			});
		},
	});
	servers.push(server);
	return { url: `http://127.0.0.1:${server.port}`, requests };
}

describe("inference target classification", () => {
	it("a loopback openai-compatible target satisfies local_only tasks without a kind override (#2380)", () => {
		const ref = makeRoutingTargetRef("box", "default");
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					box: {
						executor: "openai-compatible",
						endpoint: "http://127.0.0.1:1234/v1",
						models: { default: { model: "m" } },
					},
				},
				taskClasses: { private: { privacy: "local_only" } },
				workloads: { interactive: { taskClass: "private" } },
			},
		});
		if ("error" in parsed) throw new Error(parsed.error.message);
		expect(classifyRoutingTarget("openai-compatible", "http://127.0.0.1:1234/v1")).toEqual({
			kind: "local",
			privacy: "local_only",
		});
		const decision = resolveRoutingDecision(
			parsed.value,
			{ operation: "interactive", taskClass: "private" },
			{ targets: { [ref]: ready } },
		);
		expect(decision.ok).toBe(true);
	});

	it("reports an invalid target as a config error naming it (#2377)", () => {
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					a: { executor: "acpx", models: { default: { model: "x" } } },
					b: { executor: "ollama", models: { default: { model: "y" } } },
				},
			},
		});
		expect(parsed.ok).toBe(false);
		if (!("error" in parsed)) return;
		expect(parsed.error.message).toContain('targets.a="a"');
	});

	it("rejects an explicit workload target that does not exist instead of falling back (#2378)", () => {
		const parsed = parseRoutingConfig({
			inference: {
				targets: { b: { executor: "ollama", models: { d: { model: "y" } } } },
				workloads: { interactive: { target: "missing/x" } },
			},
		});
		expect(parsed.ok).toBe(false);
		if (!("error" in parsed)) return;
		expect(parsed.error.message).toContain("workloads.interactive.target");
	});

	it("prefers streaming models without blocking non-streaming ones (#2381)", () => {
		const decide = (streamingPreferred: boolean, targets: readonly string[]) => {
			const parsed = parseRoutingConfig({
				inference: {
					targets: {
						plain: { executor: "ollama", models: { d: { model: "x", streaming: false } } },
						stream: { executor: "ollama", models: { d: { model: "y", streaming: true } } },
					},
					policies: { auto: { mode: "automatic", defaultTargets: targets.map((id) => `${id}/d`) } },
					taskClasses: { chat: { streamingPreferred } },
					workloads: { interactive: { taskClass: "chat", policy: "auto" } },
				},
			});
			if ("error" in parsed) throw new Error(parsed.error.message);
			const decision = resolveRoutingDecision(
				parsed.value,
				{ operation: "interactive", taskClass: "chat", explicitPolicy: "auto" },
				{ targets: Object.fromEntries(targets.map((id) => [makeRoutingTargetRef(id, "d"), ready])) },
			);
			return decision.ok ? decision.value.targetRef : decision.error.code;
		};
		expect(decide(false, ["plain", "stream"])).toBe(makeRoutingTargetRef("plain", "d"));
		expect(decide(true, ["plain", "stream"])).toBe(makeRoutingTargetRef("stream", "d"));
		expect(decide(true, ["plain"])).toBe(makeRoutingTargetRef("plain", "d"));
	});

	it("tells the user to reconfigure a retired executor instead of restarting (#2376)", async () => {
		const parsed = parseRoutingConfig({
			inference: { targets: { old: { executor: "codex", models: { default: { model: "gpt-5" } } } } },
		});
		if ("error" in parsed) throw new Error(parsed.error.message);
		const error = await createRoutingProvider({
			config: parsed.value,
			targetId: "old",
			modelId: "default",
			resolveCredential: async () => undefined,
		}).then(
			() => "no error",
			(reason: unknown) => String(reason),
		);
		expect(error).toContain('Reconfigure target "old"');
		expect(error).toContain("executor: acpx");
		expect(error).not.toMatch(/restart/i);
	});
});

describe("inference target transport", () => {
	it("keeps a configured versioned endpoint instead of appending /v1 (#2016)", async () => {
		expect(normalizeOpenAiBaseUrl("http://127.0.0.1:11434")).toBe("http://127.0.0.1:11434/v1");
		expect(normalizeOpenAiBaseUrl("http://127.0.0.1:1234/v1/chat/completions")).toBe("http://127.0.0.1:1234/v1");
		const server = gateway();
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					zai: {
						executor: "openai-compatible",
						endpoint: `${server.url}/api/coding/paas/v4`,
						models: { default: { model: "glm" } },
					},
				},
			},
		});
		if ("error" in parsed) throw new Error(parsed.error.message);
		const provider = await createRoutingProvider({
			config: parsed.value,
			targetId: "zai",
			modelId: "default",
			resolveCredential: async () => ({ apiKey: "test-key" }),
		});
		await provider.generate("hi", { timeoutMs: 5000 }).catch(() => undefined);
		expect(server.requests.map((request) => request.path)).toContain("/api/coding/paas/v4/chat/completions");
	});

	it("sends an uncatalogued model to its configured gateway (#2343)", async () => {
		const server = gateway();
		const parsed = parseRoutingConfig({
			inference: {
				accounts: { plan: { kind: "api", providerFamily: "qwen-token-plan", credentialRef: "PLAN_KEY" } },
				targets: {
					gw: {
						executor: "qwen-token-plan",
						account: "plan",
						endpoint: `${server.url}/compatible-mode/v1`,
						models: { default: { model: "deepseek-v4-flash" } },
					},
				},
			},
		});
		if ("error" in parsed) throw new Error(parsed.error.message);
		const provider = await createRoutingProvider({
			config: parsed.value,
			targetId: "gw",
			modelId: "default",
			resolveCredential: async () => ({ apiKey: "test-key" }),
		});
		expect(await provider.generate("hi", { timeoutMs: 5000 })).toBe("ok");
		expect(server.requests.map((request) => request.path)).toContain("/compatible-mode/v1/chat/completions");
	});

	it("forwards openrouter.reasoning.maxTokens to the provider request (#2379)", async () => {
		const server = gateway();
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					or: {
						executor: "openrouter",
						endpoint: `${server.url}/api/v1`,
						openrouter: { reasoning: { maxTokens: 2000 } },
						models: { default: { model: "acme/reasoner" } },
					},
				},
			},
		});
		if ("error" in parsed) throw new Error(parsed.error.message);
		const provider = await createRoutingProvider({
			config: parsed.value,
			targetId: "or",
			modelId: "default",
			resolveCredential: async () => ({ apiKey: "test-key" }),
		});
		await provider.generate("hi", { timeoutMs: 5000 }).catch(() => undefined);
		expect(server.requests.at(-1)?.body.reasoning).toEqual({ max_tokens: 2000 });
	});
});
