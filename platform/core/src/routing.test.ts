import { describe, expect, it } from "bun:test";
import {
	configuredRoutingTargetRefs,
	isLocalInferenceEndpoint,
	makeRoutingTargetRef,
	parseRoutingConfig,
	resolveRoutingDecision,
	routingTargetLocality,
	routingTelemetryAttribution,
	validateRoutingReferences,
} from "./routing";

const ready = {
	available: true,
	health: "healthy",
	circuitOpen: false,
	accountState: "ready",
} as const;

const compatibleTargetRef = makeRoutingTargetRef("compatible", "default");

function parseRestrictedCompatibleRouting(endpoint: string) {
	return parseRoutingConfig({
		inference: {
			defaultPolicy: "auto",
			targets: {
				compatible: {
					executor: "openai-compatible",
					endpoint,
					models: {
						default: {
							model: "compatible-model",
						},
					},
				},
			},
			policies: {
				auto: {
					mode: "automatic",
					defaultTargets: [compatibleTargetRef],
				},
			},
			taskClasses: {
				memory_extraction: {
					privacy: "restricted_remote",
				},
			},
		},
	});
}

describe("inference config + decision engine", () => {
	it("classifies loopback inference endpoints as local", () => {
		expect(isLocalInferenceEndpoint(undefined)).toBe(true);
		expect(isLocalInferenceEndpoint("http://127.0.0.1:1234/v1")).toBe(true);
		expect(isLocalInferenceEndpoint("http://localhost:1234/v1")).toBe(true);
		expect(isLocalInferenceEndpoint("http://[::1]:1234/v1")).toBe(true);
		expect(isLocalInferenceEndpoint("https://gateway.example.test/v1")).toBe(false);
	});

	it("keeps ACPX telemetry bounded and classifies known remote harnesses over conflicting privacy intent", () => {
		const remoteAcpx = {
			executor: "acpx" as const,
			acpx: { agent: "codex" },
		};
		expect(routingTargetLocality(remoteAcpx)).toBe("remote");
		expect(routingTelemetryAttribution(remoteAcpx, { model: "gpt-5.4" })).toEqual({
			executor: "acpx",
			provider: "codex",
			model: "gpt-5.4",
			locality: "remote",
		});
		const contradictoryCodex = { ...remoteAcpx, privacy: "local_only" as const };
		expect(routingTargetLocality(contradictoryCodex)).toBe("remote");
		expect(routingTelemetryAttribution(contradictoryCodex, { model: "gpt-5.4" })).toEqual({
			executor: "acpx",
			provider: "codex",
			model: "gpt-5.4",
			locality: "remote",
		});
		const contradictoryClaudeCode = {
			executor: "acpx" as const,
			acpx: { agent: "claude-code" },
			privacy: "local_only" as const,
		};
		expect(routingTargetLocality(contradictoryClaudeCode)).toBe("remote");
		expect(routingTelemetryAttribution(contradictoryClaudeCode, { model: "claude-sonnet-4" })).toEqual({
			executor: "acpx",
			provider: "claude",
			model: "claude-sonnet-4",
			locality: "remote",
		});
		const unknownAcpx = { executor: "acpx" as const, acpx: { agent: "person@example.test" } };
		expect(routingTargetLocality(unknownAcpx)).toBe("unknown");
		expect(routingTargetLocality({ ...unknownAcpx, privacy: "local_only" as const })).toBe("local");
		expect(routingTelemetryAttribution(unknownAcpx, { model: "custom-model" })).toEqual({
			executor: "acpx",
			provider: "unknown",
			model: "custom-model",
			locality: "unknown",
		});
		expect(routingTargetLocality({ executor: "ollama" as const, privacy: "restricted_remote" as const })).toBe("local");
		expect(routingTargetLocality({ executor: "llama-cpp" as const, privacy: "restricted_remote" as const })).toBe(
			"local",
		);
		expect(
			routingTargetLocality({ executor: "openai-compatible" as const, endpoint: "http://127.0.0.1:11434/v1" }),
		).toBe("local");
		expect(
			routingTargetLocality({
				executor: "openai-compatible" as const,
				endpoint: "https://provider.example.test/v1",
				privacy: "local_only" as const,
			}),
		).toBe("remote");
	});

	it("resolves configured target refs through policies instead of unused target blocks", () => {
		const localRef = makeRoutingTargetRef("local", "default");
		const remoteRef = makeRoutingTargetRef("remote", "default");
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					local: { executor: "ollama", models: { default: { model: "local-model" } } },
					remote: { executor: "openai", models: { default: { model: "remote-model" } } },
				},
				policies: {
					localOnly: { mode: "strict", allow: [localRef], defaultTargets: [localRef] },
					remoteOnly: { mode: "strict", allow: [remoteRef], defaultTargets: [remoteRef] },
				},
				workloads: {
					interactive: { target: localRef },
					memoryExtraction: { policy: "remoteOnly" },
				},
				defaultPolicy: "localOnly",
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;

		const refs = configuredRoutingTargetRefs(parsed.value);
		expect(refs).toContain(localRef);
		expect(refs).toContain(remoteRef);

		const localPolicy = parsed.value.policies.localOnly;
		expect(localPolicy).toBeDefined();
		if (!localPolicy) return;
		const localOnly = parseRoutingConfig({
			inference: {
				targets: parsed.value.targets,
				policies: { localOnly: localPolicy },
				defaultPolicy: "localOnly",
			},
		});
		expect(localOnly.ok).toBe(true);
		if (!localOnly.ok) return;
		expect(configuredRoutingTargetRefs(localOnly.value)).toEqual([localRef]);
	});

	it("allows local openai-compatible targets for restricted_remote task classes", () => {
		const parsed = parseRestrictedCompatibleRouting("http://127.0.0.1:1234/v1");
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.value.targets.compatible?.privacy).toBe("local_only");

		const decision = resolveRoutingDecision(
			parsed.value,
			{ operation: "memory_extraction" },
			{ targets: { [compatibleTargetRef]: ready } },
		);
		expect(decision.ok).toBe(true);
		if (!decision.ok) return;
		expect(decision.value.targetRef).toBe(compatibleTargetRef);

		const parsedTarget = parsed.value.targets.compatible;
		expect(parsedTarget).toBeDefined();
		if (!parsedTarget) return;
		const targetWithoutParsedPrivacy = {
			...parsedTarget,
			privacy: undefined,
		};
		const directConfigDecision = resolveRoutingDecision(
			{
				...parsed.value,
				targets: {
					...parsed.value.targets,
					compatible: targetWithoutParsedPrivacy,
				},
			},
			{ operation: "memory_extraction" },
			{ targets: { [compatibleTargetRef]: ready } },
		);
		expect(directConfigDecision.ok).toBe(true);
	});

	it("keeps remote openai-compatible targets behind the restricted_remote privacy gate", () => {
		const parsed = parseRestrictedCompatibleRouting("https://gateway.example.test/v1");
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.value.targets.compatible?.privacy).toBe("remote_ok");

		const decision = resolveRoutingDecision(
			parsed.value,
			{ operation: "memory_extraction" },
			{ targets: { [compatibleTargetRef]: ready } },
		);
		expect(decision.ok).toBe(false);
		if (!("error" in decision)) return;
		expect(decision.error.code).toBe("no-candidates");
		const trace = decision.error.details?.trace as
			| { readonly candidates: readonly { readonly blockedBy: readonly string[] }[] }
			| undefined;
		expect(trace?.candidates[0]?.blockedBy).toContain("privacy gate (restricted_remote)");
	});

	it("honors an explicit privacy override on a loopback endpoint (no proxy-to-cloud leak)", () => {
		const parsed = parseRestrictedCompatibleRouting("http://127.0.0.1:1234/v1");
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const baseTarget = parsed.value.targets.compatible;
		expect(baseTarget).toBeDefined();
		if (!baseTarget) return;

		const overridden = {
			...parsed.value,
			targets: {
				...parsed.value.targets,
				compatible: { ...baseTarget, privacy: "remote_ok" as const },
			},
		};
		const decision = resolveRoutingDecision(
			overridden,
			{ operation: "memory_extraction" },
			{ targets: { [compatibleTargetRef]: ready } },
		);
		expect(decision.ok).toBe(false);
		if (!("error" in decision)) return;
		expect(decision.error.code).toBe("no-candidates");
		const trace = decision.error.details?.trace as
			| { readonly candidates: readonly { readonly blockedBy: readonly string[] }[] }
			| undefined;
		expect(trace?.candidates[0]?.blockedBy).toContain("privacy gate (restricted_remote)");
	});

	it("prefers local targets for local_only task classes", () => {
		const parsed = parseRoutingConfig({
			inference: {
				defaultPolicy: "auto",
				targets: {
					remote: {
						executor: "openrouter",
						endpoint: "https://openrouter.ai/api/v1",
						models: {
							sonnet: {
								model: "anthropic/claude-sonnet-4-6",
								reasoning: "medium",
								toolUse: true,
								streaming: true,
								costTier: "high",
							},
						},
					},
					local: {
						executor: "ollama",
						endpoint: "http://127.0.0.1:11434",
						models: {
							gemma: {
								model: "gemma4",
								reasoning: "medium",
								streaming: true,
								costTier: "low",
							},
						},
					},
				},
				policies: {
					auto: {
						mode: "automatic",
						defaultTargets: [makeRoutingTargetRef("remote", "sonnet"), makeRoutingTargetRef("local", "gemma")],
					},
				},
				taskClasses: {
					hipaa_sensitive: {
						privacy: "local_only",
						preferredTargets: [makeRoutingTargetRef("local", "gemma")],
					},
				},
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;

		const decision = resolveRoutingDecision(
			parsed.value,
			{
				operation: "interactive",
				taskClass: "hipaa_sensitive",
			},
			{
				targets: {
					[makeRoutingTargetRef("remote", "sonnet")]: ready,
					[makeRoutingTargetRef("local", "gemma")]: ready,
				},
			},
		);
		expect(decision.ok).toBe(true);
		if (!decision.ok) return;
		expect(decision.value.targetRef).toBe(makeRoutingTargetRef("local", "gemma"));
	});

	it("prefers higher-reasoning coding targets when tools are required", () => {
		const parsed = parseRoutingConfig({
			inference: {
				defaultPolicy: "auto",
				targets: {
					sonnet: {
						executor: "openrouter",
						endpoint: "https://openrouter.ai/api/v1",
						models: {
							default: {
								model: "anthropic/claude-sonnet-4-6",
								reasoning: "medium",
								toolUse: true,
								streaming: true,
								costTier: "medium",
							},
						},
					},
					gpt: {
						executor: "codex",
						models: {
							gpt54: {
								model: "gpt-5.4",
								reasoning: "high",
								toolUse: true,
								streaming: true,
								costTier: "high",
							},
						},
					},
				},
				policies: {
					auto: {
						mode: "automatic",
						defaultTargets: [makeRoutingTargetRef("sonnet", "default"), makeRoutingTargetRef("gpt", "gpt54")],
					},
				},
				taskClasses: {
					hard_coding: {
						reasoning: "high",
						toolsRequired: true,
						preferredTargets: [makeRoutingTargetRef("gpt", "gpt54")],
					},
				},
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;

		const decision = resolveRoutingDecision(
			parsed.value,
			{
				operation: "code_reasoning",
				taskClass: "hard_coding",
				requireTools: true,
			},
			{
				targets: {
					[makeRoutingTargetRef("sonnet", "default")]: ready,
					[makeRoutingTargetRef("gpt", "gpt54")]: ready,
				},
			},
		);
		expect(decision.ok).toBe(true);
		if (!decision.ok) return;
		expect(decision.value.targetRef).toBe(makeRoutingTargetRef("gpt", "gpt54"));
	});

	it("allows memory extraction when tool support is not declared", () => {
		const targetRef = makeRoutingTargetRef("compatible", "default");
		const parsed = parseRoutingConfig({
			inference: {
				defaultPolicy: "background",
				targets: {
					compatible: {
						executor: "openai-compatible",
						endpoint: "https://gateway.example.test/v1",
						models: {
							default: { model: "glm-5.3-flash" },
						},
					},
				},
				policies: {
					background: {
						mode: "strict",
						defaultTargets: [targetRef],
					},
				},
				taskClasses: {
					memory_extraction: { toolsRequired: true },
				},
				workloads: {
					memoryExtraction: { target: targetRef, taskClass: "memory_extraction" },
				},
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;

		const decision = resolveRoutingDecision(
			parsed.value,
			{ operation: "memory_extraction" },
			{ targets: { [targetRef]: ready } },
		);
		expect(decision.ok).toBe(true);
		if (!decision.ok) return;
		expect(decision.value.targetRef).toBe(targetRef);
		expect(decision.value.trace.candidates[0]?.blockedBy).not.toContain("tool-use required");
	});

	it("blocks memory extraction when tool support is explicitly disabled", () => {
		const targetRef = makeRoutingTargetRef("compatible", "default");
		const parsed = parseRoutingConfig({
			inference: {
				defaultPolicy: "background",
				targets: {
					compatible: {
						executor: "openai-compatible",
						endpoint: "https://gateway.example.test/v1",
						models: {
							default: { model: "known-no-tools", toolUse: false },
						},
					},
				},
				policies: {
					background: {
						mode: "strict",
						defaultTargets: [targetRef],
					},
				},
				taskClasses: {
					memory_extraction: { toolsRequired: true },
				},
				workloads: {
					memoryExtraction: { target: targetRef, taskClass: "memory_extraction" },
				},
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;

		const decision = resolveRoutingDecision(
			parsed.value,
			{ operation: "memory_extraction" },
			{ targets: { [targetRef]: ready } },
		);
		expect(decision.ok).toBe(false);
		if (!("error" in decision)) return;
		const trace = decision.error.details?.trace as
			| { readonly candidates: readonly { readonly blockedBy: readonly string[] }[] }
			| undefined;
		expect(trace?.candidates[0]?.blockedBy).toContain("tool-use required");
	});

	it("parses ACPX as a first-class restricted harness-backed target", () => {
		const parsed = parseRoutingConfig({
			inference: {
				defaultPolicy: "background",
				targets: {
					background: {
						executor: "acpx",
						acpx: {
							agent: "codex",
							version: "0.7.0",
							permissions: "deny-all",
							hooks: "disabled",
							terminal: "inherit",
						},
						models: {
							default: {
								model: "gpt-5.4-mini",
								toolUse: true,
							},
						},
					},
				},
				policies: {
					background: {
						mode: "automatic",
						defaultTargets: [makeRoutingTargetRef("background", "default")],
					},
				},
				workloads: {
					memoryExtraction: { target: makeRoutingTargetRef("background", "default") },
				},
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const target = parsed.value.targets.background;
		expect(target?.executor).toBe("acpx");
		expect(target?.kind).toBe("subscription_session");
		expect(target?.privacy).toBe("restricted_remote");
		expect(target?.acpx?.agent).toBe("codex");
		expect(target?.acpx?.hooks).toBe("disabled");
		expect(target?.acpx?.terminal).toBe("inherit");
		expect(parsed.value.workloads?.memoryExtraction?.target).toBe(makeRoutingTargetRef("background", "default"));
	});

	it("preserves generated ACPX launcher package metadata when parsing setup routing", () => {
		const parsed = parseRoutingConfig({
			inference: {
				defaultPolicy: "background-acpx",
				targets: {
					"background-acpx": {
						executor: "acpx",
						acpx: {
							agent: "codex",
							bin: "/usr/local/bin/bunx",
							package: "acpx@0.7.0",
						},
						models: {
							default: {
								model: "gpt-5.4-mini",
								toolUse: true,
							},
						},
					},
				},
				policies: {
					"background-acpx": {
						mode: "automatic",
						defaultTargets: [makeRoutingTargetRef("background-acpx", "default")],
					},
				},
				taskClasses: {
					memory_extraction: {
						preferredTargets: [makeRoutingTargetRef("background-acpx", "default")],
					},
				},
				workloads: {
					memoryExtraction: { target: makeRoutingTargetRef("background-acpx", "default") },
				},
			},
		});

		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.value.targets["background-acpx"]?.acpx).toMatchObject({
			agent: "codex",
			bin: "/usr/local/bin/bunx",
			package: "acpx@0.7.0",
		});
		expect(parsed.value.taskClasses.memory_extraction?.preferredTargets).toEqual([
			makeRoutingTargetRef("background-acpx", "default"),
		]);
	});

	it("rejects ACPX targets for aggregate_recall (latency-sensitive, pi-ai-only)", () => {
		const parsed = parseRoutingConfig({
			inference: {
				defaultPolicy: "acpx-only",
				targets: {
					harness: {
						executor: "acpx",
						acpx: { agent: "codex" },
						models: { default: { model: "gpt-5.4-mini" } },
					},
				},
				policies: {
					"acpx-only": {
						mode: "automatic",
						defaultTargets: [makeRoutingTargetRef("harness", "default")],
					},
				},
				workloads: {
					aggregateRecall: { target: makeRoutingTargetRef("harness", "default") },
				},
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const decision = resolveRoutingDecision(
			parsed.value,
			{ operation: "aggregate_recall" },
			{
				targets: {
					[makeRoutingTargetRef("harness", "default")]: ready,
				},
			},
		);
		expect(decision.ok).toBe(false);
		if (!("error" in decision)) return;
		expect(decision.error.code).toBe("no-candidates");
	});

	it("parses documented ACPX terminal booleans into terminal modes", () => {
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					background: {
						executor: "acpx",
						acpx: { agent: "codex", terminal: false },
						models: { default: { model: "gpt-5.4-mini" } },
					},
				},
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.value.targets.background?.acpx?.terminal).toBe("disabled");
	});

	it("defaults OpenCode to agent-managed models and preserves explicit ACP model selection", () => {
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					opencode: {
						executor: "acpx",
						acpx: { agent: "OpenCode" },
						models: { default: { model: "minimax-coding-plan/MiniMax-M3" } },
					},
					codex: {
						executor: "acpx",
						acpx: { agent: "codex" },
						models: { default: { model: "gpt-5.4-mini" } },
					},
					opencodeExplicit: {
						executor: "acpx",
						acpx: { agent: "opencode", model_selection: "acp" },
						models: { default: { model: "minimax-coding-plan/MiniMax-M3" } },
					},
				},
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.value.targets.opencode?.acpx?.modelSelection).toBe("agent");
		expect(parsed.value.targets.codex?.acpx?.modelSelection).toBe("acp");
		expect(parsed.value.targets.opencodeExplicit?.acpx?.modelSelection).toBe("acp");
	});

	it("parses ACPX event capture configuration", () => {
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					background: {
						executor: "acpx",
						acpx: {
							agent: "codex",
							format: "json",
							captureEvents: true,
							maxCapturedEvents: 128,
							emptyResponseRetries: 9,
						},
						models: { default: { model: "gpt-5.4-mini" } },
					},
				},
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.value.targets.background?.acpx).toMatchObject({
			format: "json",
			captureEvents: true,
			maxCapturedEvents: 128,
			emptyResponseRetries: 3,
		});
	});

	it("parses OpenRouter reasoning controls on explicit targets", () => {
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					mercury: {
						executor: "openrouter",
						account: "openrouter-api",
						openrouter: {
							reasoning: {
								enabled: false,
								max_tokens: 0,
							},
						},
						models: {
							default: {
								model: "inception/mercury-2",
							},
						},
					},
				},
			},
		});

		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.value.targets.mercury?.openrouter?.reasoning).toEqual({
			enabled: false,
			maxTokens: 0,
		});
	});

	it("parses OpenRouter provider routing in camelCase and snake_case", () => {
		const camel = parseRoutingConfig({
			inference: {
				targets: {
					flash: {
						executor: "openrouter",
						account: "openrouter-api",
						openrouter: {
							provider: {
								order: ["deepinfra", "together"],
								only: ["deepinfra"],
								ignore: ["lambda"],
								allowFallbacks: false,
								requireParameters: true,
								dataCollection: "deny",
								quantizations: ["fp8", "fp16"],
								sort: "price",
								maxPrice: { prompt: 0.5, completion: "1.5" },
							},
						},
						models: { default: { model: "deepseek/deepseek-v4.1-flash-1017" } },
					},
				},
			},
		});
		expect(camel.ok).toBe(true);
		if (!camel.ok) return;
		expect(camel.value.targets.flash?.openrouter?.provider).toEqual({
			order: ["deepinfra", "together"],
			only: ["deepinfra"],
			ignore: ["lambda"],
			allow_fallbacks: false,
			require_parameters: true,
			data_collection: "deny",
			quantizations: ["fp8", "fp16"],
			sort: "price",
			max_price: { prompt: 0.5, completion: 1.5 },
		});

		const snake = parseRoutingConfig({
			inference: {
				targets: {
					flash: {
						executor: "openrouter",
						openrouter: {
							provider: {
								allow_fallbacks: true,
								require_parameters: false,
								data_collection: "allow",
								sort: { by: "throughput", partition: null },
							},
						},
						models: { default: { model: "deepseek/deepseek-v4.1-flash-1017" } },
					},
				},
			},
		});
		expect(snake.ok).toBe(true);
		if (!snake.ok) return;
		expect(snake.value.targets.flash?.openrouter?.provider).toEqual({
			allow_fallbacks: true,
			require_parameters: false,
			data_collection: "allow",
			sort: { by: "throughput", partition: null },
		});
	});

	it("rejects an invalid OpenRouter provider block instead of dropping the target", () => {
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					flash: {
						executor: "openrouter",
						openrouter: {
							provider: {
								quantizations: ["int3"],
								maxPrice: { prompt: -1 },
							},
						},
						models: { default: { model: "deepseek/deepseek-v4.1-flash-1017" } },
					},
					sorted: {
						executor: "openrouter",
						openrouter: { provider: { order: ["good", 7] } },
						models: { default: { model: "deepseek/deepseek-v4.1-flash-1017" } },
					},
					typed: {
						executor: "openrouter",
						openrouter: { provider: "price" },
						models: { default: { model: "deepseek/deepseek-v4.1-flash-1017" } },
					},
				},
			},
		});

		expect(parsed.ok).toBe(false);
		if ("error" in parsed) {
			const refs = (parsed.error.details?.issues as { ref: string }[]).map((issue) => issue.ref).sort();
			expect(refs).toEqual(["flash", "sorted", "typed"]);
			expect(parsed.error.message).toContain("targets.flash.openrouter");
			expect(parsed.error.message).toContain("targets.typed.openrouter");
		}
	});

	it("parses thinking controls on local OpenAI-compatible targets only", () => {
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					local: {
						executor: "openai-compatible",
						endpoint: "http://127.0.0.1:8000/v1",
						thinking: {
							format: "chat-template",
							budget_tokens: 2000,
							budgetField: "thinking_token_budget",
							chat_template_kwargs: { enable_thinking: { $var: "thinking.enabled" }, preserve_thinking: false },
						},
						models: { default: { model: "qwen3.8-27b" } },
					},
					badFormat: {
						executor: "llama-cpp",
						thinking: { format: "telepathy", budgetTokens: 10 },
						models: { default: { model: "x" } },
					},
					remote: {
						executor: "openrouter",
						account: "openrouter-api",
						thinking: { format: "qwen", budgetTokens: 10 },
						models: { default: { model: "inception/mercury-2" } },
					},
				},
			},
		});

		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.value.targets.local?.thinking).toEqual({
			format: "chat-template",
			budgetTokens: 2000,
			budgetField: "thinking_token_budget",
			chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" }, preserve_thinking: false },
		});
		expect(parsed.value.targets.badFormat?.thinking).toBeUndefined();
		expect(parsed.value.targets.remote?.thinking).toBeUndefined();
	});

	it("accepts pi-ai provider ids without duplicating its dynamic catalog", () => {
		const parsed = parseRoutingConfig({
			inference: {
				accounts: {
					codex: { kind: "subscription_session", providerFamily: "openai-codex" },
				},
				targets: {
					codex: {
						executor: "openai-codex",
						account: "codex",
						models: { default: { model: "gpt-5.4" } },
					},
				},
			},
		});

		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.value.targets.codex?.executor).toBe("openai-codex");
		expect(parsed.value.targets.codex?.kind).toBe("api");
	});

	it("does not allow explicit target overrides outside the agent roster", () => {
		const parsed = parseRoutingConfig({
			inference: {
				defaultPolicy: "auto",
				targets: {
					remote: {
						executor: "openrouter",
						endpoint: "https://openrouter.ai/api/v1",
						models: {
							sonnet: {
								model: "anthropic/claude-sonnet-4-6",
								reasoning: "medium",
								toolUse: true,
								streaming: true,
							},
						},
					},
					local: {
						executor: "ollama",
						endpoint: "http://127.0.0.1:11434",
						models: {
							gemma: {
								model: "gemma4",
								reasoning: "medium",
								streaming: true,
							},
						},
					},
				},
				policies: {
					auto: {
						mode: "automatic",
						defaultTargets: [makeRoutingTargetRef("remote", "sonnet"), makeRoutingTargetRef("local", "gemma")],
					},
				},
				agents: {
					rose: {
						defaultPolicy: "auto",
						roster: [makeRoutingTargetRef("local", "gemma")],
					},
				},
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;

		const decision = resolveRoutingDecision(
			parsed.value,
			{
				agentId: "rose",
				operation: "interactive",
				explicitTargets: [makeRoutingTargetRef("remote", "sonnet")],
			},
			{
				targets: {
					[makeRoutingTargetRef("remote", "sonnet")]: ready,
					[makeRoutingTargetRef("local", "gemma")]: ready,
				},
			},
		);
		expect(decision.ok).toBe(false);
		if (!("error" in decision)) {
			throw new Error("expected explicit target override outside roster to be rejected");
		}
		expect(decision.error.code).toBe("no-candidates");
	});
});

it("ignores obsolete sessionSynthesis bindings and routes internal session work through memoryExtraction", () => {
	const parsed = parseRoutingConfig({
		inference: {
			targets: {
				memory: { executor: "ollama", models: { default: { model: "qwen3:4b" } } },
				legacy: { executor: "llama-cpp", models: { default: { model: "qwen3:4b" } } },
			},
			policies: { auto: { mode: "automatic", defaultTargets: ["memory/default"] } },
			workloads: {
				memoryExtraction: { target: "memory/default" },
				sessionSynthesis: { target: "legacy/default" },
			},
			defaultPolicy: "auto",
		},
	});
	expect(parsed.ok).toBe(true);
	if (!parsed.ok) return;
	expect("sessionSynthesis" in (parsed.value.workloads ?? {})).toBe(false);
	const decision = resolveRoutingDecision(
		parsed.value,
		{ operation: "session_synthesis" },
		{
			targets: { "memory/default": ready, "legacy/default": ready },
		},
	);
	expect(decision.ok).toBe(true);
	if (decision.ok) expect(decision.value.targetRef).toBe("memory/default");
});

describe("routing reference validation (#1005)", () => {
	function validConfig() {
		const localRef = makeRoutingTargetRef("local", "default");
		const remoteRef = makeRoutingTargetRef("remote", "sonnet");
		return parseRoutingConfig({
			inference: {
				accounts: {
					anthropic: { kind: "api", providerFamily: "anthropic", credentialRef: "ANTHROPIC_API_KEY" },
				},
				targets: {
					local: {
						executor: "ollama",
						models: { default: { model: "gemma" } },
					},
					remote: {
						executor: "anthropic",
						account: "anthropic",
						models: { sonnet: { model: "claude-sonnet", toolUse: true } },
					},
				},
				policies: {
					auto: {
						mode: "automatic",
						defaultTargets: [remoteRef, localRef],
						fallbackTargets: [localRef],
						taskTargets: { code_reasoning: [remoteRef] },
						allow: [remoteRef, localRef],
					},
				},
				taskClasses: {
					interactive: { reasoning: "medium", preferredTargets: [remoteRef] },
					code_reasoning: { reasoning: "high" },
				},
				agents: {
					rose: {
						defaultPolicy: "auto",
						roster: [remoteRef, localRef],
						preferredTargets: { interactive: [remoteRef] },
						pinnedTargets: { interactive: remoteRef },
					},
				},
				workloads: {
					default: { policy: "auto", taskClass: "interactive" },
					memoryExtraction: { target: remoteRef },
				},
				defaultPolicy: "auto",
			},
		});
	}

	it("accepts a fully-resolved config with no issues", () => {
		const parsed = validConfig();
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(validateRoutingReferences(parsed.value)).toEqual([]);
	});

	it("refuses to load when defaultPolicy points at a renamed/missing policy", () => {
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					background: { executor: "acpx", acpx: { agent: "codex" }, models: { default: { model: "gpt" } } },
				},
				policies: {
					background: { mode: "automatic", defaultTargets: [makeRoutingTargetRef("background", "default")] },
				},
				defaultPolicy: "background-acpx",
			},
		});
		expect(parsed.ok).toBe(false);
		if (!("error" in parsed)) throw new Error("expected config parse failure");
		expect(parsed.error.code).toBe("invalid-config");
		expect(parsed.error.message).toContain('defaultPolicy="background-acpx"');
		expect(parsed.error.details?.issues).toHaveLength(1);
	});

	it("refuses to load when an openrouter target block is invalid instead of silently rerouting", () => {
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					dreaming: {
						executor: "openrouter",
						openrouter: { provider: { allowFallbacks: "yes" } },
						models: { default: { model: "deepseek/deepseek-v4.1-flash-1017" } },
					},
					fallback: { executor: "ollama", models: { default: { model: "gemma" } } },
				},
				policies: {
					background: {
						mode: "automatic",
						defaultTargets: [makeRoutingTargetRef("dreaming", "default")],
						fallbackTargets: [makeRoutingTargetRef("fallback", "default")],
					},
				},
				defaultPolicy: "background",
			},
		});
		expect(parsed.ok).toBe(false);
		if (!("error" in parsed)) throw new Error("expected config parse failure");
		expect(parsed.error.code).toBe("invalid-config");
		expect(parsed.error.message).toContain('targets.dreaming.openrouter="dreaming"');
		const issue = parsed.error.details?.issues?.[0] as { message: string } | undefined;
		expect(issue?.message).toContain("every routed call returns invalid-config");
		expect(issue?.message).not.toContain("dropped from routing");
		expect(parsed.error.details?.issues).toHaveLength(1);
	});

	it("reports a workload pin to a missing target as an error (#2378)", () => {
		const parsed = validConfig();
		if (!parsed.ok) return;
		const broken = {
			...parsed.value,
			workloads: { ...parsed.value.workloads, memoryExtraction: { target: "ghost/default" } },
		};
		const issues = validateRoutingReferences(broken);
		expect(
			issues.some(
				(i) => i.severity === "error" && i.field === "workloads.memoryExtraction.target" && i.ref === "ghost/default",
			),
		).toBe(true);
	});

	it("warns (but still loads) when a workload references a missing policy", () => {
		const parsed = validConfig();
		if (!parsed.ok) return;
		const broken = {
			...parsed.value,
			workloads: { ...parsed.value.workloads, default: { policy: "nope", taskClass: "interactive" } },
		};
		const issues = validateRoutingReferences(broken);
		expect(issues.every((i) => i.severity === "warning")).toBe(true);
		expect(issues.some((i) => i.field === "workloads.default.policy" && i.ref === "nope")).toBe(true);
	});

	it("warns (but still loads) when policy defaultTargets reference a missing target", () => {
		const parsed = validConfig();
		if (!parsed.ok) return;
		const broken = {
			...parsed.value,
			policies: {
				...parsed.value.policies,
				auto: { ...parsed.value.policies.auto, defaultTargets: ["ghost/default"] },
			},
		};
		const issues = validateRoutingReferences(broken);
		expect(issues.every((i) => i.severity === "warning")).toBe(true);
		expect(issues.some((i) => i.field === "policies.auto.defaultTargets" && i.ref === "ghost/default")).toBe(true);
	});

	it("warns when a target references a missing account", () => {
		const parsed = validConfig();
		if (!parsed.ok) return;
		const broken = {
			...parsed.value,
			targets: { ...parsed.value.targets, remote: { ...parsed.value.targets.remote, account: "ghost-account" } },
		};
		const issues = validateRoutingReferences(broken);
		expect(issues.every((i) => i.severity === "warning")).toBe(true);
		expect(issues.some((i) => i.field === "targets.remote.account" && i.ref === "ghost-account")).toBe(true);
	});

	it("warns on dangling agent roster / pinned / preferred references", () => {
		const parsed = validConfig();
		if (!parsed.ok) return;
		const broken = {
			...parsed.value,
			agents: {
				rose: {
					defaultPolicy: "ghost-policy",
					roster: ["ghost/default"],
					preferredTargets: { interactive: ["ghost2/default"] },
					pinnedTargets: { interactive: "ghost3/default" },
				},
			},
		};
		const issues = validateRoutingReferences(broken);
		const fields = issues.map((i) => i.field);
		expect(fields).toContain("agents.rose.defaultPolicy");
		expect(fields).toContain("agents.rose.roster");
		expect(fields).toContain("agents.rose.preferredTargets.interactive");
		expect(fields).toContain("agents.rose.pinnedTargets.interactive");
		expect(issues.every((i) => i.severity === "warning")).toBe(true);
	});

	it("collects multiple broken references at once instead of failing on the first", () => {
		const parsed = validConfig();
		if (!parsed.ok) return;
		const broken = {
			...parsed.value,
			workloads: {
				...parsed.value.workloads,
				memoryExtraction: { target: "ghost-a/default" },
				aggregateRecall: { target: "ghost-b/default" },
			},
			defaultPolicy: "ghost-policy",
		};
		const issues = validateRoutingReferences(broken);
		const refs = issues.map((i) => i.ref).sort();
		expect(refs).toEqual(["ghost-a/default", "ghost-b/default", "ghost-policy"]);
	});

	it("blocks config load for a stale explicit workload pin instead of routing via fallback (#2378)", () => {
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					real: { executor: "ollama", models: { default: { model: "gemma" } } },
				},
				policies: {
					auto: {
						mode: "automatic",
						defaultTargets: [makeRoutingTargetRef("real", "default")],
						fallbackTargets: [makeRoutingTargetRef("real", "default")],
					},
				},
				workloads: { memoryExtraction: { target: "ghost/default" } },
				defaultPolicy: "auto",
			},
		});
		expect(parsed.ok).toBe(false);
		if (!("error" in parsed)) return;
		expect(parsed.error.message).toContain("workloads.memoryExtraction.target");
	});

	it("warns on dangling taskClass keys in policy taskTargets / agent pinned/preferred", () => {
		const parsed = validConfig();
		if (!parsed.ok) return;
		const broken = {
			...parsed.value,
			policies: {
				...parsed.value.policies,
				auto: {
					...parsed.value.policies.auto,
					taskTargets: { code_reasining: [makeRoutingTargetRef("remote", "sonnet")] },
				},
			},
			agents: {
				rose: {
					...parsed.value.agents.rose,
					preferredTargets: { intaractive: [makeRoutingTargetRef("remote", "sonnet")] },
					pinnedTargets: { intaractive: makeRoutingTargetRef("remote", "sonnet") },
				},
			},
		};
		const issues = validateRoutingReferences(broken);
		const fields = issues.map((i) => i.field);
		expect(fields).toContain("policies.auto.taskTargets.code_reasining");
		expect(fields).toContain("agents.rose.preferredTargets.intaractive");
		expect(fields).toContain("agents.rose.pinnedTargets.intaractive");
		expect(issues.every((i) => i.severity === "warning")).toBe(true);
	});

	it("does not flag classifier-synthetic taskClass keys (hard_coding / local_sensitive)", () => {
		const parsed = validConfig();
		if (!parsed.ok) return;
		const remoteRef = makeRoutingTargetRef("remote", "sonnet");
		const cfg = {
			...parsed.value,
			policies: {
				...parsed.value.policies,
				auto: { ...parsed.value.policies.auto, taskTargets: { hard_coding: [remoteRef] } },
			},
			agents: {
				rose: { ...parsed.value.agents.rose, pinnedTargets: { local_sensitive: remoteRef } },
			},
		};
		const issues = validateRoutingReferences(cfg);
		expect(issues.filter((i) => i.field.includes("hard_coding") || i.field.includes("local_sensitive"))).toEqual([]);
	});

	it("tolerates a dangling defaultPolicy when no policies are declared (CLI no-legacy path)", () => {
		const parsed = parseRoutingConfig({
			inference: {
				defaultPolicy: "nonexistent",
				targets: { t: { executor: "ollama", models: { default: { model: "x" } } } },
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(validateRoutingReferences(parsed.value).filter((i) => i.field === "defaultPolicy")).toEqual([]);
	});

	it("does not flag agents.<id>.pinnedTargets.default (engine fallback pin key)", () => {
		const parsed = parseRoutingConfig({
			inference: {
				targets: { primary: { executor: "ollama", models: { fast: { model: "x" } } } },
				agents: { default: { pinnedTargets: { default: "primary/fast" } } },
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(validateRoutingReferences(parsed.value)).toEqual([]);
	});

	it("synthesizes a default policy when targets exist but no policies are configured (#1072)", () => {
		const backgroundRef = makeRoutingTargetRef("background", "default");
		const aggregationRef = makeRoutingTargetRef("aggregation", "default");
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					background: { executor: "ollama", models: { default: { model: "gemma3" } } },
					aggregation: { executor: "ollama", models: { default: { model: "gemma3" } } },
				},
				workloads: {
					memoryExtraction: { target: backgroundRef },
					aggregateRecall: { target: aggregationRef },
				},
			},
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.value.defaultPolicy).toBe("default");
		expect(parsed.value.policies.default?.defaultTargets).toEqual([backgroundRef, aggregationRef]);
		expect(validateRoutingReferences(parsed.value).filter((i) => i.severity === "error")).toEqual([]);
		const synthesis = resolveRoutingDecision(
			parsed.value,
			{ operation: "session_synthesis" },
			{ targets: { [backgroundRef]: ready } },
		);
		expect(synthesis.ok).toBe(true);
		if (!synthesis.ok) return;
		expect(synthesis.value.policyId).toBe("default");
		expect(synthesis.value.targetRef).toBe(backgroundRef);
		const explicit = resolveRoutingDecision(
			parsed.value,
			{ operation: "interactive", explicitTargets: [aggregationRef] },
			{ targets: { [aggregationRef]: ready } },
		);
		expect(explicit.ok).toBe(true);
		if (!explicit.ok) return;
		expect(explicit.value.policyId).toBe("default");
		expect(explicit.value.targetRef).toBe(aggregationRef);
	});
});

it("interactive chat inherits backend inference while preserving explicit overrides", () => {
	const parsed = parseRestrictedCompatibleRouting("http://127.0.0.1:1234/v1");
	expect(parsed.ok).toBe(true);
	if (!parsed.ok) return;
	const config = { ...parsed.value, workloads: { memoryExtraction: { target: compatibleTargetRef } } };
	const inherited = resolveRoutingDecision(
		config,
		{ operation: "interactive" },
		{ targets: { [compatibleTargetRef]: ready } },
	);
	expect(inherited.ok).toBe(true);
	if (inherited.ok) expect(inherited.value.targetRef).toBe(compatibleTargetRef);
	const overridden = resolveRoutingDecision(
		{ ...config, workloads: { ...config.workloads, interactive: { target: "missing/default" } } },
		{ operation: "interactive" },
		{ targets: { [compatibleTargetRef]: ready } },
	);
	expect(overridden.ok).toBe(false);
});

describe("routing containers", () => {
	const containers = [
		"accounts",
		"targets",
		"providers",
		"policies",
		"taskClasses",
		"task_classes",
		"workloads",
		"agents",
	];

	it("rejects a container that is not a mapping", () => {
		for (const [field, raw] of [
			["inference", { inference: "nonsense" }],
			["inference", { inference: ["x"] }],
			...containers.map((key) => [key, { inference: { [key]: ["x"] } }] as const),
		] as const) {
			const parsed = parseRoutingConfig(raw);
			expect(parsed.ok, field).toBe(false);
			if ("error" in parsed) expect(parsed.error.message).toContain(`${field}="not a mapping"`);
		}
	});

	it("accepts missing and empty containers and the top-level agent roster", () => {
		for (const raw of [
			{},
			{ inference: null },
			{ inference: {} },
			...containers.flatMap((key) => [{ inference: { [key]: null } }, { inference: { [key]: {} } }]),
			{ agents: ["x"] },
		]) {
			expect(parseRoutingConfig(raw).ok, JSON.stringify(raw)).toBe(true);
		}
	});
});
