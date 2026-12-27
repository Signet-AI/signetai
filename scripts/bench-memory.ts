#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { parseRoutingConfig } from "../platform/core/src/routing";
import { printableUrl } from "../memorybench/src/utils/url";

const repoRoot = resolve(join(dirname(fileURLToPath(import.meta.url)), ".."));
const openRouterBaseUrl = "https://openrouter.ai/api/v1";
const openRouterExtractionModel = "inception/mercury-2";
const memorybenchCommands = new Set([
	"run",
	"compare",
	"ingest",
	"search",
	"test",
	"status",
	"list-questions",
	"show-failures",
	"serve",
	"help",
]);

export type BenchProfile = "rules" | "dreaming" | "supermemory-parity";

function isBenchProfile(value: string | undefined): value is BenchProfile {
	return value === "rules" || value === "dreaming" || value === "supermemory-parity";
}

interface ParsedArgs {
	passthrough: string[];
	build: boolean;
	dryRun: boolean;
	full: boolean;
	ingestOpenRouter: boolean;
	keepWorkspace: boolean;
	localOnly: boolean;
	port?: number;
	profile: BenchProfile;
	reset: boolean;
	workspace?: string;
}

function parseArgs(raw: string[]): ParsedArgs {
	const passthrough: string[] = [];
	let build = process.env.SIGNET_BENCH_SKIP_BUILD !== "1";
	let dryRun = false;
	let full = process.env.SIGNET_BENCH_FULL === "1";
	let ingestOpenRouter = process.env.SIGNET_BENCH_INGEST_OPENROUTER === "1";
	let keepWorkspace = process.env.SIGNET_BENCH_KEEP_WORKSPACE === "1";
	let localOnly = false;
	let port: number | undefined;
	let profile: BenchProfile = isBenchProfile(process.env.SIGNET_BENCH_PROFILE)
		? process.env.SIGNET_BENCH_PROFILE
		: "dreaming";
	let reset = process.env.SIGNET_BENCH_RESUME !== "1";
	let workspace: string | undefined;

	for (let i = 0; i < raw.length; i++) {
		const arg = raw[i];
		if (arg === "--no-build") {
			build = false;
		} else if (arg === "--dry-run") {
			dryRun = true;
		} else if (arg === "--full") {
			full = true;
		} else if (arg === "--ingest-openrouter") {
			ingestOpenRouter = true;
		} else if (arg === "--keep-workspace") {
			keepWorkspace = true;
		} else if (arg === "--local-only") {
			localOnly = true;
		} else if (arg === "--workspace") {
			const next = raw[++i];
			if (!next) throw new Error("--workspace requires a path");
			workspace = resolve(next);
			keepWorkspace = true;
		} else if (arg === "--port") {
			const next = raw[++i];
			const parsed = Number.parseInt(next ?? "", 10);
			if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
				throw new Error(`Invalid --port value: ${next}`);
			}
			port = parsed;
		} else if (arg === "--profile") {
			const next = raw[++i];
			if (!isBenchProfile(next)) {
				throw new Error("--profile must be rules, dreaming, or supermemory-parity");
			}
			profile = next;
		} else if (arg === "--reset") {
			reset = true;
		} else if (arg === "--resume") {
			reset = false;
		} else {
			passthrough.push(arg);
		}
	}

	return {
		passthrough,
		build,
		dryRun,
		full,
		ingestOpenRouter,
		keepWorkspace,
		localOnly,
		port,
		profile,
		reset,
		workspace,
	};
}

function getMemoryBenchCommand(raw: string[]): string {
	return raw.length > 0 && memorybenchCommands.has(raw[0]) ? raw[0] : "run";
}

function hasSelection(args: string[]): boolean {
	return args.some(
		(arg) =>
			arg === "--limit" ||
			arg === "-l" ||
			arg === "--sample" ||
			arg === "-s" ||
			arg === "--question-id" ||
			arg === "--question-ids-file" ||
			arg === "-q",
	);
}

function hasOption(args: string[], long: string, short?: string): boolean {
	return args.some(
		(arg) =>
			arg === long ||
			(short !== undefined && arg === short) ||
			arg.startsWith(`${long}=`) ||
			(short !== undefined && arg.startsWith(`${short}=`)),
	);
}

async function findFreePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const server = net.createServer();
		server.unref();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (!address || typeof address === "string") {
				server.close(() => reject(new Error("Could not resolve free port")));
				return;
			}
			const port = address.port;
			server.close(() => resolvePort(port));
		});
	});
}

function printableArgs(args: readonly string[]): string {
	return args.map((arg) => (arg.includes("://") ? printableUrl(arg) : arg)).join(" ");
}

function run(command: string, args: string[], env?: NodeJS.ProcessEnv, cwd = repoRoot): Promise<void> {
	return new Promise((resolveRun, reject) => {
		const child = spawn(command, args, {
			cwd,
			env: env ?? process.env,
			stdio: "inherit",
		});
		child.on("error", reject);
		child.on("exit", (code, signal) => {
			if (code === 0) {
				resolveRun();
			} else {
				reject(new Error(`${command} ${printableArgs(args)} failed with ${signal ?? code}`));
			}
		});
	});
}

