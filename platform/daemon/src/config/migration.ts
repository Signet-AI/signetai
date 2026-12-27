import { constants } from "node:fs";
import { type FileHandle, open, readFile, stat } from "node:fs/promises";
import {
	attemptAsync,
	CURRENT_CONFIG_VERSION,
	findYamlProblem,
	resolveAgentConfigFile,
	yamlProblemAt,
} from "@signet/core";
import { atomicFileWrite } from "@signet/core/private-state";
import { type Document, isMap, isNode, isPair, isScalar, isSeq, parseDocument } from "yaml";
import { logger } from "../runtime/logging/logger";

type MigrationStep = (doc: Document.Parsed, mutations: string[], path: string) => void;

const LEGACY_DEFAULT_ON_PATHS = [
	["memory", "pipelineV2", "semanticContradictionEnabled"],
	["memory", "pipelineV2", "graphEnabled"],
	["memory", "pipelineV2", "rerankerEnabled"],
	["memory", "pipelineV2", "autonomousEnabled"],
	["memory", "pipelineV2", "allowUpdateDelete"],
	["memory", "pipelineV2", "graph", "enabled"],
	["memory", "pipelineV2", "reranker", "enabled"],
	["memory", "pipelineV2", "autonomous", "enabled"],
	["search", "rehearsal_enabled"],
] as const;

function enableLegacyDefaults(doc: Document.Parsed, mutations: string[]): void {
	for (const path of LEGACY_DEFAULT_ON_PATHS) {
		if (doc.getIn(path) !== false) continue;
		doc.setIn(path, true);
		mutations.push(`${path.join(".")}: false → true`);
	}
}

function foldExecutors(doc: Document.Parsed, mutations: string[]): void {
	for (const block of ["targets", "providers"]) {
		const targets = doc.getIn(["inference", block], true);
		if (!isMap(targets)) continue;
		for (const pair of targets.items) {
			if (!isPair(pair) || !isMap(pair.value)) continue;
			const target = pair.value;
			const executor = String(target.get("executor") ?? "");
			const agent = LEGACY_HARNESS_AGENT[executor];
			if (!agent) continue;
			if (!target.has("acpx")) target.set("acpx", doc.createNode({ agent }));
			target.set("executor", "acpx");
			mutations.push(`inference.${block}.${String(pair.key)}.executor: ${executor} → acpx (agent: ${agent})`);
		}
	}
}

const LEGACY_FLAT_KEYS = [
	"extractionProvider",
	"extractionModel",
	"extractionEndpoint",
	"extractionBaseUrl",
	"extractionFallbackProvider",
	"extractionStrength",
] as const;

const LEGACY_FLAT_ROUTING_KEYS = [
	"extractionProvider",
	"extractionModel",
	"extractionEndpoint",
	"extractionBaseUrl",
	"extractionFallbackProvider",
] as const;

const LEGACY_HARNESS_AGENT: Readonly<Record<string, string>> = {
	"claude-code": "claude",
	codex: "codex",
	opencode: "opencode",
	kimi: "kimi",
};
function legacyAccountFor(provider: string): { name: string; family: string; cred: string } | null {
	if (provider === "openrouter") return { name: "legacy-openrouter", family: "openrouter", cred: "OPENROUTER_API_KEY" };
	if (provider === "anthropic") return { name: "legacy-anthropic", family: "anthropic", cred: "ANTHROPIC_API_KEY" };
	return null;
}

function legacyExecutorFor(provider: string): { executor: string; acpxAgent?: string } | null {
	const acpxAgent = LEGACY_HARNESS_AGENT[provider];
	if (acpxAgent) return { executor: "acpx", acpxAgent };
	if (["acpx", "anthropic", "openrouter", "ollama", "llama-cpp", "openai-compatible"].includes(provider)) {
		return { executor: provider };
	}
	return null;
}

