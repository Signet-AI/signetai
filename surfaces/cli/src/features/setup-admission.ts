import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OpenClawConnector } from "@signet/connector-openclaw";
import {
	parseRuntimeYaml,
	resolveIdentityModeFromConfig,
	resolveWorkspaceLayout,
	resolveWorkspaceLayoutAs,
	WORKSPACE_LAYOUT_V1,
	WORKSPACE_LAYOUT_V2,
} from "@signet/core";
import { isWorkspaceInUse } from "../lib/offline-core.js";
import type { SetupDetection } from "../lib/setup-detection.js";
import { compileFreshPlan, compileSettingsPatch } from "./setup-compile.js";
import { decodeSetupFlags, refuseUnsupportedFlags, type SetupFlags, unsupportedFlags } from "./setup-flags.js";
import { admitOrganizationHost, type HostAdmission } from "./setup-organization.js";
import { parseSetupPlan, type SetupPlan } from "./setup-plan.js";
import { resolveCorePlugins } from "./setup-plugins.js";
import { assertSetupProtection } from "./setup-protection.js";
import {
	detectPreferredOpenClawWorkspace,
	failSetupValidation,
	hasExistingAgentState,
	hasExistingInteractiveSetupState,
	readErr,
} from "./setup-shared.js";
import type { SetupDeps, SetupWizardOptions } from "./setup-types.js";

interface WorkspaceAdmission {
	readonly basePath: string;
	readonly existing: SetupDetection;
	readonly flags: SetupFlags;
	readonly interactive: boolean;
}
export interface FreshAdmission extends WorkspaceAdmission {
	readonly branch: "fresh";
	readonly plan: SetupPlan;
	readonly fromFlags: boolean;
}
export interface AdoptAdmission extends WorkspaceAdmission {
	readonly branch: "adopt";
	readonly config: Record<string, unknown>;
	readonly patch: Record<string, unknown>;
}
export interface InstalledAdmission extends WorkspaceAdmission {
	readonly branch: "installed";
	readonly config: Record<string, unknown>;
}
export interface DashboardAdmission extends WorkspaceAdmission {
	readonly branch: "dashboard" | "reopen";
}
export type SetupAdmission =
	| { readonly branch: "schema" }
	| HostAdmission
	| FreshAdmission
	| AdoptAdmission
	| InstalledAdmission
	| DashboardAdmission;

export function admitSetup(options: SetupWizardOptions, deps: SetupDeps): SetupAdmission {
	const fromPlan = options.file !== undefined || typeof options.json === "string";
	const mode = options.schema ? "schema" : options.host ? "host" : fromPlan ? "plan" : undefined;
	if (mode) refuseUnsupportedFlags(options, mode);
	if (mode === "schema") return { branch: mode };
	const flags = decodeSetupFlags(options);
	if (mode === "host") return admitOrganizationHost(flags, deps);

	const interactive = !fromPlan && !flags.nonInteractive && !flags.dryRun;
	if (interactive && !process.stdin.isTTY)
		failSetupValidation(
			"signet setup is interactive and requires a TTY.",
			"For headless use, pass --non-interactive with explicit flags, or --file/--json with a setup plan (see --schema).",
		);
	const plan = fromPlan ? readPlan(options) : undefined;
	const defaultPath = deps.normalizeAgentPath(flags.path ?? deps.AGENTS_DIR);
	const mayUsePreferred =
		!interactive && !plan && !flags.path && !hasExistingAgentState(deps.detectExistingSetup(defaultPath));
	const basePath = (mayUsePreferred && detectPreferredOpenClawWorkspace(defaultPath, deps)) || defaultPath;
	const existing = deps.detectExistingSetup(basePath);
	refuseIncompleteV2Workspace(basePath);
	const workspace = { basePath, existing, flags, interactive };

	const occupied = interactive ? hasExistingInteractiveSetupState(existing) : hasExistingAgentState(existing);
	if (!occupied) {
		if (interactive && unsupportedFlags(options, "dashboard").length === 0) {
			assertSetupProtection(basePath, flags);
			return { ...workspace, branch: "dashboard" };
		}
		if (!plan) refuseUnsupportedFlags(options, "fresh");
		return admitFresh(workspace, plan);
	}
	if (plan)
		failSetupValidation(
			`An existing Signet installation was found at ${basePath}.`,
			"--file/--json performs a fresh setup. To reconfigure an existing install, run the interactive wizard or use --non-interactive with supported flags.",
		);
	if (interactive) {
		refuseUnsupportedFlags(options, "reopen");
		if (existing.agentYaml || existing.configYaml) return { ...workspace, branch: "reopen" };
		return admitAdopt(workspace, {});
	}
	const installed = existing.memoryDb && existing.agentYaml;
	refuseUnsupportedFlags(options, installed ? "installed" : existing.agentYaml ? "manifest" : "adopt");
	const config = existing.agentYaml ? readManifest(basePath) : {};
	if (!installed) return admitAdopt(workspace, config);
	assertSetupProtection(basePath, flags);
	return { ...workspace, branch: "installed", config };
}