async function waitForHealth(baseUrl: string, timeoutMs: number): Promise<void> {
	const started = Date.now();
	let lastError = "not ready";

	while (Date.now() - started < timeoutMs) {
		try {
			const response = await fetch(`${baseUrl}/health`);
			if (response.ok) {
				const body = (await response.json()) as {
					status?: string;
					db?: boolean;
				};
				if (body.status === "healthy" && body.db === true) return;
				lastError = JSON.stringify(body);
			} else {
				lastError = `${response.status} ${response.statusText}`;
			}
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
		await Bun.sleep(500);
	}

	throw new Error(`Timed out waiting for isolated Signet daemon: ${lastError}`);
}

export interface BenchModelConfig {
	readonly model: string;
	readonly endpoint: string;
	readonly providerFamily: string;
}

export const BENCH_CREDENTIAL_ENV = "SIGNET_BENCH_DREAMING_API_KEY";
const BENCH_ACCOUNT = "memorybench";
const ZAI_CODING_ENDPOINT = "https://open.bigmodel.cn/api/coding/paas/v4";
const BENCH_EMBEDDING_PROVIDER = "native";

export function resolveBenchModel(env: NodeJS.ProcessEnv = process.env): BenchModelConfig {
	const providerFamily = env.SIGNET_BENCH_DREAMING_PROVIDER_FAMILY?.trim() || "zai-coding-cn";
	const openrouter = providerFamily === "openrouter";
	return {
		model:
			env.SIGNET_BENCH_DREAMING_MODEL?.trim() || (openrouter ? "deepseek/deepseek-v4.1-flash-1017" : "glm-5.3-flash"),
		endpoint: env.SIGNET_BENCH_DREAMING_ENDPOINT?.trim() || (openrouter ? openRouterBaseUrl : ZAI_CODING_ENDPOINT),
		providerFamily,
	};
}

export function benchApiKeyEnv(providerFamily: string): string {
	return providerFamily === "openrouter" ? "OPENROUTER_API_KEY" : "ZAI_API_KEY";
}

export function resolveBenchApiKey(env: NodeJS.ProcessEnv, providerFamily: string): string {
	return env[BENCH_CREDENTIAL_ENV]?.trim() || env[benchApiKeyEnv(providerFamily)]?.trim() || "";
}

export function buildSetupArgs(agentsDir: string, port: number, model: BenchModelConfig): string[] {
	return [
		"surfaces/cli/src/cli.ts",
		"setup",
		"--path",
		agentsDir,
		"--non-interactive",
		"--name",
		"memorybench",
		"--skip-git",
		"--embedding-provider",
		BENCH_EMBEDDING_PROVIDER,
		"--extraction-provider",
		"openai-compatible",
		"--extraction-model",
		model.model,
		"--extraction-endpoint",
		model.endpoint,
		"--disable-graphiq",
		"--remote-url",
		`http://127.0.0.1:${port}`,
	];
}

export function isLocalEndpoint(value: string): boolean {
	let hostname: string;
	try {
		hostname = new URL(value).hostname.toLowerCase();
	} catch {
		return false;
	}
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

const SUBSCRIPTION_PROVIDER_FAMILIES: ReadonlySet<string> = new Set(["openai-codex"]);

export function benchUsesSubscription(providerFamily: string): boolean {
	return SUBSCRIPTION_PROVIDER_FAMILIES.has(providerFamily);
}

export function attachBenchCredential(agentsDir: string, providerFamily: string): void {
	const path = join(agentsDir, "agent.yaml");
	const config = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
	const inference = config.inference as Record<string, unknown> | undefined;
	const targets = inference?.targets as Record<string, Record<string, unknown>> | undefined;
	const target = inference?.defaultPolicy === "background" ? targets?.background : undefined;
	if (!inference || !target) {
		throw new Error("Signet setup did not write the expected background inference target");
	}
	inference.accounts = {
		...(inference.accounts as Record<string, unknown> | undefined),
		[BENCH_ACCOUNT]: benchUsesSubscription(providerFamily)
			? { kind: "subscription_session", providerFamily }
			: { kind: "api", providerFamily, credentialRef: BENCH_CREDENTIAL_ENV },
	};
	target.account = BENCH_ACCOUNT;
	target.privacy = "restricted_remote";
	if (providerFamily !== "openai-compatible") {
		target.executor = providerFamily;
		delete target.endpoint;
	}
	writeFileSync(path, stringifyYaml(config));
}

export function benchDreamingConcurrency(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.SIGNET_BENCH_DREAMING_CONCURRENCY;
	if (raw === undefined || raw.trim() === "") return 6;
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 1 || parsed > 256) {
		throw new Error("SIGNET_BENCH_DREAMING_CONCURRENCY must be an integer from 1 to 256");
	}
	return parsed;
}

export function setBenchDreamingConcurrency(agentsDir: string, passes: number): void {
	const path = join(agentsDir, "agent.yaml");
	const config = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
	const memory = (config.memory ?? {}) as Record<string, unknown>;
	const dreaming = (memory.dreaming ?? {}) as Record<string, unknown>;
	const pipeline = (memory.pipelineV2 ?? {}) as Record<string, unknown>;
	const worker = (pipeline.worker ?? {}) as Record<string, unknown>;
	const llmConcurrency = Math.min(256, passes + 2);
	if (dreaming.maxConcurrentPasses === passes && worker.maxLlmConcurrency === llmConcurrency) return;
	config.memory = {
		...memory,
		dreaming: { ...dreaming, maxConcurrentPasses: passes },
		pipelineV2: { ...pipeline, worker: { ...worker, maxLlmConcurrency: llmConcurrency } },
	};
	writeFileSync(path, stringifyYaml(config));
}

export function benchRecallTranscriptEvidenceLimit(env: NodeJS.ProcessEnv = process.env): number | undefined {
	const raw = env.SIGNET_BENCH_RECALL_TRANSCRIPT_EVIDENCE_LIMIT?.trim();
	if (raw === undefined || raw === "") return undefined;
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 0 || parsed > 5) {
		throw new Error("SIGNET_BENCH_RECALL_TRANSCRIPT_EVIDENCE_LIMIT must be an integer from 0 to 5");
	}
	return parsed;
}

export function setBenchRecallTranscriptEvidenceLimit(agentsDir: string, limit: number | undefined): void {
	const path = join(agentsDir, "agent.yaml");
	const config = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
	const search = (config.search ?? {}) as Record<string, unknown>;
	if (limit === undefined) {
		if (!("transcript_evidence_limit" in search)) return;
		const { transcript_evidence_limit: _stale, ...rest } = search;
		if (Object.keys(rest).length > 0) config.search = rest;
		else delete config.search;
	} else if (search.transcript_evidence_limit !== limit) {
		config.search = { ...search, transcript_evidence_limit: limit };
	} else return;
	writeFileSync(path, stringifyYaml(config));
}

