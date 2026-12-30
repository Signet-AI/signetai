import { statSync } from "node:fs";
import {
	IDENTITY_MODES,
	IDENTITY_PRESETS,
	type IdentityMode,
	type IdentityPresetName,
	NETWORK_MODES,
	type NetworkMode,
} from "@signet/core";
import { SignetError } from "../../../../libs/sdk/src/index.js";
import { validateName } from "../commands/agent.js";
import { aggregateRecallProviderIds } from "./setup-inference-connect.js";
import { type SetupPlan, isBareDaemonOrigin } from "./setup-plan.js";
import {
	DEPLOYMENT_TYPE_CHOICES,
	type DeploymentTypeChoice,
	EMBEDDING_PROVIDER_CHOICES,
	EXTRACTION_PROVIDER_CHOICES,
	type EmbeddingProviderChoice,
	type ExtractionProviderChoice,
	type HarnessChoice,
	OPENCLAW_RUNTIME_CHOICES,
	type OpenClawRuntimeChoice,
	SETUP_HARNESS_CHOICES,
	failSetupValidation,
} from "./setup-shared.js";
import type { SetupWizardOptions } from "./setup-types.js";

const REOPEN = ["path", "openDashboard"] as const;
const DASHBOARD = [...REOPEN, "allowUnprotectedWorkspace", "createLocalBackup"] as const;
const INSTALLED = [
	...DASHBOARD,
	"nonInteractive",
	"skipGit",
	"harness",
	"identityMode",
	"enableDreaming",
	"disableSignetSecrets",
	"withGraphiq",
	"disableGraphiq",
] as const;
const ADOPT = [
	...INSTALLED,
	"name",
	"description",
	"networkMode",
	"remoteUrl",
	"identityPreset",
	"deploymentType",
	"embeddingProvider",
	"embeddingModel",
	"extractionProvider",
	"extractionModel",
	"extractionEndpoint",
] as const;
const ACCEPTED = {
	reopen: REOPEN,
	dashboard: DASHBOARD,
	installed: INSTALLED,
	manifest: INSTALLED,
	adopt: ADOPT,
	fresh: [
		...ADOPT,
		"dryRun",
		"aggregateRecallProvider",
		"aggregateRecallModel",
		"aggregateRecallEndpoint",
		"openclawRuntimePath",
		"configureOpenclawWorkspace",
		"agent",
		"obsidianSource",
	],
	plan: [...DASHBOARD, "nonInteractive", "skipGit", "file", "json", "dryRun"],
	host: [
		"host",
		"port",
		"publicUrl",
		"path",
		"nonInteractive",
		"skipGit",
		"dryRun",
		"allowUnprotectedWorkspace",
		"createLocalBackup",
	],
	join: ["join", "deviceCode", "nonInteractive"],
	schema: ["schema", "nonInteractive"],
} satisfies Record<string, readonly (keyof SetupWizardOptions)[]>;

const TARGET_FLAGS: readonly string[] = ["local", "org", "url", "socket"];
const WITHOUT_TARGET: readonly string[] = ["join", "host", "schema"];

export type SetupBranch = keyof typeof ACCEPTED;

export function unsupportedFlags(options: SetupWizardOptions, branch: SetupBranch): readonly string[] {
	const accepted: readonly string[] = ACCEPTED[branch];
	return Object.entries(options)
		.filter(([key, value]) => {
			if (key === "json" && value === true) return false;
			return value !== undefined && value !== false && !(Array.isArray(value) && value.length === 0);
		})
		.filter(([key]) => !accepted.includes(key) && (WITHOUT_TARGET.includes(branch) || !TARGET_FLAGS.includes(key)))
		.map(([key]) => `--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`);
}

const REFUSALS = {
	reopen: [
		"when setup opens an existing workspace",
		"Nothing was changed. Use --non-interactive to apply supported flags, or run signet setup without flags to open its settings.",
	],
	installed: [
		"on an existing installation",
		"Nothing was changed. Run signet setup to change the agent name or providers in the dashboard, or set daemon.url in agent.yaml to use a remote daemon.",
	],
	manifest: [
		"on an existing workspace",
		"Nothing was changed. Run setup without them, then change these settings in the dashboard or agent.yaml.",
	],
	adopt: [
		"on a directory that already has agent files",
		"Nothing was changed. Run setup without them, then change these settings in the dashboard or agent.yaml.",
	],
	fresh: ["for a personal workspace", "Nothing was changed. They belong to --host or --join."],
	plan: ["with --file or --json", "Nothing was changed. Put these settings in the setup plan."],
	schema: ["with --schema", "It only prints the schema of the setup plan."],
	host: ["with --host", "Configure providers and harnesses after claiming the instance."],
	join: ["with --join", "Join signs in and creates no local workspace; connect harnesses after signing in."],
} satisfies Partial<Record<SetupBranch, readonly [string, string]>>;

