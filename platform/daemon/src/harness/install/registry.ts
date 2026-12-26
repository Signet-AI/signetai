import type {
	BaseConnector,
	ConnectorHealth,
	ConnectorHealthStatus,
	ConnectorRecoveryCapabilities,
} from "@signet/connector-base";
import type { OpenClawConnectorOptions } from "@signet/connector-openclaw";
import { existsSync } from "node:fs";

export interface HarnessOptions {
	readonly profile?: string;
	readonly version?: string;
	readonly openclaw?: Pick<OpenClawConnectorOptions, "runtimePath" | "configureWorkspace" | "signal">;
}
export type HarnessConnectorLoader = (options?: HarnessOptions) => Promise<BaseConnector>;
export type HarnessAction = "connect" | "disconnect" | "repair" | "reinitialize";
export const HARNESS_INSTALLERS = {
	"claude-code": async () => new (await import("@signet/connector-claude-code")).ClaudeCodeConnector(),
	codex: async () => new (await import("@signet/connector-codex")).CodexConnector(),
	"hermes-agent": async (options) =>
		new (await import("@signet/connector-hermes-agent")).HermesAgentConnector(
			options?.profile ? { profile: options.profile } : undefined,
		),
	opencode: async () => new (await import("@signet/connector-opencode")).OpenCodeConnector(),
	openclaw: async (options) =>
		new (await import("@signet/connector-openclaw")).OpenClawConnector({
			version: options?.version,
			...options?.openclaw,
		}),
	gemini: async () => new (await import("@signet/connector-gemini")).GeminiConnector(),
	pi: async () => new (await import("@signet/connector-pi")).PiConnector(),
	"oh-my-pi": async () => new (await import("@signet/connector-oh-my-pi")).OhMyPiConnector(),
	kimi: async () => new (await import("@signet/connector-kimi")).KimiConnector(),
	"muse-code": async () => new (await import("@signet/connector-muse-code")).MuseCodeConnector(),
	forge: async () => new (await import("@signet/connector-forge")).ForgeConnector(),
} satisfies Readonly<Record<string, HarnessConnectorLoader>>;

export type HarnessId = keyof typeof HARNESS_INSTALLERS;
export const SUPPORTED_HARNESSES: readonly HarnessId[] = Object.keys(HARNESS_INSTALLERS).filter(
	(id): id is HarnessId => id in HARNESS_INSTALLERS,
);

export async function detectHarnesses(): Promise<readonly HarnessId[]> {
	const detected: HarnessId[] = [];
	for (const id of SUPPORTED_HARNESSES) if ((await HARNESS_INSTALLERS[id]({})).isDetected()) detected.push(id);
	return detected;
}

export interface HarnessConnectorHealth {
	status: ConnectorHealthStatus;
	message: string;
	checkedAt: string;
}

export interface HarnessConnectorStatus {
	inspectionStatus: "complete" | "unavailable";
	id: string;
	displayName: string;
	kind: "harness";
	description: "Harness connector";
	icon: string | null;
	available: boolean;
	configured: boolean;
	detected: boolean;
	installed: boolean;
	relevant: boolean;
	configPath: string | null;
	lastSeen: string | null;
	capabilities: ConnectorRecoveryCapabilities;
	health: HarnessConnectorHealth;
}

export type HarnessRegistry = Readonly<Record<string, HarnessConnectorLoader>>;

const HEALTH_STATUSES: readonly ConnectorHealthStatus[] = ["healthy", "degraded", "unhealthy", "needs-auth", "unknown"];

function isHealthStatus(value: unknown): value is ConnectorHealthStatus {
	return typeof value === "string" && HEALTH_STATUSES.some((status) => status === value);
}

function errorMessage(error: unknown, fallback: string): string {
	if (error instanceof Error && error.message.trim()) return error.message;
	if (typeof error === "string" && error.trim()) return error;
	return fallback;
}

function displayNameFor(id: string): string {
	return id
		.split("-")
		.filter((part) => part.length > 0)
		.map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
		.join(" ");
}

function unavailableCapabilities(): ConnectorRecoveryCapabilities {
	return { repair: false, reinitialize: false, reinitializeRequiresConfirmation: false };
}

function defaultHealth(installed: boolean, detected: boolean, checkedAt: string): HarnessConnectorHealth {
	if (installed)
		return {
			status: "unknown",
			message: "Signet integration files are installed. This connector does not check runtime health.",
			checkedAt,
		};
	if (detected) {
		return {
			status: "degraded",
			message: "Harness detected; Signet integration is not configured.",
			checkedAt,
		};
	}
	return { status: "unhealthy", message: "Signet integration is not installed.", checkedAt };
}