export function benchDreamingCodemode(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
	const raw = env.SIGNET_BENCH_DREAMING_CODEMODE?.trim();
	if (raw === undefined || raw === "") return undefined;
	if (raw === "1" || raw === "true") return true;
	if (raw === "0" || raw === "false") return false;
	throw new Error("SIGNET_BENCH_DREAMING_CODEMODE must be 1, 0, true, or false");
}

export function setBenchDreamingCodemode(agentsDir: string, enabled: boolean | undefined): void {
	if (enabled === undefined) return;
	const path = join(agentsDir, "agent.yaml");
	const config = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
	const memory = (config.memory ?? {}) as Record<string, unknown>;
	const dreaming = (memory.dreaming ?? {}) as Record<string, unknown>;
	if (dreaming.codemode === enabled) return;
	config.memory = { ...memory, dreaming: { ...dreaming, codemode: enabled } };
	writeFileSync(path, stringifyYaml(config));
}

export function benchDreamingMaxOutputTokens(env: NodeJS.ProcessEnv = process.env): number | undefined {
	const raw = env.SIGNET_BENCH_DREAMING_MAX_OUTPUT_TOKENS?.trim();
	if (raw === undefined || raw === "") return undefined;
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 1_000 || parsed > 1_000_000) {
		throw new Error("SIGNET_BENCH_DREAMING_MAX_OUTPUT_TOKENS must be an integer from 1000 to 1000000");
	}
	return parsed;
}

export function setBenchDreamingMaxOutputTokens(agentsDir: string, maxOutputTokens: number | undefined): void {
	if (maxOutputTokens === undefined) return;
	const path = join(agentsDir, "agent.yaml");
	const config = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
	const memory = (config.memory ?? {}) as Record<string, unknown>;
	const dreaming = (memory.dreaming ?? {}) as Record<string, unknown>;
	if (dreaming.maxOutputTokens === maxOutputTokens) return;
	config.memory = { ...memory, dreaming: { ...dreaming, maxOutputTokens } };
	writeFileSync(path, stringifyYaml(config));
}

export function benchDreamingTimeoutMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
	const raw = env.SIGNET_BENCH_DREAMING_TIMEOUT_MS?.trim();
	if (raw === undefined || raw === "") return undefined;
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 30_000 || parsed > 1_800_000) {
		throw new Error("SIGNET_BENCH_DREAMING_TIMEOUT_MS must be an integer from 30000 to 1800000");
	}
	return parsed;
}

export function setBenchDreamingTimeout(agentsDir: string, timeout: number | undefined): void {
	if (timeout === undefined) return;
	const path = join(agentsDir, "agent.yaml");
	const config = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
	const memory = (config.memory ?? {}) as Record<string, unknown>;
	const dreaming = (memory.dreaming ?? {}) as Record<string, unknown>;
	if (dreaming.timeout === timeout) return;
	config.memory = { ...memory, dreaming: { ...dreaming, timeout } };
	writeFileSync(path, stringifyYaml(config));
}

export function benchDreamingThinking(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | undefined {
	const raw = env.SIGNET_BENCH_DREAMING_THINKING?.trim();
	if (raw === undefined || raw === "") return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("SIGNET_BENCH_DREAMING_THINKING must be a JSON object");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("SIGNET_BENCH_DREAMING_THINKING must be a JSON object");
	}
	if (typeof (parsed as { format?: unknown }).format !== "string") {
		throw new Error("SIGNET_BENCH_DREAMING_THINKING needs a format");
	}
	return parsed as Record<string, unknown>;
}

export function setBenchDreamingThinking(agentsDir: string, thinking: Record<string, unknown> | undefined): void {
	if (thinking === undefined) return;
	const path = join(agentsDir, "agent.yaml");
	const config = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
	const inference = config.inference as Record<string, unknown> | undefined;
	const targets = inference?.targets as Record<string, Record<string, unknown>> | undefined;
	const target = inference?.defaultPolicy === "background" ? targets?.background : undefined;
	if (!target) throw new Error("Signet setup did not write the expected background inference target");
	target.thinking = thinking;
	writeFileSync(path, stringifyYaml(config));
}

export function benchDreamingOpenRouter(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | undefined {
	const raw = env.SIGNET_BENCH_DREAMING_OPENROUTER?.trim();
	if (raw === undefined || raw === "") return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("SIGNET_BENCH_DREAMING_OPENROUTER must be a JSON object");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("SIGNET_BENCH_DREAMING_OPENROUTER must be a JSON object");
	}
	for (const key of Object.keys(parsed)) {
		if (key !== "reasoning" && key !== "provider") {
			throw new Error(`SIGNET_BENCH_DREAMING_OPENROUTER has an unknown key: ${key}`);
		}
	}
	return parsed as Record<string, unknown>;
}

export function setBenchDreamingOpenRouter(agentsDir: string, openrouter: Record<string, unknown> | undefined): void {
	if (openrouter === undefined) return;
	const path = join(agentsDir, "agent.yaml");
	const config = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
	const inference = config.inference as Record<string, unknown> | undefined;
	const targets = inference?.targets as Record<string, Record<string, unknown>> | undefined;
	const target = inference?.defaultPolicy === "background" ? targets?.background : undefined;
	if (!target) throw new Error("Signet setup did not write the expected background inference target");
	target.openrouter = { ...(target.openrouter as Record<string, unknown> | undefined), ...openrouter };
	writeFileSync(path, stringifyYaml(config));
}

