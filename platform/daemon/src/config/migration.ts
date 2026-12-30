import { accessSync, constants, realpathSync } from "node:fs";
import { type FileHandle, open, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	attempt,
	attemptAsync,
	CURRENT_CONFIG_VERSION,
	findYamlProblem,
	parseRoutingConfig,
	parseRuntimeYaml,
	type RoutingConfig,
	resolveAgentConfigFile,
	yamlProblemAt,
} from "@signet/core";
import { atomicFileWrite } from "@signet/core/private-state";
import {
	type Document,
	isAlias,
	isCollection,
	isMap,
	isNode,
	isPair,
	isScalar,
	isSeq,
	type Node,
	parseDocument,
	visit,
	type YAMLMap,
} from "yaml";
import { logger } from "../runtime/logging/logger";
import { parseSnapshot, readConfigSource, type RuntimeConfigSnapshot } from "./memory-config";

interface MigrationLog {
	readonly mutations: string[];
	readonly warnings: string[];
}

type MigrationStep = (doc: Document, log: MigrationLog) => void;

function trailingComment(node: unknown): string {
	if (!isCollection(node)) return "";
	const last = node.items.at(-1);
	return joinComments(trailingComment(isPair(last) ? last.value : last), node.comment);
}

function joinComments(...comments: readonly (string | null | undefined)[]): string {
	return comments.filter(Boolean).join("\n");
}

function removeKey(map: YAMLMap, key: string, label: string, mutations: string[] = []): void {
	const index = map.items.findIndex((pair) => isScalar(pair.key) && pair.key.value === key);
	if (index < 0) return;
	const comment = trailingComment(map.items[index]?.value);
	map.items.splice(index, 1);
	const next = map.items[index]?.key;
	if (comment && isNode(next)) next.commentBefore = joinComments(comment, next.commentBefore);
	else if (comment) map.comment = joinComments(comment, map.comment);
	mutations.push(`removed ${label}.${key}`);
}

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

function enableLegacyDefaults(doc: Document, { mutations }: MigrationLog): void {
	for (const path of LEGACY_DEFAULT_ON_PATHS) {
		if (doc.getIn(path) !== false) continue;
		doc.setIn(path, true);
		mutations.push(`${path.join(".")}: false → true`);
	}
}

function foldExecutors(doc: Document, { mutations }: MigrationLog): void {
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
			mutations.push(`inference.${block}: executor ${executor} → acpx (agent: ${agent})`);
		}
	}
}

const LEGACY_HARNESS_AGENT: Readonly<Record<string, string>> = {
	"claude-code": "claude",
	codex: "codex",
	opencode: "opencode",
	kimi: "kimi",
};
const LEGACY_ACCOUNTS: Readonly<Record<string, string>> = {
	openrouter: "OPENROUTER_API_KEY",
	anthropic: "ANTHROPIC_API_KEY",
};
const LEGACY_EXECUTORS = ["acpx", "anthropic", "openrouter", "ollama", "llama-cpp", "openai-compatible"];
const LEGACY_TARGET = "legacy-extraction";
const LEGACY_SYNTHESIS_TARGET = "legacy-synthesis";
const CONFIGURE_ROUTE =
	"Add a target with a model under inference.targets and set inference.workloads.memoryExtraction.target to it.";