export function refuseUnsupportedFlags(options: SetupWizardOptions, branch: keyof typeof REFUSALS): void {
	const flags = unsupportedFlags(options, branch);
	if (flags.length === 0) return;
	const [where, hint] = REFUSALS[branch];
	const message = `These flags are not supported ${where}: ${flags.join(", ")}.`;
	if (branch === "host" || branch === "join") throw new SignetError(`${message} ${hint}`, `invalid_${branch}_options`);
	failSetupValidation(message, hint);
}

export interface SetupFlags {
	readonly path?: string;
	readonly port?: string;
	readonly publicUrl?: string;
	readonly nonInteractive?: boolean;
	readonly dryRun?: boolean;
	readonly openDashboard?: boolean;
	readonly allowUnprotectedWorkspace?: boolean;
	readonly createLocalBackup?: boolean;
	readonly skipGit?: boolean;
	readonly name?: string;
	readonly description?: string;
	readonly deploymentType?: DeploymentTypeChoice;
	readonly networkMode?: NetworkMode;
	readonly remoteUrl?: string;
	readonly harnesses?: readonly HarnessChoice[];
	readonly openclawRuntimePath?: OpenClawRuntimeChoice;
	readonly configureOpenclawWorkspace?: boolean;
	readonly embeddingProvider?: EmbeddingProviderChoice;
	readonly embeddingModel?: string;
	readonly extractionProvider?: ExtractionProviderChoice;
	readonly extractionModel?: string;
	readonly extractionEndpoint?: string;
	readonly aggregateRecallProvider?: string;
	readonly aggregateRecallModel?: string;
	readonly aggregateRecallEndpoint?: string;
	readonly identityMode?: IdentityMode;
	readonly identityPreset?: IdentityPresetName;
	readonly dreamingEnabled?: boolean;
	readonly signetSecretsEnabled?: boolean;
	readonly graphiqEnabled?: boolean;
	readonly agents?: NonNullable<SetupPlan["agents"]>;
	readonly sources?: NonNullable<SetupPlan["sources"]>;
}

const IDENTITY_PRESET_NAMES = Object.keys(IDENTITY_PRESETS).filter((name): name is IdentityPresetName =>
	Object.hasOwn(IDENTITY_PRESETS, name),
);

function isHttpUrl(value: string): boolean {
	return /^https?:\/\/\S+$/.test(value) && URL.canParse(value);
}