export function benchDreamingPolicies(env: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
	const file = env.SIGNET_BENCH_DREAMING_POLICIES_FILE?.trim();
	if (file === undefined || file === "") return undefined;
	const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("SIGNET_BENCH_DREAMING_POLICIES_FILE must hold a JSON object of pass type to policy text");
	}
	const policies: Record<string, string> = {};
	for (const [type, text] of Object.entries(parsed)) {
		if (type !== "hygiene" && type !== "content" && type !== "combined") {
			throw new Error(`SIGNET_BENCH_DREAMING_POLICIES_FILE has an unknown pass type: ${type}`);
		}
		if (typeof text !== "string" || !text.trim()) {
			throw new Error(`SIGNET_BENCH_DREAMING_POLICIES_FILE needs non-empty text for ${type}`);
		}
		if (text.length > 64_000) {
			throw new Error(`SIGNET_BENCH_DREAMING_POLICIES_FILE has more than 64,000 characters for ${type}`);
		}
		policies[type] = text;
	}
	return policies;
}

export function setBenchDreamingPolicies(agentsDir: string, policies: Record<string, string> | undefined): void {
	if (policies === undefined) return;
	const path = join(agentsDir, "agent.yaml");
	const config = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
	const memory = (config.memory ?? {}) as Record<string, unknown>;
	const dreaming = (memory.dreaming ?? {}) as Record<string, unknown>;
	config.memory = { ...memory, dreaming: { ...dreaming, policies } };
	writeFileSync(path, stringifyYaml(config));
}

export function benchDreamingContextWindow(env: NodeJS.ProcessEnv = process.env): number | undefined {
	const raw = env.SIGNET_BENCH_DREAMING_CONTEXT_WINDOW?.trim();
	if (raw === undefined || raw === "") return undefined;
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 8_192 || parsed > 2_000_000) {
		throw new Error("SIGNET_BENCH_DREAMING_CONTEXT_WINDOW must be an integer from 8192 to 2000000");
	}
	return parsed;
}

export function setBenchDreamingContextWindow(agentsDir: string, contextWindow: number | undefined): void {
	if (contextWindow === undefined) return;
	const path = join(agentsDir, "agent.yaml");
	const config = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
	const inference = config.inference as Record<string, unknown> | undefined;
	const targets = inference?.targets as Record<string, Record<string, unknown>> | undefined;
	const target = inference?.defaultPolicy === "background" ? targets?.background : undefined;
	const models = target?.models as Record<string, Record<string, unknown>> | undefined;
	if (!models || Object.keys(models).length === 0) {
		throw new Error("Signet setup did not write the expected background inference target");
	}
	for (const model of Object.values(models)) model.contextWindow = contextWindow;
	writeFileSync(path, stringifyYaml(config));
}

export function pinnedBunMismatch(
	packageManager: unknown,
	version: string = Bun.version,
	execPath: string = process.execPath,
): string | null {
	const pinned = typeof packageManager === "string" ? /^bun@(.+)$/.exec(packageManager)?.[1] : undefined;
	if (pinned === undefined || pinned === version) return null;
	return `MemoryBench needs the pinned Bun ${pinned}, but this is Bun ${version} at ${execPath}. A bun from an ancestor node_modules/.bin can shadow it under "bun run"; run "bun scripts/bench-memory.ts" with the pinned bun instead.`;
}

export function loadEnvFile(path: string, env: NodeJS.ProcessEnv = process.env): void {
	if (!existsSync(path)) return;
	for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
		const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
		if (!match || env[match[1]] !== undefined) continue;
		env[match[1]] = match[2].replace(/^(["'])(.*)\1$/, "$2");
	}
}

function isSetUp(agentsDir: string): boolean {
	return existsSync(join(agentsDir, "agent.yaml")) && existsSync(join(agentsDir, "data", "signet.db"));
}

function hasProvider(args: string[]): boolean {
	return hasOption(args, "--provider", "-p");
}

function hasBenchmark(args: string[]): boolean {
	return hasOption(args, "--benchmark", "-b");
}

function hasRunId(args: string[]): boolean {
	return hasOption(args, "--run-id", "-r");
}

function hasFromPhase(args: string[]): boolean {
	return hasOption(args, "--from-phase", "-f");
}

function isContinuationCommand(command: string, args: string[]): boolean {
	return (
		command === "run" &&
		!hasProvider(args) &&
		!hasBenchmark(args) &&
		(hasRunId(args) || (hasFromPhase(args) && Boolean(process.env.SIGNET_BENCH_RUN_ID)))
	);
}

function cliOptionValues(args: readonly string[], long: string, short: string): string[] {
	const values: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (arg === long || arg === short) {
			const next = args[++i];
			if (next !== undefined) values.push(next);
		} else if (arg.startsWith(`${long}=`)) {
			values.push(arg.slice(long.length + 1));
		} else if (arg.startsWith(`${short}=`)) {
			values.push(arg.slice(short.length + 1));
		}
	}
	return values;
}

function selectedBenchmark(args: string[]): string {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (arg === "-b" || arg === "--benchmark") return args[i + 1] ?? "longmemeval";
		if (arg.startsWith("--benchmark=")) return arg.slice("--benchmark=".length);
		if (arg.startsWith("-b=")) return arg.slice("-b=".length);
	}
	return "longmemeval";
}

function cliOptionValue(args: readonly string[], long: string, short: string): string | undefined {
	const values = cliOptionValues(args, long, short);
	return values.length > 0 ? values[values.length - 1] : undefined;
}

export function resolveBenchRunId(raw: string[], profile: BenchProfile): string {
	const command = getMemoryBenchCommand(raw);
	const args = command === raw[0] ? raw.slice(1) : raw;
	return (
		cliOptionValue(args, "--run-id", "-r") ||
		process.env.SIGNET_BENCH_RUN_ID ||
		`signet-${profile}-${selectedBenchmark(args)}-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "Z")}`
	);
}