function migrateLegacyRouting(doc: Document.Parsed, mutations: string[], path: string): void {
	const pipeline = doc.getIn(["memory", "pipelineV2"], true);
	const extraction = doc.getIn(["memory", "pipelineV2", "extraction"], true);
	const synthesis = doc.getIn(["memory", "pipelineV2", "synthesis"], true);
	const hasLegacyFlatKeys = isMap(pipeline) && LEGACY_FLAT_KEYS.some((key) => pipeline.has(key));
	const hasLegacyFlatRouting = isMap(pipeline) && LEGACY_FLAT_ROUTING_KEYS.some((key) => pipeline.has(key));
	const hasSynthesisBlock = isMap(pipeline) && pipeline.has("synthesis");
	const hasNestedLegacyRouting =
		(isMap(extraction) &&
			["provider", "model", "endpoint", "baseUrl", "base_url"].some((key) => extraction.has(key))) ||
		(isMap(synthesis) && ["provider", "model", "endpoint", "baseUrl", "base_url"].some((key) => synthesis.has(key)));

	if (!hasNestedLegacyRouting && !hasLegacyFlatKeys && !hasSynthesisBlock) return;

	if (hasSynthesisBlock && isMap(pipeline)) {
		pipeline.delete("synthesis");
		mutations.push("removed memory.pipelineV2.synthesis");
	}

	if (hasNestedLegacyRouting || hasLegacyFlatRouting) {
		const inference =
			doc.getIn(["inference"], true) ?? doc.setIn(["inference"], doc.createNode({})) ?? doc.getIn(["inference"], true);
		if (!isMap(inference)) {
			doc.setIn(["inference"], doc.createNode({}));
		}
		if (!doc.getIn(["inference", "targets"], true)) {
			doc.setIn(["inference", "targets"], doc.createNode({}));
		}
		if (!doc.getIn(["inference", "accounts"], true)) {
			doc.setIn(["inference", "accounts"], doc.createNode({}));
		}
		if (!doc.getIn(["inference", "workloads"], true)) {
			doc.setIn(["inference", "workloads"], doc.createNode({}));
		}
	}

	const existingWorkloads = doc.getIn(["inference", "workloads"], true);
	const existingTargets = doc.getIn(["inference", "targets"], true);
	const existingExtractionBinding = isMap(existingWorkloads)
		? existingWorkloads.get("memoryExtraction", true)
		: undefined;
	const canonicalTargetRef = isMap(existingExtractionBinding)
		? String(existingExtractionBinding.get("target", true) ?? "")
		: "";
	const canonicalTargetName = canonicalTargetRef.split("/", 1)[0] ?? "";
	const hasCanonicalExtractionRoute =
		isMap(existingTargets) && canonicalTargetName !== "" && existingTargets.has(canonicalTargetName);

	function compileTarget(
		providerValue: unknown,
		modelValue: unknown,
		endpointValue: unknown,
		targetName: string,
	): boolean {
		const rawProvider = String(providerValue ?? "").trim();
		const provider = rawProvider || (modelValue != null || endpointValue != null ? "llama-cpp" : "");
		if (!provider || provider === "none") return false;
		const executor = legacyExecutorFor(provider);
		if (!executor) {
			logger.warn("config-migration", "Legacy inference provider requires manual reconfiguration", {
				provider,
				target: targetName,
				file: path,
				note: "The legacy routing fields were preserved; configure an inference.targets entry.",
			});
			return false;
		}

		const model = String(modelValue ?? "");
		const endpoint = String(endpointValue ?? "");
		const acct = legacyAccountFor(provider);
		if (acct) {
			doc.setIn(
				["inference", "accounts", acct.name],
				doc.createNode({
					kind: "api",
					providerFamily: acct.family,
					credentialRef: acct.cred,
				}),
			);
		}
		const targetNode = doc.createNode({
			executor: executor.executor,
			...(executor.acpxAgent ? { acpx: { agent: executor.acpxAgent } } : {}),
			...(acct ? { account: acct.name } : {}),
			...(endpoint ? { endpoint } : {}),
			models: { default: { model, reasoning: "medium" } },
		});
		doc.setIn(["inference", "targets", targetName], targetNode);
		doc.setIn(
			["inference", "workloads", "memoryExtraction"],
			doc.createNode({
				target: `${targetName}/default`,
			}),
		);
		mutations.push(`memoryExtraction -> inference.targets.${targetName} (executor: ${executor.executor})`);
		return true;
	}

	const flatProvider = isMap(pipeline) ? pipeline.get("extractionProvider", true) : undefined;
	const flatModel = isMap(pipeline) ? pipeline.get("extractionModel", true) : undefined;
	const flatEndpoint = isMap(pipeline)
		? (pipeline.get("extractionEndpoint", true) ?? pipeline.get("extractionBaseUrl", true))
		: undefined;
	const flatProviderText = String(flatProvider ?? "").trim();
	let compiledFlat = false;
	if (hasLegacyFlatRouting && !hasCanonicalExtractionRoute) {
		compiledFlat = compileTarget(flatProvider, flatModel, flatEndpoint, "legacy-extraction");
	}
	if (
		!hasCanonicalExtractionRoute &&
		(!hasLegacyFlatRouting || (!compiledFlat && flatProviderText !== "none")) &&
		hasNestedLegacyRouting &&
		isMap(extraction)
	) {
		compileTarget(
			extraction.get("provider", true),
			extraction.get("model", true),
			extraction.get("endpoint", true) ?? extraction.get("baseUrl", true) ?? extraction.get("base_url", true),
			"legacy-extraction",
		);
	}
	function nullRoutingKeys(node: ReturnType<typeof doc.getIn>, label: string): void {
		if (!isMap(node)) return;
		const provider = String(node.get("provider", true) ?? "").trim();
		if (provider && provider !== "none" && !legacyExecutorFor(provider)) return;
		for (const key of ["provider", "model", "endpoint", "fallbackProvider", "command", "baseUrl", "base_url"]) {
			if (node.has(key)) {
				node.delete(key);
				mutations.push(`removed memory.pipelineV2.${label}.${key}`);
			}
		}
	}
	nullRoutingKeys(extraction, "extraction");

	if (isMap(pipeline)) {
		const flatStrength = pipeline.get("extractionStrength");
		if (flatStrength !== undefined && flatStrength !== null) {
			const canonicalExtraction = isMap(extraction) ? extraction : doc.createNode({ strength: flatStrength });
			if (!isMap(extraction)) {
				pipeline.set("extraction", canonicalExtraction);
			} else {
				canonicalExtraction.set("strength", flatStrength);
			}
			mutations.push("moved memory.pipelineV2.extractionStrength -> extraction.strength");
		}
		const flatProviderText = String(pipeline.get("extractionProvider", true) ?? "").trim();
		const canRemoveFlatRouting =
			!flatProviderText ||
			flatProviderText === "none" ||
			legacyExecutorFor(flatProviderText) !== null ||
			hasCanonicalExtractionRoute;
		for (const key of LEGACY_FLAT_KEYS) {
			if (!pipeline.has(key)) continue;
			if (key !== "extractionStrength" && !canRemoveFlatRouting) continue;
			pipeline.delete(key);
			mutations.push(`removed memory.pipelineV2.${key}`);
		}
	}
}
function removeSessionSynthesisRoute(doc: Document.Parsed, mutations: string[]): void {
	for (const [path, label] of [
		[["inference", "workloads"], "sessionSynthesis"],
		[["inference", "targets"], "legacy-synthesis"],
		[["inference", "taskClasses"], "session_synthesis"],
	] as const) {
		const node = doc.getIn(path, true);
		if (!isMap(node) || !node.has(label)) continue;
		node.delete(label);
		mutations.push(`removed ${path.join(".")}.${label}`);
	}
}

