import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	DEFAULT_TELEMETRY_FLUSH_BATCH_SIZE,
	DEFAULT_TELEMETRY_POSTHOG_API_KEY,
	DEFAULT_TELEMETRY_POSTHOG_HOST,
	resolveWorkspaceLayout,
	resolveSqliteJournalConfig,
	TELEMETRY_DEPLOYMENT_ROLES,
	TELEMETRY_INSTALL_CHANNELS,
	type TelemetryDeploymentRole,
	type TelemetryInstallChannel,
	parseSimpleYaml,
} from "@signet/core";
import type {
	MaintenanceOperation,
	MaintenanceRequests,
	MaintenanceResponses,
	MaintenancePrincipal,
	CliTelemetryEvent,
	OpenOfflineCoreHost,
} from "@signet/core-binding";

export const TELEMETRY_EVENT = "command.invoked";
const TELEMETRY_FLUSH_TIMEOUT_MS = 2_000;
const TELEMETRY_CLAIM_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_CLI_PENDING_EVENTS = 5_000;
const MIN_BATCH_SIZE = 1;
const MAX_BATCH_SIZE = 500;

interface CliTelemetrySettings {
	readonly enabled: boolean;
	readonly posthogHost: string;
	readonly posthogApiKey: string;
	readonly flushBatchSize: number;
	readonly deploymentRole: TelemetryDeploymentRole;
	readonly installChannel: TelemetryInstallChannel;
}

export type CliTelemetryDeployment = "dev";

export function cliTelemetryDeployment(env: NodeJS.ProcessEnv = process.env): CliTelemetryDeployment | undefined {
	return env.SIGNET_TELEMETRY_ENV?.trim().toLowerCase() === "dev" ? "dev" : undefined;
}

function validTelemetryValue<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	return (allowed as readonly string[]).includes(normalized) ? (normalized as T) : undefined;
}

export function cliTelemetryDeploymentRole(
	configured: unknown,
	env: NodeJS.ProcessEnv = process.env,
): TelemetryDeploymentRole {
	if (cliTelemetryDeployment(env) === "dev") return "development";
	return (
		validTelemetryValue(env.SIGNET_TELEMETRY_DEPLOYMENT_ROLE, TELEMETRY_DEPLOYMENT_ROLES) ??
		validTelemetryValue(configured, TELEMETRY_DEPLOYMENT_ROLES) ??
		"unknown"
	);
}

export function cliTelemetryInstallChannel(
	configured: unknown,
	env: NodeJS.ProcessEnv = process.env,
): TelemetryInstallChannel {
	return (
		validTelemetryValue(env.SIGNET_TELEMETRY_INSTALL_CHANNEL, TELEMETRY_INSTALL_CHANNELS) ??
		validTelemetryValue(configured, TELEMETRY_INSTALL_CHANNELS) ??
		"unknown"
	);
}

function cliTelemetryDisabledByEnv(env: NodeJS.ProcessEnv): boolean {
	return env.SIGNET_TELEMETRY_OPTOUT === "1" || env.SIGNET_TELEMETRY_OPTOUT === "true";
}
export function cliTelemetryLogPath(agentsDir: string): string {
	return join(resolveWorkspaceLayout(agentsDir).runtime, "telemetry", "events.jsonl");
}

function readTelemetrySettings(agentsDir: string, env: NodeJS.ProcessEnv = process.env): CliTelemetrySettings | null {
	try {
		const yamlPath = join(agentsDir, "agent.yaml");
		if (!existsSync(yamlPath)) return null;
		if (cliTelemetryDisabledByEnv(env)) {
			return null;
		}

		const config = parseSimpleYaml(readFileSync(yamlPath, "utf-8"));
		const memory = config?.memory as Record<string, unknown> | undefined;
		const pipeline = memory?.pipelineV2 as Record<string, unknown> | undefined;
		if (pipeline?.telemetryEnabled !== true) return null;

		const telemetry = pipeline?.telemetry as Record<string, unknown> | undefined;
		const posthogHost =
			typeof telemetry?.posthogHost === "string" ? telemetry.posthogHost : DEFAULT_TELEMETRY_POSTHOG_HOST;
		const posthogApiKey =
			typeof telemetry?.posthogApiKey === "string" ? telemetry.posthogApiKey : DEFAULT_TELEMETRY_POSTHOG_API_KEY;
		const configuredBatchSize = telemetry?.flushBatchSize;
		const flushBatchSize =
			typeof configuredBatchSize === "number" && Number.isFinite(configuredBatchSize)
				? Math.min(MAX_BATCH_SIZE, Math.max(MIN_BATCH_SIZE, Math.floor(configuredBatchSize)))
				: DEFAULT_TELEMETRY_FLUSH_BATCH_SIZE;

		return {
			enabled: true,
			posthogHost,
			posthogApiKey,
			flushBatchSize,
			deploymentRole: cliTelemetryDeploymentRole(telemetry?.deploymentRole, env),
			installChannel: cliTelemetryInstallChannel(telemetry?.installChannel, env),
		};
	} catch {
		return null;
	}
}
export function cliTelemetryEnabled(agentsDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
	return readTelemetrySettings(agentsDir, env)?.enabled === true;
}