function admitFresh(workspace: WorkspaceAdmission, given: SetupPlan | undefined): FreshAdmission {
	const { basePath, flags } = workspace;
	const plan = given
		? { ...given, gitEnabled: given.gitEnabled && !flags.skipGit }
		: compileFreshPlan(flags, resolveCorePlugins(basePath, flags));
	if (plan.configureOpenClawWs) {
		const openclaw = new OpenClawConnector();
		if (!openclaw.hasUsableConfig())
			failSetupValidation(
				"No readable OpenClaw config was found for --configure-openclaw-workspace (configureOpenClawWs in a plan).",
				"Nothing was changed. Set up OpenClaw first, or run setup without it.",
			);
		openclaw.validateWorkspacePath(basePath);
	}
	assertSetupProtection(basePath, flags, plan.configureOpenClawWs);
	return { ...workspace, branch: "fresh", plan, fromFlags: !given };
}

function admitAdopt(workspace: WorkspaceAdmission, config: Record<string, unknown>): AdoptAdmission {
	const { basePath, existing, flags, interactive } = workspace;
	if (isWorkspaceInUse(basePath))
		failSetupValidation(
			`A Signet daemon is using ${basePath}, and setup must open its database.`,
			`Nothing was changed. Run signet daemon stop --path ${basePath}, then run setup again.`,
		);
	if (flags.identityPreset && (flags.identityMode ?? resolveIdentityModeFromConfig(config)) !== "managed")
		failSetupValidation("--identity-preset requires --identity-mode managed.", "Nothing was changed.");
	const embeddingProvider = flags.embeddingProvider ?? (interactive || existing.agentYaml ? undefined : "native");
	const patch = compileSettingsPatch(config, { ...flags, embeddingProvider });
	if (!interactive) assertSetupProtection(basePath, flags);
	return { ...workspace, branch: "adopt", config, patch };
}

function refuseIncompleteV2Workspace(basePath: string): void {
	const layout = resolveWorkspaceLayout(basePath);
	if (layout.version !== WORKSPACE_LAYOUT_V2) return;
	const legacyDatabase = resolveWorkspaceLayoutAs(basePath, WORKSPACE_LAYOUT_V1).database;
	if (legacyDatabase === layout.database || !existsSync(legacyDatabase) || existsSync(layout.database)) return;
	failSetupValidation(
		`Workspace ${basePath} is marked as layout v2, but its legacy database exists at ${legacyDatabase} while the configured v2 database is missing at ${layout.database}.`,
		"Setup will not proceed. Preserve both paths and restore or migrate the database before retrying.",
	);
}

function readPlan(options: SetupWizardOptions): SetupPlan {
	if (options.file !== undefined && typeof options.json === "string")
		failSetupValidation("Pass either --file or --json, not both.");
	let raw: string;
	try {
		raw = options.file === undefined ? String(options.json) : readFileSync(options.file, "utf-8");
	} catch (error) {
		failSetupValidation(`Could not read plan file ${options.file}: ${readErr(error)}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		failSetupValidation(`Setup plan is not valid JSON: ${readErr(error)}`);
	}
	try {
		return parseSetupPlan(parsed);
	} catch (error) {
		failSetupValidation(readErr(error));
	}
}

function readManifest(basePath: string): Record<string, unknown> {
	const path = join(basePath, "agent.yaml");
	const text = readFileSync(path, "utf-8");
	try {
		return text.trim() ? parseRuntimeYaml(text) : {};
	} catch (error) {
		failSetupValidation(
			`Could not read ${path}: ${readErr(error)}.`,
			"Nothing was changed. Fix the file, then run setup again.",
		);
	}
}