const RETIRED_EXTRACTION_WRITER_KEYS = [
	"writeGate",
	"durability",
	"writeGateEnabled",
	"writeGateThreshold",
	"writeGateContinuityDiscount",
] as const;

const RETIRED_MEMORY_ROUTING_KEYS = [
	"allowRemoteProviders",
	"extractionProvider",
	"extractionModel",
	"extractionEndpoint",
	"extractionBaseUrl",
	"extractionFallbackProvider",
	"extractionCommand",
] as const;

function removeRetiredMemoryPipelineRouting(doc: Document.Parsed, mutations: string[]): void {
	const memory = doc.getIn(["memory"], true);
	if (isMap(memory) && memory.has("synthesis")) {
		memory.delete("synthesis");
		mutations.push("removed memory.synthesis");
	}

	const pipeline = doc.getIn(["memory", "pipelineV2"], true);
	if (!isMap(pipeline)) return;

	if (pipeline.has("synthesis")) {
		pipeline.delete("synthesis");
		mutations.push("removed memory.pipelineV2.synthesis");
	}
	const flatProvider = String(pipeline.get("extractionProvider", true) ?? "").trim();
	const preserveFlatRouting =
		flatProvider !== "" && flatProvider !== "none" && legacyExecutorFor(flatProvider) === null;
	for (const key of RETIRED_MEMORY_ROUTING_KEYS) {
		if (!pipeline.has(key)) continue;
		if (preserveFlatRouting && key !== "allowRemoteProviders") continue;
		pipeline.delete(key);
		mutations.push(`removed memory.pipelineV2.${key}`);
	}
	const extraction = pipeline.get("extraction", true);
	if (!isMap(extraction)) return;

	const nestedProvider = String(extraction.get("provider", true) ?? "").trim();
	const preserveNestedRouting =
		nestedProvider !== "" && nestedProvider !== "none" && legacyExecutorFor(nestedProvider) === null;
	for (const key of [
		"provider",
		"model",
		"endpoint",
		"baseUrl",
		"base_url",
		"fallbackProvider",
		"allowRemoteProviders",
		"command",
	]) {
		if (!extraction.has(key)) continue;
		if (preserveNestedRouting && key !== "allowRemoteProviders") continue;
		extraction.delete(key);
		mutations.push(`removed memory.pipelineV2.extraction.${key}`);
	}
}