const telemetryPrincipal: MaintenancePrincipal = {
	kind: "workspaceMaintenance",
	operatorId: "signet-cli-telemetry",
	local: true,
};

async function telemetryCall<K extends MaintenanceOperation>(
	agentsDir: string,
	op: K,
	payload: MaintenanceRequests[K],
): Promise<MaintenanceResponses[K]> {
	const openHost: OpenOfflineCoreHost = (await import("../lib/offline-core.js")).openOfflineCoreHost;
	const dbPath = resolveWorkspaceLayout(agentsDir).database;
	const host = await openHost({
		workspace: agentsDir,
		principal: telemetryPrincipal,
		access: "currentWrite",
		online: "prefer",
		now: new Date().toISOString(),
		networkFilesystem: resolveSqliteJournalConfig({ directory: dirname(dbPath) }).networkFilesystem,
	});
	try {
		return await host.call(op, payload);
	} finally {
		await host.close();
	}
}

async function queueCommandEvent(agentsDir: string, event: CliTelemetryEvent): Promise<void> {
	if (!existsSync(resolveWorkspaceLayout(agentsDir).database)) return;
	await telemetryCall(agentsDir, "telemetry.cliEnqueue", {
		requestId: randomUUID(),
		now: new Date().toISOString(),
		principal: telemetryPrincipal,
		installCandidateId: randomUUID(),
		event,
		maxPending: MAX_CLI_PENDING_EVENTS,
	});
}

async function finishClaim(agentsDir: string, token: string, outcome: "sent" | "release"): Promise<void> {
	await telemetryCall(agentsDir, "telemetry.cliFinish", {
		requestId: randomUUID(),
		now: new Date().toISOString(),
		principal: telemetryPrincipal,
		token,
		outcome,
	});
}

let telemetryFailureReported = false;
function reportTelemetryFailure(): void {
	if (telemetryFailureReported) return;
	telemetryFailureReported = true;
	console.warn("Signet CLI telemetry unavailable; command continues.");
}

export async function recordCommandInvoked(
	agentsDir: string,
	commandName: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	telemetryFailureReported = false;
	const settings = readTelemetrySettings(agentsDir, env);
	if (!settings) return;

	try {
		const deployment = cliTelemetryDeployment(env);
		const event: CliTelemetryEvent = {
			id: randomUUID(),
			event: TELEMETRY_EVENT,
			timestamp: new Date().toISOString(),
			properties: {
				command: commandName,
				deploymentRole: settings.deploymentRole,
				installChannel: settings.installChannel,
				...(deployment ? { deployment } : {}),
			},
		};
		const logPath = cliTelemetryLogPath(agentsDir);
		mkdirSync(dirname(logPath), { recursive: true });
		appendFileSync(logPath, `${JSON.stringify(event)}\n`, "utf-8");
		if (settings.posthogHost.length > 0 && settings.posthogApiKey.length > 0) {
			await queueCommandEvent(agentsDir, event);
		}
	} catch {
		reportTelemetryFailure();
	}
}
export async function flushCliTelemetry(
	agentsDir: string,
	cliVersion: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	const settings = readTelemetrySettings(agentsDir, env);
	if (!settings || settings.posthogHost.length === 0 || settings.posthogApiKey.length === 0) return;

	const dbPath = resolveWorkspaceLayout(agentsDir).database;
	if (!existsSync(dbPath)) return;

	let claimToken: string | null = null;
	try {
		const now = new Date();
		const claimed = await telemetryCall(agentsDir, "telemetry.cliClaim", {
			installCandidateId: randomUUID(),
			requestId: randomUUID(),
			now: now.toISOString(),
			principal: telemetryPrincipal,
			token: randomUUID(),
			staleBefore: new Date(now.getTime() - TELEMETRY_CLAIM_TIMEOUT_MS).toISOString(),
			limit: settings.flushBatchSize,
		});
		if (claimed.events.length === 0) return;
		claimToken = claimed.token;
		const consent = readTelemetrySettings(agentsDir, env);
		if (!consent || consent.posthogHost.length === 0 || consent.posthogApiKey.length === 0) {
			await finishClaim(agentsDir, claimToken, "release");
			claimToken = null;
			return;
		}

		const batch = claimed.events.map((row) => ({
			event: row.event,
			distinct_id: claimed.installId,
			timestamp: row.timestamp,
			properties: {
				...row.properties,
				$insert_id: row.id,
				$lib: "signet-cli",
				$lib_version: cliVersion,
			},
		}));
		const response = await fetch(`${consent.posthogHost}/batch/`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ api_key: consent.posthogApiKey, batch }),
			signal: AbortSignal.timeout(TELEMETRY_FLUSH_TIMEOUT_MS),
		});
		if (!response.ok) {
			await finishClaim(agentsDir, claimToken, "release");
			claimToken = null;
			return;
		}

		await finishClaim(agentsDir, claimToken, "sent");
		claimToken = null;
	} catch {
		reportTelemetryFailure();
		if (claimToken) {
			try {
				await finishClaim(agentsDir, claimToken, "release");
			} catch {
				reportTelemetryFailure();
			}
		}
	}
}