export function buildMemoryBenchArgs(
	raw: string[],
	full: boolean,
	profile: ParsedArgs["profile"],
	reset: boolean,
	runId: string = resolveBenchRunId(raw, profile),
): string[] {
	const command = getMemoryBenchCommand(raw);
	const args = command === raw[0] ? raw.slice(1) : raw;

	if (command !== "run" && command !== "ingest") return [command, ...args];

	const provider =
		profile === "supermemory-parity"
			? "signet-supermemory-parity"
			: profile === "dreaming"
				? "signet-dreaming"
				: "signet";
	const continuation = isContinuationCommand(command, args);
	const defaults: string[] = [];

	if (!continuation && !hasProvider(args)) defaults.push("-p", provider);
	if (!continuation && !hasBenchmark(args)) defaults.push("-b", "longmemeval");
	if (!hasRunId(args)) defaults.push("-r", runId);
	if (!continuation && reset && !hasOption(args, "--force")) defaults.push("--force");

	if (command === "run" && !hasOption(args, "--judge", "-j")) {
		const judge = process.env.SIGNET_BENCH_JUDGE;
		if (!continuation || judge) defaults.push("-j", judge || "glm-5.3-flash");
	}
	if (command === "run" && !hasOption(args, "--answering-model", "-m")) {
		const answeringModel = process.env.SIGNET_BENCH_ANSWERING_MODEL;
		if (!continuation || answeringModel) defaults.push("-m", answeringModel || "glm-5.3-flash");
	}
	if (!continuation && !full && !hasSelection(args)) {
		defaults.push("--sample", process.env.SIGNET_BENCH_SAMPLE_PER_TYPE || "1");
	}

	return [command, ...defaults, ...args];
}

export interface OpenRouterEndpointSnapshot {
	readonly provider_name?: string;
	readonly tag?: string;
	readonly quantization?: string;
	readonly context_length?: number;
	readonly pricing?: Record<string, unknown>;
}

export interface OpenRouterSnapshot {
	readonly timestamp: string;
	readonly key: Record<string, number> | { readonly error: string };
	readonly endpoints: Record<string, readonly OpenRouterEndpointSnapshot[] | { readonly error: string }>;
}

export function openRouterApiBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
	return env.SIGNET_BENCH_OPENROUTER_BASE_URL?.trim() || openRouterBaseUrl;
}

const OPENROUTER_MODEL_PREFIX = "openrouter:";

export function openRouterSnapshotApiKey(env: NodeJS.ProcessEnv): string {
	return env.OPENROUTER_API_KEY?.trim() || "";
}

export function openRouterSnapshotModels(
	env: NodeJS.ProcessEnv,
	dreaming: readonly Pick<PlannedModel, "model" | "provider">[],
	args: readonly string[] = [],
	planned?: MemoryBenchPlan,
): string[] {
	const models = new Set(dreaming.filter(({ provider }) => provider === "openrouter").map(({ model }) => model));
	if (planned) {
		for (const role of [planned.extraction, planned.answering, planned.judge]) {
			if (role?.provider === "openrouter") models.add(role.model);
		}
		return [...models];
	}
	for (const name of ["SIGNET_BENCH_ANSWERING_MODEL", "SIGNET_BENCH_JUDGE"]) {
		const raw = env[name]?.trim();
		if (raw?.startsWith(OPENROUTER_MODEL_PREFIX)) models.add(raw.slice(OPENROUTER_MODEL_PREFIX.length));
	}
	for (const flag of [cliOptionValues(args, "--judge", "-j"), cliOptionValues(args, "--answering-model", "-m")]) {
		for (const value of flag) {
			if (value.startsWith(OPENROUTER_MODEL_PREFIX)) models.add(value.slice(OPENROUTER_MODEL_PREFIX.length));
		}
	}
	return [...models];
}

function snapshotErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const OPENROUTER_SNAPSHOT_TIMEOUT_MS = 15_000;

async function fetchOpenRouterKeyStatus(baseUrl: string, apiKey: string): Promise<Record<string, number>> {
	const response = await fetch(`${baseUrl}/key`, {
		headers: { authorization: `Bearer ${apiKey}` },
		signal: AbortSignal.timeout(OPENROUTER_SNAPSHOT_TIMEOUT_MS),
	});
	if (!response.ok)
		throw new Error(`GET ${printableUrl(`${baseUrl}/key`)} failed with ${response.status} ${response.statusText}`);
	const body = (await response.json()) as { data?: unknown };
	if (typeof body.data !== "object" || body.data === null) {
		throw new Error("OpenRouter key status response had no data object");
	}
	const numeric: Record<string, number> = {};
	for (const [name, value] of Object.entries(body.data)) {
		if (typeof value === "number" && Number.isFinite(value)) numeric[name] = value;
	}
	return numeric;
}

async function fetchOpenRouterEndpoints(
	baseUrl: string,
	apiKey: string,
	modelId: string,
): Promise<OpenRouterEndpointSnapshot[]> {
	const modelPath = modelId
		.split("/")
		.map((segment) => encodeURIComponent(segment))
		.join("/");
	const response = await fetch(`${baseUrl}/models/${modelPath}/endpoints`, {
		headers: { authorization: `Bearer ${apiKey}` },
		signal: AbortSignal.timeout(OPENROUTER_SNAPSHOT_TIMEOUT_MS),
	});
	if (!response.ok)
		throw new Error(`GET ${printableUrl(`${baseUrl}/models/${modelId}/endpoints`)} failed with ${response.status}`);
	const body = (await response.json()) as { data?: { endpoints?: unknown } };
	const endpoints = body.data?.endpoints;
	if (!Array.isArray(endpoints)) throw new Error(`OpenRouter endpoints response for ${modelId} had no endpoint list`);
	const snapshots: OpenRouterEndpointSnapshot[] = [];
	for (const entry of endpoints) {
		if (typeof entry !== "object" || entry === null) continue;
		const endpoint = entry as Record<string, unknown>;
		snapshots.push({
			provider_name: typeof endpoint.provider_name === "string" ? endpoint.provider_name : undefined,
			tag: typeof endpoint.tag === "string" ? endpoint.tag : undefined,
			quantization: typeof endpoint.quantization === "string" ? endpoint.quantization : undefined,
			context_length: typeof endpoint.context_length === "number" ? endpoint.context_length : undefined,
			pricing: typeof endpoint.pricing === "object" && endpoint.pricing !== null ? endpoint.pricing : undefined,
		});
	}
	return snapshots;
}