function migrateEmbeddingBaseUrl(doc: Document.Parsed, mutations: string[], path: string): void {
	const block = doc.getIn(["embedding"], true);
	if (!isMap(block) || !block.has("baseUrl")) return;
	const alias = block.get("baseUrl", true);
	if (!block.has("base_url")) {
		block.set("base_url", alias);
		mutations.push("embedding.baseUrl → base_url");
	} else if (String(block.get("base_url")) !== String(alias)) {
		logger.warn("config-migration", "Embedding config contains conflicting endpoint keys; keeping base_url", {
			file: path,
		});
	}
	block.delete("baseUrl");
	block.delete("endpoint");
}

function removeRetiredPipelineKeys(doc: Document.Parsed, mutations: string[]): void {
	removeRetiredMemoryPipelineRouting(doc, mutations);
	const pipeline = doc.getIn(["memory", "pipelineV2"], true);
	if (!isMap(pipeline)) return;
	for (const key of RETIRED_EXTRACTION_WRITER_KEYS) {
		if (!pipeline.has(key)) continue;
		pipeline.delete(key);
		mutations.push(`removed memory.pipelineV2.${key}`);
	}
}

function moveHookBudget(doc: Document.Parsed, mutations: string[]): void {
	const guardrails = doc.getIn(["memory", "pipelineV2", "guardrails"], true);
	const hooks = doc.getIn(["hooks"], true);
	if (!isMap(guardrails) || !isMap(hooks)) return;
	const budget = guardrails.get("contextBudgetChars");
	const submit = hooks.get("userPromptSubmit", true);
	const ownLimit = isMap(submit) ? (submit.get("maxInjectChars") ?? null) : null;
	if (typeof budget !== "number" || ownLimit !== null) return;
	const limit = Math.max(200, Math.min(100_000, budget));
	if (isMap(submit)) submit.set("maxInjectChars", limit);
	else hooks.set("userPromptSubmit", doc.createNode({ maxInjectChars: limit }));
	guardrails.delete("contextBudgetChars");
	mutations.push("memory.pipelineV2.guardrails.contextBudgetChars → hooks.userPromptSubmit.maxInjectChars");
}