interface LegacyRoute {
	readonly provider: string;
	readonly model: string;
	readonly endpoint?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordAt(value: unknown, key: string): Record<string, unknown> {
	const child = isRecord(value) ? value[key] : undefined;
	return isRecord(child) ? child : {};
}

function text(value: unknown): string {
	return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

function effectiveRouting(doc: Document): RoutingConfig | null {
	const parsed = attempt(() => parseRoutingConfig(parseRuntimeYaml(doc.toString({ lineWidth: 0 }))));
	return parsed?.ok ? parsed.value : null;
}

type RoutingEntry = readonly ["accounts" | "targets" | "taskClasses" | "workloads", string];

function routingWithout(config: RoutingConfig, entries: readonly RoutingEntry[]) {
	const others = (section: RoutingEntry[0]) =>
		Object.fromEntries(
			Object.entries(config[section] ?? {}).filter(
				([name]) => !entries.some((entry) => entry[0] === section && entry[1] === name),
			),
		);
	const refs = (list: readonly string[] = []) =>
		list.filter((ref) => !entries.some(([section, name]) => section === "targets" && ref.startsWith(`${name}/`)));
	return {
		enabled: config.enabled,
		defaultPolicy: config.defaultPolicy,
		accounts: others("accounts"),
		targets: others("targets"),
		taskClasses: others("taskClasses"),
		workloads: others("workloads"),
		agents: config.agents,
		policies: Object.entries(config.policies).map(([name, policy]) => ({
			...policy,
			name,
			defaultTargets: refs(policy.defaultTargets),
			fallbackTargets: refs(policy.fallbackTargets),
		})),
	};
}

function refersTo(config: RoutingConfig, [section, name]: RoutingEntry): boolean {
	const written = JSON.stringify(config);
	if (section === "targets") return written.includes(`"${name}/`);
	return section === "taskClasses" && written.includes(`"${name}"`);
}

function changeRouting(
	doc: Document,
	{
		added = [],
		removed = [],
	}: { readonly added?: readonly RoutingEntry[]; readonly removed?: readonly RoutingEntry[] },
	edit: (draft: Document) => void,
): boolean {
	const before = effectiveRouting(doc);
	const draft = doc.clone();
	const after = attempt(() => {
		edit(draft);
		return effectiveRouting(draft);
	});
	if (!after) return false;
	const present = ([section, name]: RoutingEntry): boolean => Object.hasOwn(after[section] ?? {}, name);
	if (!added.every(present) || removed.some((entry) => refersTo(after, entry))) return false;
	if (before) {
		if (removed.some(present)) return false;
		const touched = [...added, ...removed];
		const { enabled, policies, defaultPolicy } = Object.keys(before.targets).length === 0 ? before : after;
		const kept = routingWithout({ ...after, enabled, policies, defaultPolicy }, touched);
		if (!isDeepStrictEqual(kept, routingWithout(before, touched))) return false;
	}
	edit(doc);
	return true;
}

function hasRoutingDecisions(doc: Document, routing: RoutingConfig): boolean {
	const root: unknown = doc.toJS();
	const source = isRecord(root) && isRecord(root.inference) ? root.inference : root;
	if (!isRecord(source)) return false;
	return (
		source.enabled === false ||
		Boolean(source.defaultPolicy ?? source.default_policy) ||
		Object.keys(recordAt(source, "policies")).length > 0 ||
		(source !== root && Object.keys(routing.agents).length > 0) ||
		Object.keys(routing.taskClasses).length > 0 ||
		routing.workloads?.memoryExtraction !== undefined
	);
}

function legacyTarget(
	{ provider, model, endpoint }: LegacyRoute,
	account: string | null,
	agent: string | null = LEGACY_HARNESS_AGENT[provider] ?? null,
): Record<string, unknown> {
	return {
		executor: agent ? "acpx" : provider,
		...(agent ? { acpx: { agent } } : {}),
		...(account ? { account } : {}),
		...(endpoint === undefined ? {} : { endpoint }),
		models: { default: { model, reasoning: "medium" } },
	};
}

function readLegacyRoute(doc: Document): LegacyRoute | null {
	const pipeline = recordAt(recordAt(doc.toJS(), "memory"), "pipelineV2");
	const extraction = recordAt(pipeline, "extraction");
	const flat = {
		provider: text(pipeline.extractionProvider),
		model: text(pipeline.extractionModel),
		endpoint: text(pipeline.extractionEndpoint) || text(pipeline.extractionBaseUrl),
	};
	const nested = {
		provider: text(extraction.provider),
		model: text(extraction.model),
		endpoint: text(extraction.endpoint) || text(extraction.baseUrl) || text(extraction.base_url),
	};
	const [first, other] = flat.provider || !nested.provider ? [flat, nested] : [nested, flat];
	const second = other.provider && other.provider !== first.provider ? null : other;
	const model = first.model || second?.model || "";
	const endpoint = first.endpoint || second?.endpoint;
	if (first.provider === "none" || !(first.provider || model || endpoint)) return null;
	return { provider: first.provider || "llama-cpp", model, endpoint: endpoint || undefined };
}

function addLegacyRoute(doc: Document, route: LegacyRoute, mutations: string[]): string | null {
	if (!LEGACY_HARNESS_AGENT[route.provider] && !LEGACY_EXECUTORS.includes(route.provider)) {
		return "They name an unsupported provider.";
	}
	if (!route.model) return "They do not name one provider with a model.";
	const routing = effectiveRouting(doc);
	if (routing === null) return "The existing routing is invalid and was left as it was.";
	if (hasRoutingDecisions(doc, routing)) return "Your own routing was left as it was.";
	const written = doc.toString();
	const freeName = (base: string): string => {
		let name = base;
		for (let copy = 2; written.includes(name); copy += 1) name = `${base}-${copy}`;
		return name;
	};
	const credentialRef = LEGACY_ACCOUNTS[route.provider];
	const account = credentialRef ? freeName(`legacy-${route.provider}`) : null;
	const name = freeName(LEGACY_TARGET);
	const target = legacyTarget(route, account);
	const added: RoutingEntry[] = [
		["targets", name],
		["workloads", "memoryExtraction"],
	];
	if (account) added.push(["accounts", account]);
	const converted = changeRouting(doc, { added }, (draft) => {
		const add = (section: string, key: string, value: unknown): void => {
			for (const path of [["inference"], ["inference", section]]) {
				const node = draft.getIn(path, true);
				if (node !== undefined && !(isScalar(node) && node.value === null)) continue;
				const map = draft.createNode({});
				if (isScalar(node)) map.commentBefore = joinComments(node.commentBefore, node.comment);
				draft.setIn(path, map);
			}
			draft.setIn(["inference", section, key], draft.createNode(value));
		};
		if (account) add("accounts", account, { kind: "api", providerFamily: route.provider, credentialRef });
		add("targets", name, target);
		add("workloads", "memoryExtraction", { target: `${name}/default` });
	});
	if (!converted) return "Adding them would change or break your routing, which was left as it was.";
	mutations.push(`memoryExtraction -> inference.targets.${name} (executor: ${target.executor})`);
	return null;
}

function warnNotConverted(doc: Document, warnings: string[], reason: string): void {
	if (effectiveRouting(doc)?.workloads?.memoryExtraction) return;
	warnings.push(
		`The old memory extraction settings were removed and not converted. ${reason} They are in the .bak copy beside this file. ${CONFIGURE_ROUTE}`,
	);
}

function migrateLegacyRouting(doc: Document, log: MigrationLog): void {
	const pipeline = doc.getIn(["memory", "pipelineV2"], true);
	if (!isMap(pipeline)) return;
	const route = readLegacyRoute(doc);
	const problem = route && addLegacyRoute(doc, route, log.mutations);
	if (problem) warnNotConverted(doc, log.warnings, problem);

	const strength = pipeline.get("extractionStrength");
	if (strength !== undefined && strength !== null) {
		const extraction = pipeline.get("extraction", true);
		if (isMap(extraction)) extraction.set("strength", strength);
		else pipeline.set("extraction", doc.createNode({ strength }));
		log.mutations.push("moved memory.pipelineV2.extractionStrength -> extraction.strength");
	}
	removeKey(pipeline, "extractionStrength", "memory.pipelineV2", log.mutations);
	removeRetiredSettings(doc, log.mutations);
}

function isGeneratedEmptyTarget(target: unknown): boolean {
	if (!isRecord(target)) return false;
	const { executor, endpoint } = target;
	const { model } = recordAt(recordAt(target, "models"), "default");
	if (typeof executor !== "string" || executor === "command" || executor === "none") return false;
	if (typeof model !== "string" || model.trim() !== "") return false;
	if (endpoint !== undefined && typeof endpoint !== "string") return false;
	const account = LEGACY_ACCOUNTS[executor] ? `legacy-${executor}` : null;
	const agents = [null, ...(executor === "acpx" ? Object.values(LEGACY_HARNESS_AGENT) : [])];
	return agents.some(
		(agent) =>
			JSON.stringify(legacyTarget({ provider: executor, model, endpoint }, account, agent)) === JSON.stringify(target),
	);
}

function ownMap(doc: Document, ...path: readonly string[]): YAMLMap | null {
	const nodes = [doc.contents, ...path.map((_, index) => doc.getIn(path.slice(0, index + 1), true))];
	if (nodes.some((node) => !isMap(node) || node.anchor || node.tag)) return null;
	const map = nodes.at(-1);
	return isMap(map) ? map : null;
}

function untouchedValue(doc: Document, map: YAMLMap | null, key: string): unknown {
	const pair = map?.items.find((item) => isScalar(item.key) && item.key.value === key);
	if (!pair || !isNode(pair.key) || !isNode(pair.value)) return undefined;
	let edited = false;
	const inspect = (_: unknown, node: Node): void => {
		if (node.comment || node.commentBefore || node.tag || isAlias(node) || node.anchor) edited = true;
	};
	visit(pair.key, { Node: inspect });
	visit(pair.value, { Node: inspect });
	return edited ? undefined : pair.value.toJS(doc);
}

function removeEmptyTargets(doc: Document, { mutations, warnings }: MigrationLog): void {
	if (effectiveRouting(doc)) return;
	const targets = ownMap(doc, "inference", "targets");
	const workloads = ownMap(doc, "inference", "workloads");
	const generated = [
		[LEGACY_TARGET, "memoryExtraction"],
		[LEGACY_SYNTHESIS_TARGET, "sessionSynthesis"],
	].filter(
		([target, workload]) =>
			isGeneratedEmptyTarget(untouchedValue(doc, targets, target)) &&
			isDeepStrictEqual(untouchedValue(doc, workloads, workload), { target: `${target}/default` }),
	);
	const removed = generated.map(([target]) => target);
	const repaired =
		removed.length > 0 &&
		changeRouting(
			doc,
			{
				removed: generated.flatMap(([target, workload]): RoutingEntry[] => [
					["targets", target],
					["workloads", workload],
				]),
			},
			(draft) => {
				for (const [target, workload] of generated) {
					draft.deleteIn(["inference", "targets", target]);
					draft.deleteIn(["inference", "workloads", workload]);
				}
				const inference = draft.get("inference", true);
				const rest = draft.getIn(["inference", "targets"], true);
				if (isMap(inference) && isMap(rest) && rest.items.length === 0) removeKey(inference, "targets", "inference");
			},
		);
	if (!repaired) return;
	mutations.push(...removed.map((target) => `removed inference.targets.${target}`));
	warnings.push(
		`Removed a generated memory extraction target that had no model. If memory extraction has no other route: ${CONFIGURE_ROUTE}`,
	);
}

function removeSessionSynthesisRoute(doc: Document, { mutations, warnings }: MigrationLog): void {
	const retired: RoutingEntry[] = [
		["workloads", "sessionSynthesis"],
		["targets", LEGACY_SYNTHESIS_TARGET],
		["taskClasses", "session_synthesis"],
	];
	const entries = retired.filter((entry) => doc.hasIn(["inference", ...entry]));
	if (entries.length === 0) return;
	const changed = changeRouting(doc, { removed: entries }, (draft) => {
		for (const [section, name] of entries) {
			const map = draft.getIn(["inference", section], true);
			if (isMap(map)) removeKey(map, name, `inference.${section}`);
		}
	});
	if (changed) mutations.push(...entries.map((entry) => `removed inference.${entry.join(".")}`));
	else
		warnings.push(
			"Retired session synthesis routing was left as it was, because removing it would change your routing.",
		);
}

const RETIRED_PIPELINE_KEYS = [
	"synthesis",
	"allowRemoteProviders",
	"extractionProvider",
	"extractionModel",
	"extractionEndpoint",
	"extractionBaseUrl",
	"extractionFallbackProvider",
	"extractionCommand",
	"writeGate",
	"durability",
	"writeGateEnabled",
	"writeGateThreshold",
	"writeGateContinuityDiscount",
] as const;

const RETIRED_EXTRACTION_KEYS = [
	"provider",
	"model",
	"endpoint",
	"baseUrl",
	"base_url",
	"fallbackProvider",
	"allowRemoteProviders",
	"command",
] as const;

function removeRetiredSettings(doc: Document, mutations: string[]): void {
	for (const [path, keys] of [
		[["memory"], ["synthesis"]],
		[["memory", "pipelineV2"], RETIRED_PIPELINE_KEYS],
		[["memory", "pipelineV2", "extraction"], RETIRED_EXTRACTION_KEYS],
	] as const) {
		const map = doc.getIn(path, true);
		if (isMap(map)) for (const key of keys) removeKey(map, key, path.join("."), mutations);
	}
}

function migrateEmbeddingBaseUrl(doc: Document, { mutations, warnings }: MigrationLog): void {
	const block = doc.getIn(["embedding"], true);
	if (!isMap(block) || !block.has("baseUrl")) return;
	const alias = block.get("baseUrl", true);
	if (!block.has("base_url")) {
		block.set("base_url", alias);
		mutations.push("embedding.baseUrl → base_url");
	} else if (String(block.get("base_url")) !== String(alias)) {
		warnings.push("Embedding config contains conflicting endpoint keys; keeping base_url");
	}
	removeKey(block, "baseUrl", "embedding", mutations);
	removeKey(block, "endpoint", "embedding", mutations);
}

function removeRetiredPipelineKeys(doc: Document, { mutations, warnings }: MigrationLog): void {
	const route = readLegacyRoute(doc);
	const kept = mutations.length;
	removeRetiredSettings(doc, mutations);
	if (route && mutations.length > kept)
		warnNotConverted(doc, warnings, "This version of the file no longer uses them.");
}

function moveHookBudget(doc: Document, { mutations }: MigrationLog): void {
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
	[11, removeEmptyTargets],
	[5, migrateLegacyRouting],
	[6, removeSessionSynthesisRoute],
	[8, migrateEmbeddingBaseUrl],
	[10, moveHookBudget],
	[11, removeRetiredPipelineKeys],
];

function isVersionPair(pair: unknown): boolean {
	return isPair(pair) && isScalar(pair.key) && pair.key.value === "configVersion";
}

function configVersions(doc: Document): readonly number[] {
	if (!isMap(doc.contents)) return [];
	return doc.contents.items.filter(isVersionPair).map((pair) => {
		const value = isScalar(pair.value) ? Number(pair.value.value) : Number.NaN;
		return Number.isInteger(value) ? value : 0;
	});
}

function restampVersion(doc: Document, text: string): string | null {
	const pairs = isMap(doc.contents) ? doc.contents.items.filter(isVersionPair) : [];
	const value = pairs[0]?.value;
	if (pairs.length !== 1 || !isScalar(value) || typeof value.value !== "number" || !value.range) return null;
	return `${text.slice(0, value.range[0])}${CURRENT_CONFIG_VERSION}${text.slice(value.range[1])}`;
}

function stampCurrentVersion(doc: Document): void {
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

async function backUpConfig(path: string, version: number, text: string, mode: number): Promise<string> {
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
			return backup;
		}
		const flag = constants.O_RDONLY | constants.O_NOFOLLOW;
		if ((await attemptAsync(() => readFile(backup, { encoding: "utf-8", flag }))) === text) return backup;
	}
}

function upgradeConfig(doc: Document, text: string, version: number, log: MigrationLog): string {
	const restamped = restampVersion(doc, text);
	stampCurrentVersion(doc);
	const original = doc.toString({ lineWidth: 0 });
	for (const [step, apply] of STEPS) {
		if (version < step) apply(doc, log);
	}
	const upgraded = doc.toString({ lineWidth: 0 });
	if (!effectiveRouting(doc)) {
		log.warnings.push(
			`The inference section is invalid, so model calls fail. It was left as it was. Check inference.targets.${LEGACY_TARGET} and every other target for a missing model.`,
		);
	}
	return upgraded === original && restamped !== null ? restamped : upgraded;
}

function planConfigMigration(path: string, text: string) {
	const doc = parseDocument(text, { uniqueKeys: false, prettyErrors: false, logLevel: "silent" });
	const duplicate = findDuplicateKey(doc.contents);
	const problem =
		findYamlProblem(doc, text) ?? (duplicate === null ? null : yamlProblemAt(text, "duplicate key", duplicate));
	if (problem !== null) throw new Error(`${path}: ${problem}`);
	if (doc.contents !== null && !isMap(doc.contents)) throw new Error(`${path}: configuration must be a mapping`);
	const versions = configVersions(doc);
	const version = versions.length > 0 ? Math.min(...versions) : 0;
	if (versions.length === 1 && version >= CURRENT_CONFIG_VERSION) return null;
	const log: MigrationLog = { mutations: [], warnings: [] };
	const migrated = attempt(() => upgradeConfig(doc, text, version, log));
	if (migrated === undefined) throw new Error(`${path}: the file could not be rewritten and was left unchanged`);
	return { version, migrated: text.includes("\r\n") ? migrated.replace(/\r?\n/g, "\r\n") : migrated, log };
}

function canSaveConfig(path: string): boolean {
	const writable = attempt(() => {
		for (const file of [path, realpathSync(path)]) accessSync(dirname(file), constants.W_OK | constants.X_OK);
		return true;
	});
	return writable ?? false;
}

export function readStartupConfig(workspace: string): RuntimeConfigSnapshot {
	const { path, source } = readConfigSource(workspace);
	const migration = path === undefined ? null : attempt(() => planConfigMigration(path, source));
	return parseSnapshot(workspace, path, path && migration && canSaveConfig(path) ? migration.migrated : source);
}

export async function migrateAgentConfig(workspace: string): Promise<void> {
	const path = resolveAgentConfigFile(workspace);
	if (path === null) return;
	const text = await readFile(path, "utf-8");
	const migration = planConfigMigration(path, text);
	if (migration === null) return;
	const { version, migrated, log } = migration;
	const backup = await backUpConfig(path, version, text, (await stat(path)).mode & 0o777);
	await atomicFileWrite(path, migrated);
	for (const warning of log.warnings) logger.warn("config-migration", warning, { file: path, backup });
	logger.info("config-migration", "Migrated agent.yaml", {
		file: path,
		from: version,
		to: CURRENT_CONFIG_VERSION,
		mutations: log.mutations,
	});
}