export async function captureOpenRouterSnapshot(
	baseUrl: string,
	apiKey: string,
	modelIds: readonly string[],
): Promise<OpenRouterSnapshot> {
	const key = await fetchOpenRouterKeyStatus(baseUrl, apiKey).catch((error: unknown) => {
		console.warn(`OpenRouter key status snapshot failed: ${snapshotErrorMessage(error)}`);
		return { error: snapshotErrorMessage(error) };
	});
	const endpoints: OpenRouterSnapshot["endpoints"] = {};
	for (const modelId of modelIds) {
		endpoints[modelId] = await fetchOpenRouterEndpoints(baseUrl, apiKey, modelId).catch((error: unknown) => {
			console.warn(`OpenRouter endpoint snapshot for ${modelId} failed: ${snapshotErrorMessage(error)}`);
			return { error: snapshotErrorMessage(error) };
		});
	}
	return { timestamp: new Date().toISOString(), key, endpoints };
}

export function openRouterSnapshotDir(runId: string): string {
	return join(repoRoot, "memorybench", "data", "openrouter-snapshots", runId);
}

export function writeOpenRouterSnapshot(root: string, stage: "start" | "end", snapshot: OpenRouterSnapshot): string {
	mkdirSync(root, { recursive: true });
	const path = join(root, `${stage}.json`);
	writeFileSync(path, `${JSON.stringify(snapshot, null, 2)}\n`);
	return path;
}

interface PlannedModel {
	readonly model: string;
	readonly provider: string;
	readonly endpoint: string | null;
}

interface MemoryBenchPlan {
	readonly runId: string;
	readonly provider: string | null;
	readonly benchmark: string | null;
	readonly questions: { readonly mode: string; readonly count: number | null };
	readonly extraction?: PlannedModel;
	readonly answering?: PlannedModel;
	readonly judge?: PlannedModel;
}

function resolveMemoryBenchPlan(args: string[], env: NodeJS.ProcessEnv): MemoryBenchPlan {
	const result = spawnSync(process.execPath, ["src/index.ts", "plan", ...args], {
		cwd: join(repoRoot, "memorybench"),
		env,
		encoding: "utf8",
	});
	if (result.status !== 0) throw new Error(`MemoryBench could not resolve the run plan:\n${result.stderr}`);
	return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
}

const SIGNET_PROVIDERS: ReadonlySet<string> = new Set(["signet", "signet-dreaming", "signet-supermemory-parity"]);

const workspaceAgentSchema = z.object({
	inference: z.object({ enabled: z.unknown() }).partial().optional(),
	embedding: z
		.object({ provider: z.string().optional(), base_url: z.string().optional(), endpoint: z.string().optional() })
		.optional(),
	memory: z
		.object({ dreaming: z.object({ policies: z.record(z.string(), z.string()).optional() }).optional() })
		.optional(),
});

interface DreamingModel extends PlannedModel {
	readonly target: string;
}

interface BenchModels {
	readonly dreaming: readonly DreamingModel[];
	readonly keyFor: string | null;
	readonly providerFamily: string;
}

const LOCAL_EXECUTORS: ReadonlySet<string> = new Set(["openai-compatible", "ollama", "llama-cpp"]);

function newWorkspaceModels({ model, endpoint, providerFamily }: BenchModelConfig): BenchModels {
	const keyless = isLocalEndpoint(endpoint) || benchUsesSubscription(providerFamily);
	const kept = providerFamily === "openai-compatible" ? printableUrl(endpoint) : null;
	return {
		dreaming: [{ target: "background/default", model, provider: providerFamily, endpoint: kept }],
		keyFor: keyless ? null : printableUrl(endpoint),
		providerFamily,
	};
}

function readBenchWorkspace(
	agentsDir: string,
	needsModel: boolean,
): (z.infer<typeof workspaceAgentSchema> & BenchModels) | null {
	if (!isSetUp(agentsDir)) return null;
	const config: unknown = parseYaml(readFileSync(join(agentsDir, "agent.yaml"), "utf8"));
	const routing = parseRoutingConfig(config);
	if (!routing.ok) throw new Error(routing.error.message);
	const workspace = workspaceAgentSchema.parse(config);
	const { accounts, enabled, targets } = routing.value;
	const models = Object.entries(targets).flatMap(([targetId, target]) =>
		Object.entries(target.models).map(([modelId, { model }]) => ({
			target: `${targetId}/${modelId}`,
			model,
			provider: target.executor,
			endpoint: target.endpoint && target.executor !== "acpx" ? printableUrl(target.endpoint) : null,
		})),
	);
	if (needsModel && models.length === 0 && workspace.inference?.enabled !== false)
		throw new Error("The workspace has no inference target with a model");
	const keyed = Object.values(targets).filter(
		({ account = "" }) => enabled && accounts[account]?.credentialRef === BENCH_CREDENTIAL_ENV,
	);
	const remote = keyed.find(
		({ endpoint, executor }) => !(endpoint ? isLocalEndpoint(endpoint) : LOCAL_EXECUTORS.has(executor)),
	);
	return {
		...workspace,
		dreaming: enabled ? models : [],
		keyFor: remote ? (remote.endpoint ? printableUrl(remote.endpoint) : remote.executor) : null,
		providerFamily: accounts[(remote ?? keyed[0])?.account ?? ""]?.providerFamily ?? "",
	};
}