export function decodeSetupFlags(options: SetupWizardOptions): SetupFlags {
	const problems: string[] = [];
	const text = (flag: string, value: string | undefined): string | undefined => {
		const trimmed = value?.trim();
		if (trimmed === "") problems.push(`${flag} needs a value.`);
		return trimmed || undefined;
	};
	const choice = <T extends string>(flag: string, value: string | undefined, allowed: readonly T[]): T | undefined => {
		const given = text(flag, value);
		const match = allowed.find((candidate) => candidate === given);
		if (given && !match) problems.push(`Unknown ${flag} value: ${given}. Valid choices: ${allowed.join(", ")}.`);
		return match;
	};
	const url = (
		flag: string,
		value: string | undefined,
		valid: (value: string) => boolean,
		rule: string,
	): string | undefined => {
		const given = text(flag, value);
		if (given && !valid(given)) problems.push(`${flag} must be ${rule}.`);
		return given;
	};
	const list = <T>(
		flag: string,
		values: readonly string[] | undefined,
		decode: (value: string) => T | undefined,
	): T[] | undefined => {
		const given = [values ?? []].flat();
		if (given.length === 0) return undefined;
		return given.flatMap((value) => {
			const parts = value.split(",").flatMap((part) => part.trim() || []);
			if (parts.length === 0) problems.push(`${flag} needs a value.`);
			return parts.flatMap((part) => decode(part) ?? []);
		});
	};

	const harnesses = list("--harness", options.harness, (value) => choice("--harness", value, SETUP_HARNESS_CHOICES));
	const agents = list("--agent", options.agent, (value) => {
		const [name = "", policy, memoryGroup] = value.split(":").map((part) => part.trim());
		const memoryPolicy = (["isolated", "shared", "group"] as const).find((candidate) => candidate === policy);
		const invalidName = validateName(name);
		if (invalidName) problems.push(`Invalid --agent name "${name}": ${invalidName}`);
		if (!memoryPolicy || (memoryPolicy === "group" && !memoryGroup)) {
			problems.push(
				`Invalid --agent value: "${value}". Expected name:policy[:group] (policy: isolated|shared|group; group needs a group name).`,
			);
			return undefined;
		}
		return { name, memoryPolicy, memoryGroup: memoryGroup || undefined };
	});
	const sources = list("--obsidian-source", options.obsidianSource, (value) => {
		const [path = "", name] = value.split("::").map((part) => part.trim());
		if (!statSync(path, { throwIfNoEntry: false })?.isDirectory())
			problems.push(`--obsidian-source must name an existing directory: "${value}".`);
		return { type: "obsidian" as const, path, name: name || undefined };
	});
	const flags: SetupFlags = {
		path: text("--path", options.path),
		port: text("--port", options.port),
		publicUrl: text("--public-url", options.publicUrl),
		nonInteractive: options.nonInteractive,
		dryRun: options.dryRun,
		openDashboard: options.openDashboard,
		allowUnprotectedWorkspace: options.allowUnprotectedWorkspace,
		createLocalBackup: options.createLocalBackup,
		skipGit: options.skipGit,
		name: text("--name", options.name),
		description: text("--description", options.description),
		deploymentType: choice("--deployment-type", options.deploymentType, DEPLOYMENT_TYPE_CHOICES),
		networkMode: choice("--network-mode", options.networkMode, NETWORK_MODES),
		remoteUrl: url(
			"--remote-url",
			options.remoteUrl,
			isBareDaemonOrigin,
			"a bare http:// or https:// origin (no path, query, or credentials)",
		),
		harnesses: harnesses && [...new Set(harnesses)],
		openclawRuntimePath: choice("--openclaw-runtime-path", options.openclawRuntimePath, OPENCLAW_RUNTIME_CHOICES),
		configureOpenclawWorkspace: options.configureOpenclawWorkspace,
		embeddingProvider: choice("--embedding-provider", options.embeddingProvider, EMBEDDING_PROVIDER_CHOICES),
		embeddingModel: text("--embedding-model", options.embeddingModel),
		extractionProvider: choice("--extraction-provider", options.extractionProvider, EXTRACTION_PROVIDER_CHOICES),
		extractionModel: text("--extraction-model", options.extractionModel),
		extractionEndpoint: url(
			"--extraction-endpoint",
			options.extractionEndpoint,
			isHttpUrl,
			"an http:// or https:// URL",
		),
		aggregateRecallProvider: choice(
			"--aggregate-recall-provider",
			options.aggregateRecallProvider,
			aggregateRecallProviderIds(),
		),
		aggregateRecallModel: text("--aggregate-recall-model", options.aggregateRecallModel),
		aggregateRecallEndpoint: url(
			"--aggregate-recall-endpoint",
			options.aggregateRecallEndpoint,
			isHttpUrl,
			"an http:// or https:// URL",
		),
		identityMode: choice("--identity-mode", options.identityMode, IDENTITY_MODES),
		identityPreset: choice("--identity-preset", options.identityPreset, IDENTITY_PRESET_NAMES),
		dreamingEnabled: options.enableDreaming || undefined,
		signetSecretsEnabled: options.disableSignetSecrets ? false : undefined,
		graphiqEnabled: options.withGraphiq ? true : options.disableGraphiq ? false : undefined,
		agents,
		sources,
	};

	if (options.withGraphiq && options.disableGraphiq) problems.push("Choose --with-graphiq or --disable-graphiq.");
	if (flags.identityPreset && flags.identityMode === "off")
		problems.push("--identity-preset has no effect with --identity-mode off.");
	if (flags.aggregateRecallEndpoint && flags.aggregateRecallProvider !== "openai-compatible")
		problems.push("--aggregate-recall-endpoint requires --aggregate-recall-provider openai-compatible.");
	const needsExtraction = [
		flags.extractionModel && "--extraction-model",
		flags.aggregateRecallProvider && "--aggregate-recall-provider",
	].filter(Boolean);
	if (needsExtraction.length > 0 && (!flags.extractionProvider || flags.extractionProvider === "none"))
		problems.push(`${needsExtraction.join(" and ")} requires an --extraction-provider other than none.`);
	if (flags.extractionEndpoint && flags.extractionProvider !== "openai-compatible")
		problems.push("--extraction-endpoint requires --extraction-provider openai-compatible.");
	const openclaw = [
		flags.openclawRuntimePath && "--openclaw-runtime-path",
		flags.configureOpenclawWorkspace && "--configure-openclaw-workspace",
	].filter(Boolean);
	if (openclaw.length > 0 && !flags.harnesses?.includes("openclaw"))
		problems.push(`${openclaw.join(" and ")} requires --harness openclaw.`);
	if (problems.length > 0) failSetupValidation(problems.join("\n  "), "Nothing was changed.");
	return flags;
}