function normalizeHealth(
	result: ConnectorHealth,
	installed: boolean,
	detected: boolean,
	checkedAt: string,
): HarnessConnectorHealth {
	if (!isHealthStatus(result.status)) return defaultHealth(installed, detected, checkedAt);
	return {
		status: result.status,
		message: result.message.trim() || defaultHealth(installed, detected, checkedAt).message,
		checkedAt,
	};
}

function readCapabilities(connector: BaseConnector): ConnectorRecoveryCapabilities {
	try {
		const candidate = connector.getRecoveryCapabilities?.();
		if (!candidate) return unavailableCapabilities();
		return {
			repair: candidate.repair === true,
			reinitialize: candidate.reinitialize === true,
			reinitializeRequiresConfirmation:
				candidate.reinitialize === true && candidate.reinitializeRequiresConfirmation === true,
		};
	} catch {
		return unavailableCapabilities();
	}
}

function readIconAsset(connector: BaseConnector): string | null {
	try {
		const icon = connector.getIconAsset();
		return typeof icon === "string" && icon.trim() ? icon.trim() : null;
	} catch {
		return null;
	}
}

function unavailableStatus(
	id: string,
	configured: boolean,
	checkedAt: string,
	error: unknown,
	lastSeen: string | null,
): HarnessConnectorStatus {
	return {
		id,
		inspectionStatus: "unavailable",
		displayName: displayNameFor(id),
		kind: "harness",
		description: "Harness connector",
		icon: null,
		available: false,
		configured,
		detected: false,
		installed: false,
		relevant: configured || lastSeen !== null,
		configPath: null,
		lastSeen,
		capabilities: unavailableCapabilities(),
		health: {
			status: "unknown",
			message: `Connector plugin failed to load: ${errorMessage(error, "unknown loader error")}`,
			checkedAt,
		},
	};
}

export async function inspectRegisteredConnector(
	id: string,
	loader: HarnessConnectorLoader,
	configured: boolean,
	lastSeen: string | null,
	checkedAt: string,
): Promise<HarnessConnectorStatus> {
	let connector: BaseConnector;
	try {
		connector = await loader();
	} catch (error) {
		return unavailableStatus(id, configured, checkedAt, error, lastSeen);
	}

	let configPath: string | null = null;
	try {
		configPath = connector.getConfigPath();
	} catch {}

	let detected = false;
	try {
		detected = connector.isDetected?.() ?? (configPath !== null && existsSync(configPath));
	} catch {
		detected = false;
	}

	let installed = false;
	try {
		installed = connector.isInstalled();
	} catch (error) {
		return {
			...unavailableStatus(id, configured, checkedAt, error, lastSeen),
			displayName: connector.name || displayNameFor(id),
			icon: readIconAsset(connector),
			health: {
				status: "unknown",
				message: `Installation inspection failed: ${errorMessage(error, "unknown inspection error")}`,
				checkedAt,
			},
		};
	}

	let health = defaultHealth(installed, detected, checkedAt);
	let inspectionStatus: HarnessConnectorStatus["inspectionStatus"] = "complete";
	try {
		const inspection = await connector.inspectHealth?.();
		if (inspection) health = normalizeHealth(inspection, installed, detected, checkedAt);
	} catch (error) {
		inspectionStatus = "unavailable";
		health = {
			status: "unknown",
			message: `Health inspection failed: ${errorMessage(error, "unknown inspection error")}`,
			checkedAt,
		};
	}

	return {
		id,
		inspectionStatus,
		displayName: connector.name || displayNameFor(id),
		kind: "harness",
		description: "Harness connector",
		icon: readIconAsset(connector),
		available: true,
		configured,
		detected,
		installed,
		relevant: configured || detected || installed || lastSeen !== null,
		configPath,
		lastSeen,
		capabilities: readCapabilities(connector),
		health,
	};
}

export function getHarnessLoader(
	id: string,
	registry: HarnessRegistry = HARNESS_INSTALLERS,
): HarnessConnectorLoader | null {
	return Object.entries(registry).find(([registeredId]) => registeredId === id)?.[1] ?? null;
}

export async function createHarnessConnector(
	id: string,
	options: HarnessOptions = {},
	registry: HarnessRegistry = HARNESS_INSTALLERS,
): Promise<BaseConnector | null> {
	const loader = getHarnessLoader(id, registry);
	return loader ? loader(options) : null;
}