const STEPS: readonly (readonly [number, MigrationStep])[] = [
	[2, enableLegacyDefaults],
	[3, foldExecutors],
	[5, migrateLegacyRouting],
	[6, removeSessionSynthesisRoute],
	[8, migrateEmbeddingBaseUrl],
	[9, removeRetiredPipelineKeys],
	[10, moveHookBudget],
];

function isVersionPair(pair: unknown): boolean {
	return isPair(pair) && isScalar(pair.key) && pair.key.value === "configVersion";
}

function configVersions(doc: Document.Parsed): readonly number[] {
	if (!isMap(doc.contents)) return [];
	return doc.contents.items.filter(isVersionPair).map((pair) => {
		const value = isScalar(pair.value) ? Number(pair.value.value) : Number.NaN;
		return Number.isInteger(value) ? value : 0;
	});
}

function stampCurrentVersion(doc: Document.Parsed): void {
	if (isMap(doc.contents)) {
		const first = doc.contents.items.findIndex(isVersionPair);
		doc.contents.items = doc.contents.items.filter((pair, index) => index === first || !isVersionPair(pair));
	}
	doc.set("configVersion", CURRENT_CONFIG_VERSION);
}

function findDuplicateKey(node: unknown, top = true): number | null {
	if (isMap(node)) {
		const seen = new Set<string>();
		for (const pair of node.items) {
			const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
			if (seen.has(key) && !(top && key === "configVersion")) return isNode(pair.key) ? (pair.key.range?.[0] ?? 0) : 0;
			seen.add(key);
			const nested = findDuplicateKey(pair.value, false);
			if (nested !== null) return nested;
		}
	} else if (isSeq(node)) {
		for (const item of node.items) {
			const nested = findDuplicateKey(item, false);
			if (nested !== null) return nested;
		}
	}
	return null;
}

async function createExclusive(path: string, mode: number): Promise<FileHandle | null> {
	try {
		return await open(path, "wx", mode);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") return null;
		throw error;
	}
}

async function backUpConfig(path: string, version: number, text: string, mode: number): Promise<void> {
	for (let copy = 0; ; copy += 1) {
		const backup = `${path}.v${version}${copy === 0 ? "" : `.${copy}`}.bak`;
		const handle = await createExclusive(backup, mode);
		if (handle !== null) {
			try {
				await handle.writeFile(text, "utf-8");
				await handle.sync();
			} finally {
				await handle.close();
			}
			return;
		}
		const flag = constants.O_RDONLY | constants.O_NOFOLLOW;
		if ((await attemptAsync(() => readFile(backup, { encoding: "utf-8", flag }))) === text) return;
	}
}

export async function migrateAgentConfig(workspace: string): Promise<void> {
	const path = resolveAgentConfigFile(workspace);
	if (path === null) return;
	const text = await readFile(path, "utf-8");
	const doc = parseDocument(text, { uniqueKeys: false, prettyErrors: false });
	const duplicate = findDuplicateKey(doc.contents);
	const problem =
		findYamlProblem(doc, text) ?? (duplicate === null ? null : yamlProblemAt(text, "duplicate key", duplicate));
	if (problem !== null) throw new Error(`${path}: ${problem}`);
	if (doc.contents !== null && !isMap(doc.contents)) throw new Error(`${path}: configuration must be a mapping`);
	const versions = configVersions(doc);
	const version = versions.length > 0 ? Math.min(...versions) : 0;
	if (versions.length === 1 && version >= CURRENT_CONFIG_VERSION) return;
	const mutations: string[] = [];
	for (const [step, apply] of STEPS) {
		if (version < step) apply(doc, mutations, path);
	}
	stampCurrentVersion(doc);
	const migrated = doc.toString({ lineWidth: 0 });
	await backUpConfig(path, version, text, (await stat(path)).mode & 0o777);
	await atomicFileWrite(path, text.includes("\r\n") ? migrated.replace(/\r?\n/g, "\r\n") : migrated);
	logger.info("config-migration", "Migrated agent.yaml", {
		file: path,
		from: version,
		to: CURRENT_CONFIG_VERSION,
		mutations,
	});
}