function workspaceEmbedding(workspace: ReturnType<typeof readBenchWorkspace>): { provider: string; endpoint?: string } {
	if (!workspace) return { provider: BENCH_EMBEDDING_PROVIDER };
	const provider = workspace.embedding?.provider ?? BENCH_EMBEDDING_PROVIDER;
	const endpoint = (workspace.embedding?.base_url ?? workspace.embedding?.endpoint)?.trim();
	return endpoint ? { provider, endpoint: printableUrl(endpoint) } : { provider };
}

function isLocalEmbedding({ provider, endpoint }: { provider: string; endpoint?: string }): boolean {
	if (provider === "none") return true;
	return endpoint ? isLocalEndpoint(endpoint) : ["native", "local", "ollama", "llama-cpp"].includes(provider);
}

function remoteOllamaHost(env: NodeJS.ProcessEnv): string | null {
	const host = env.OLLAMA_HOST;
	return host && URL.canParse(host) && !isLocalEndpoint(host) ? printableUrl(host) : null;
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function describeBenchPolicies(
	env: NodeJS.ProcessEnv,
	workspacePolicies: Record<string, string> | undefined,
): "default" | { readonly file: string | null; readonly sha256: string; readonly content?: string } {
	const file = env.SIGNET_BENCH_DREAMING_POLICIES_FILE?.trim();
	if (file && benchDreamingPolicies(env)) return { file, sha256: sha256(readFileSync(file, "utf8")) };
	if (!workspacePolicies) return "default";
	const content = JSON.stringify(workspacePolicies);
	return { file: null, sha256: sha256(content), content };
}

function isLocalModel({ endpoint }: PlannedModel): boolean {
	return endpoint !== null && isLocalEndpoint(endpoint);
}

function describeModel({ model, provider, endpoint }: PlannedModel): string {
	return `${model} (${provider} ${endpoint ?? "default endpoint"})`;
}

function buildOpenRouterIngestEnv(): NodeJS.ProcessEnv {
	return {
		OPENAI_API_KEY: process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY || "",
		OPENAI_BASE_URL: process.env.SIGNET_BENCH_OPENROUTER_BASE_URL || openRouterBaseUrl,
		MEMORYBENCH_EXTRACTION_MODEL:
			process.env.SIGNET_BENCH_OPENROUTER_MODEL ||
			process.env.MEMORYBENCH_EXTRACTION_MODEL ||
			openRouterExtractionModel,
	};
}

async function main(): Promise<void> {
	loadEnvFile(join(repoRoot, "memorybench", ".env"));
	const parsed = parseArgs(process.argv.slice(2));
	const command = getMemoryBenchCommand(parsed.passthrough);
	const resolvesPlan = command === "run" || command === "ingest";
	if (parsed.localOnly && !resolvesPlan) throw new Error("--local-only applies to run and ingest");
	const useOpenRouterIngest = parsed.ingestOpenRouter && command === "ingest";
	const port = parsed.port ?? (await findFreePort());
	const baseUrl = `http://127.0.0.1:${port}`;
	const existing = parsed.workspace ? readBenchWorkspace(join(parsed.workspace, "agents"), resolvesPlan) : null;
	const model = resolveBenchModel();
	const { dreaming, keyFor, providerFamily } = existing ?? newWorkspaceModels(model);
	const apiKey = resolveBenchApiKey(process.env, providerFamily);
	const listsOnly = parsed.dryRun && command === "list-questions";
	if (!apiKey && keyFor && !listsOnly) {
		throw new Error(
			`The benchmark daemon needs an API key for ${keyFor}; set ${BENCH_CREDENTIAL_ENV} or ${benchApiKeyEnv(providerFamily)} in memorybench/.env`,
		);
	}
	if (!parsed.dryRun) {
		const runtimeMismatch = pinnedBunMismatch(
			(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { packageManager?: unknown }).packageManager,
		);
		if (runtimeMismatch !== null) throw new Error(runtimeMismatch);
	}

	const runId = resolveBenchRunId(parsed.passthrough, parsed.profile);
	const memorybenchArgs = buildMemoryBenchArgs(parsed.passthrough, parsed.full, parsed.profile, parsed.reset, runId);
	const temporaryRoot = join(tmpdir(), "signet-memorybench-");
	const root = parsed.workspace ?? (parsed.dryRun ? `${temporaryRoot}dry-run` : await mkdtemp(temporaryRoot));
	const home = join(root, "home");
	const agentsDir = join(root, "agents");
	const env = {
		...process.env,
		...(useOpenRouterIngest ? buildOpenRouterIngestEnv() : {}),
		HOME: home,
		SIGNET_PATH: agentsDir,
		SIGNET_PORT: String(port),
		SIGNET_HOST: "127.0.0.1",
		SIGNET_BIND: "127.0.0.1",
		[BENCH_CREDENTIAL_ENV]: apiKey,
		SIGNET_BENCH_DAEMON_URL: baseUrl,
		SIGNET_BENCH_AGENT_ID: process.env.SIGNET_BENCH_AGENT_ID || "memorybench",
		SIGNET_BENCH_PROFILE: parsed.profile,
		SIGNET_BENCH_PROJECT: process.env.SIGNET_BENCH_PROJECT || "memorybench",
		...(parsed.localOnly ? { SIGNET_TELEMETRY_OPTOUT: "1" } : {}),
	};
	const setupArgs = buildSetupArgs(agentsDir, port, model);
	const snapshotApiKey = openRouterSnapshotApiKey(process.env);
	const snapshotDir = openRouterSnapshotDir(runId);
	let daemon: ReturnType<typeof spawn> | null = null;
	let snapshotModels: string[] = [];
	let snapshotStarted = false;

	try {
		const memorybench = resolvesPlan
			? resolveMemoryBenchPlan(memorybenchArgs, { ...env, HOME: process.env.HOME })
			: null;
		snapshotModels = openRouterSnapshotModels(process.env, dreaming, parsed.passthrough, memorybench ?? undefined);
		const snapshotNeeded = snapshotModels.length > 0;
		const embeddings = workspaceEmbedding(existing);
		if (parsed.localOnly) {
			const refused = dreaming
				.filter((planned) => !(isLocalModel(planned) && LOCAL_EXECUTORS.has(planned.provider)))
				.map((planned) => `a remote model: dreaming ${planned.target} ${describeModel(planned)}`);
			for (const role of ["extraction", "answering", "judge"] as const) {
				const planned = memorybench?.[role];
				if (planned && !isLocalModel(planned)) refused.push(`a remote model: ${role} ${describeModel(planned)}`);
			}
			if (!SIGNET_PROVIDERS.has(memorybench?.provider ?? ""))
				refused.push(`MemoryBench provider ${memorybench?.provider}`);
			if (!isLocalEmbedding(embeddings)) {
				refused.push(`embedding provider ${embeddings.provider} (${embeddings.endpoint ?? "default endpoint"})`);
			}
			const ollamaHost = remoteOllamaHost(env);
			if (ollamaHost && embeddings.provider !== "none")
				refused.push(`OLLAMA_HOST ${ollamaHost}, which embeddings fall back to`);
			if (snapshotNeeded) refused.push("the OpenRouter price snapshot");
			if (refused.length > 0) throw new Error(`--local-only refuses ${refused.join(", ")}`);
		}
		const plan = {
			...memorybench,
			runId,
			profile: parsed.profile,
			command: memorybenchArgs,
			dreaming,
			embeddings,
			policies: describeBenchPolicies(process.env, existing?.memory?.dreaming?.policies),
		};

		console.log(`MemoryBench run: ${runId}`);
		console.log(`MemoryBench workspace: ${root}`);
		console.log(`Isolated Signet daemon: ${baseUrl} (dashboard at ${baseUrl}/)`);
		console.log(`Run plan: ${JSON.stringify(plan)}`);
		if (parsed.ingestOpenRouter && !useOpenRouterIngest) {
			console.log("--ingest-openrouter only applies to bench:ingest; leaving current command model config unchanged.");
		}
		if (!existing) console.log(`Workspace setup: bun ${printableArgs(setupArgs)}`);
		console.log(`MemoryBench command: bun src/index.ts ${memorybenchArgs.join(" ")}`);
		if (parsed.dryRun) return;

		mkdirSync(home, { recursive: true });
		if (snapshotNeeded) {
			const snapshot = await captureOpenRouterSnapshot(openRouterApiBaseUrl(), snapshotApiKey, snapshotModels);
			console.log(`OpenRouter snapshot: ${writeOpenRouterSnapshot(snapshotDir, "start", snapshot)}`);
			snapshotStarted = true;
		}
		if (parsed.build) {
			await run(process.execPath, ["run", "build"]);
		}
		if (parsed.build || !existsSync(join(repoRoot, "surfaces", "dashboard", "build", "index.html"))) {
			await run(process.execPath, ["run", "build"], process.env, join(repoRoot, "surfaces", "dashboard"));
		}
		if (isSetUp(agentsDir)) {
			console.log("Reusing the existing benchmark workspace and database.");
		} else {
			await run(process.execPath, setupArgs, env);
			attachBenchCredential(agentsDir, model.providerFamily);
		}

		setBenchDreamingConcurrency(agentsDir, benchDreamingConcurrency());
		setBenchDreamingCodemode(agentsDir, benchDreamingCodemode());
		setBenchDreamingMaxOutputTokens(agentsDir, benchDreamingMaxOutputTokens());
		setBenchDreamingTimeout(agentsDir, benchDreamingTimeoutMs());
		setBenchRecallTranscriptEvidenceLimit(agentsDir, benchRecallTranscriptEvidenceLimit());
		setBenchDreamingThinking(agentsDir, benchDreamingThinking());
		setBenchDreamingOpenRouter(agentsDir, benchDreamingOpenRouter());
		setBenchDreamingContextWindow(agentsDir, benchDreamingContextWindow());
		setBenchDreamingPolicies(agentsDir, benchDreamingPolicies());
		mkdirSync(join(agentsDir, ".daemon", "logs"), { recursive: true });
		daemon = spawn(process.execPath, ["platform/daemon/src/daemon.ts"], {
			cwd: repoRoot,
			env,
			stdio: ["ignore", "inherit", "inherit"],
		});
		daemon.on("exit", (code, signal) => {
			if (code !== 0 && code !== null) {
				console.error(`Isolated Signet daemon exited with ${signal ?? code}`);
			}
		});

		await waitForHealth(baseUrl, 180_000);
		console.log(`Benchmark dashboard: ${baseUrl}/`);
		await run(process.execPath, ["src/index.ts", ...memorybenchArgs], env, join(repoRoot, "memorybench"));
	} finally {
		if (daemon && daemon.exitCode === null) {
			daemon.kill("SIGTERM");
			await new Promise((resolveKill) => daemon?.once("exit", resolveKill));
		}
		if (snapshotStarted) {
			try {
				const snapshot = await captureOpenRouterSnapshot(openRouterApiBaseUrl(), snapshotApiKey, snapshotModels);
				console.log(`OpenRouter snapshot: ${writeOpenRouterSnapshot(snapshotDir, "end", snapshot)}`);
			} catch (error) {
				console.error(`OpenRouter end snapshot failed: ${snapshotErrorMessage(error)}`);
			}
		}
		if (parsed.keepWorkspace && !parsed.dryRun) {
			console.log(`Kept MemoryBench workspace: ${root}`);
		} else if (!parsed.keepWorkspace && !parsed.dryRun) {
			await rm(root, { recursive: true, force: true });
		}
	}
}

if (import.meta.main) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
