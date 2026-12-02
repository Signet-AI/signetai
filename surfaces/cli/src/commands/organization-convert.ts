import { readFile, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { password as passwordPrompt } from "@inquirer/prompts";
import { attemptAsync, parseSimpleYaml, resolveDefaultBasePath, resolveWorkspaceLayout } from "@signet/core";
import { resolveSignetDaemonUrl } from "@signet/core/daemon-url";
import type { Command } from "commander";
import { SignetApiError, SignetError } from "../../../../libs/sdk/src/index.js";
import {
	ConnectorRegistry,
	LoginStore,
	type NodeTransport,
	atomicPrivateWrite,
	connectorKeyFilePath,
	writeKeyFile,
} from "../../../../libs/sdk/src/node.js";
import { connectorRegistryKey } from "../lib/connector-registry.js";
import { resolveCliTarget } from "../lib/organization-target.js";
import { createCliNodeTransport } from "../lib/socket-transport.js";
import { readSecretFromStdin } from "../lib/stdin-secret.js";
import { createWorkspaceSnapshot, saveSnapshotProtection } from "../lib/workspace-protection.js";
import { reportAuthError } from "./auth.js";

interface ConvertOptions {
	readonly path?: string;
	readonly orgName?: string;
	readonly username?: string;
	readonly displayName?: string;
	readonly email?: string;
	readonly passwordStdin?: boolean;
	readonly harness?: string[];
	readonly legacyKeys?: "assign" | "revoke";
	readonly hostFeature?: string[];
	readonly backupRoot?: string;
	readonly revert?: boolean;
	readonly restart?: boolean;
	readonly json?: boolean;
	readonly nonInteractive?: boolean;
}
interface ConversionView {
	readonly jobId: string;
	readonly phase: string;
	readonly status: string;
	readonly restartRequired: boolean;
	readonly labeling: {
		readonly done: boolean;
		readonly pending?: number;
		readonly failed?: number;
		readonly complete?: number;
		readonly errors?: readonly string[];
	};
	readonly error: string | null;
	readonly changedFiles?: readonly string[];
}
interface CommitResult {
	readonly jobId: string;
	readonly controlToken: string;
	readonly organizationAgentId: string;
	readonly session: {
		readonly sessionId: string;
		readonly deviceId: string;
		readonly accessToken: string;
		readonly refreshToken: string;
		readonly accessExpiresAt: string;
		readonly refreshExpiresAt: string;
	};
	readonly keys: readonly {
		readonly registryKey: string;
		readonly harness: string;
		readonly agentId: string;
		readonly keyId: string;
		readonly deviceId: string;
		readonly secret: string;
	}[];
}
interface ClientState {
	readonly jobId: string;
	readonly origin: string;
	readonly controlToken: string;
	readonly registryKeys: readonly string[];
	readonly loginStored: boolean;
}
export interface ConvertDeps {
	readonly restart: (workspace: string) => Promise<void>;
	readonly print?: (line: string) => void;
	readonly env?: NodeJS.ProcessEnv;
}

const HARNESS_NAMES: Readonly<Record<string, string>> = {
	"claude-code": "claude-code",
	claude: "claude-code",
	codex: "codex",
	opencode: "opencode",
	pi: "pi",
	"oh-my-pi": "oh-my-pi",
	hermes: "hermes-agent",
	"hermes-agent": "hermes-agent",
	openclaw: "openclaw",
	kimi: "kimi",
	"muse-code": "muse-code",
	forge: "forge",
	gemini: "gemini",
};

function statePath(workspace: string): string {
	return join(resolveWorkspaceLayout(workspace).runtime, "conversion-client.json");
}
async function readState(workspace: string): Promise<ClientState | null> {
	let text: string;
	try {
		text = await readFile(statePath(workspace), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
	const value: unknown = JSON.parse(text);
	const registryKeys: unknown = typeof value === "object" && value !== null ? Reflect.get(value, "registryKeys") : null;
	if (
		typeof value !== "object" ||
		value === null ||
		typeof Reflect.get(value, "jobId") !== "string" ||
		typeof Reflect.get(value, "origin") !== "string" ||
		typeof Reflect.get(value, "controlToken") !== "string" ||
		!Array.isArray(registryKeys)
	)
		throw new SignetError("Conversion client state is corrupt", "conversion_state_corrupt");
	return {
		jobId: String(Reflect.get(value, "jobId")),
		origin: String(Reflect.get(value, "origin")),
		controlToken: String(Reflect.get(value, "controlToken")),
		registryKeys: registryKeys.map(String),
		loginStored: Reflect.get(value, "loginStored") === true,
	};
}

export function harnessRegistryKey(
	binding: { readonly harness: string; readonly agentId: string },
	bindings: readonly { readonly harness: string; readonly agentId: string }[],
	harnessKey: string,
): string {
	const shared = bindings.filter((entry) => entry.harness === binding.harness).length > 1;
	return !shared || binding.agentId === "default" ? harnessKey : `${harnessKey}.${binding.agentId}`;
}

export function parseHarnessBindings(specs: readonly string[]): { harness: string; agentId: string }[] {
	return specs.map((spec) => {
		const [raw, agent] = spec.split("=", 2);
		const harness = HARNESS_NAMES[(raw ?? "").trim()];
		if (!harness) throw new SignetError(`Unknown harness ${raw}`, "unknown_harness");
		return { harness, agentId: agent?.trim() || "default" };
	});
}

async function configuredHarnesses(workspace: string): Promise<string[]> {
	const text = await attemptAsync(() => readFile(join(workspace, "agent.yaml"), "utf8"));
	const config = parseSimpleYaml(text ?? "");
	const list = Reflect.get(config, "harnesses");
	return Array.isArray(list)
		? list.filter((item): item is string => typeof item === "string" && item in HARNESS_NAMES)
		: [];
}

function localOrigin(env: NodeJS.ProcessEnv): string {
	return new URL(resolveSignetDaemonUrl({ env: { SIGNET_HOST: "127.0.0.1", SIGNET_PORT: env.SIGNET_PORT } })).origin;
}

async function socketTransport(token?: string): Promise<NodeTransport> {
	return createCliNodeTransport(await resolveCliTarget({ local: true }), {
		timeoutMs: 300_000,
		retries: 0,
		...(token ? { headers: { "x-signet-conversion-token": token } } : {}),
	});
}

async function claimantPassword(options: ConvertOptions): Promise<string> {
	if (options.passwordStdin) return readSecretFromStdin(1024);
	if (options.nonInteractive || !process.stdin.isTTY)
		throw new SignetError("Pass --password-stdin in non-interactive mode", "interactive_required");
	const first = await passwordPrompt({ message: "Choose your organization password (12+ characters)" });
	const second = await passwordPrompt({ message: "Repeat it" });
	if (first !== second) throw new SignetError("Passwords do not match", "password_mismatch");
	return first;
}

async function storeCredentials(
	workspace: string,
	origin: string,
	url: string,
	result: CommitResult,
	env: NodeJS.ProcessEnv,
): Promise<{ keyIds: string[]; registryKeys: string[]; sessionStored: boolean }> {
	const options = { env };
	const keyIds: string[] = [];
	const registryKeys: string[] = [];
	const registry = new ConnectorRegistry(options);
	for (const key of result.keys) {
		const keyFile = await writeKeyFile(origin, key.registryKey, key.secret, options);
		await registry.set(key.registryKey, {
			url,
			keyFile,
			agentId: key.agentId,
			keyId: key.keyId,
			deviceId: key.deviceId,
		});
		const stored = (await registry.read())[key.registryKey];
		if (stored?.keyId !== key.keyId || stored.keyFile !== keyFile)
			throw new SignetError(`Connector registry readback failed for ${key.registryKey}`, "registry_readback");
		keyIds.push(key.keyId);
		registryKeys.push(key.registryKey);
	}
	const login = new LoginStore(origin, options);
	await login.save({
		accessToken: result.session.accessToken,
		refreshToken: result.session.refreshToken,
		accessExpiresAt: result.session.accessExpiresAt,
		refreshExpiresAt: result.session.refreshExpiresAt,
	});
	const state: ClientState = {
		jobId: result.jobId,
		origin,
		controlToken: result.controlToken,
		registryKeys,
		loginStored: true,
	};
	await atomicPrivateWrite(statePath(workspace), JSON.stringify(state));
	return { keyIds, registryKeys, sessionStored: true };
}

async function removeCredentials(workspace: string, state: ClientState, env: NodeJS.ProcessEnv): Promise<void> {
	const options = { env };
	const registry = new ConnectorRegistry(options);
	const entries = await registry.read();
	for (const key of state.registryKeys) {
		if (entries[key] && new URL(entries[key].url).origin === state.origin) await registry.remove(key);
		await rm(connectorKeyFilePath(state.origin, key, options), { force: true });
	}
	if (state.loginStored) await new LoginStore(state.origin, options).clear();
	await rm(statePath(workspace), { force: true });
}

export async function convertWorkspace(options: ConvertOptions, deps: ConvertDeps): Promise<unknown> {
	const env = deps.env ?? process.env;
	const print = deps.print ?? console.log;
	const workspace = options.path ?? resolveDefaultBasePath();
	const origin = localOrigin(env);
	const url = resolveSignetDaemonUrl({ env: { SIGNET_HOST: "127.0.0.1", SIGNET_PORT: env.SIGNET_PORT } });
	const state = await readState(workspace);
	const host = await socketTransport(state?.controlToken);
	const current = (await host.get<{ conversion: ConversionView | null }>("/api/org/convert")).conversion;
	if (options.revert) {
		if (!current) throw new SignetError("No conversion to revert", "not_found");
		const reverted = await host.post<ConversionView & { changedFiles: string[] }>(
			`/api/org/convert/${encodeURIComponent(current.jobId)}/revert`,
			{},
		);
		if (state) await removeCredentials(workspace, state, env);
		if (options.restart !== false) await deps.restart(workspace);
		if (!options.json) {
			print("This Signet is personal again. Your memory and everything captured since conversion stayed in place.");
			if (reverted.changedFiles.length)
				print(`Kept edited identity files beside the originals: ${reverted.changedFiles.join(", ")}`);
		}
		return reverted;
	}
	if (current && current.status === "running" && current.phase === "labeling") {
		const path = `/api/org/convert/${encodeURIComponent(current.jobId)}`;
		const status =
			current.error === "labeling_failed"
				? await host.post<ConversionView & { rearmed: number }>(`${path}/labeling/retry`, {})
				: await host.get<ConversionView>(path);
		if (!options.json) {
			const labeling = status.labeling;
			const total = (labeling.complete ?? 0) + (labeling.pending ?? 0) + (labeling.failed ?? 0);
			print(
				labeling.done
					? "Private labels are applied."
					: `Private labeling is still running: ${labeling.complete ?? 0} of ${total} agents done. Nothing is visible to anyone else meanwhile, and invitations stay closed until it finishes.`,
			);
			if ("rearmed" in status && status.rearmed > 0)
				print(
					`Retrying ${status.rearmed} labeling job${status.rearmed === 1 ? "" : "s"} that failed (${current.labeling.errors?.join(", ") || "see signet logs"}).`,
				);
		}
		return status;
	}
	let jobId: string;
	let phase: string;
	if (current && current.status === "running" && current.phase !== "prepared") {
		jobId = current.jobId;
		phase = current.phase;
	} else {
		const snapshot = createWorkspaceSnapshot(workspace, options.backupRoot);
		saveSnapshotProtection(workspace, snapshot.path);
		const prepared = await host.post<{ jobId: string; setupToken?: string }>("/api/org/convert/prepare", {
			snapshot: snapshot.path,
		});
		jobId = prepared.jobId;
		const setupToken =
			prepared.setupToken ??
			(await readFile(join(resolveWorkspaceLayout(workspace).runtime, "setup-token"), "utf8")).trim();
		const bindings = parseHarnessBindings(
			options.harness?.length ? options.harness : await configuredHarnesses(workspace),
		);
		const username = options.username ?? env.USER ?? "owner";
		const displayName = options.displayName ?? username;
		const result = await host.post<CommitResult>(`/api/org/convert/${encodeURIComponent(jobId)}/commit`, {
			setupToken,
			organizationName: options.orgName ?? `${displayName}'s Signet`,
			admin: {
				username,
				displayName,
				...(options.email ? { email: options.email } : {}),
				password: await claimantPassword(options),
			},
			harnesses: bindings.map((binding) => ({
				...binding,
				registryKey: harnessRegistryKey(binding, bindings, connectorRegistryKey(binding.harness, undefined, env)),
			})),
			legacyKeys: options.legacyKeys ?? "assign",
			hostFeatures: options.hostFeature ?? [],
			deviceName: `${hostname()} host CLI`,
		});
		let stored: Awaited<ReturnType<typeof storeCredentials>>;
		try {
			stored = await storeCredentials(workspace, origin, url, result, env);
		} catch (error) {
			const revoked = await attemptAsync(() =>
				host.post(`/api/org/convert/${encodeURIComponent(jobId)}/ack`, { keyIds: [], sessionStored: false }),
			);
			if (!revoked) print("Could not revoke the unstored credentials; rerun signet org convert to recover.");
			throw error;
		}
		const control = await socketTransport(result.controlToken);
		await control.post(`/api/org/convert/${encodeURIComponent(jobId)}/ack`, {
			keyIds: stored.keyIds,
			sessionStored: stored.sessionStored,
		});
		phase = "credentials_stored";
	}
	if (phase === "committed") {
		const recovered = await host.post<{ revoked: string[] }>(`/api/org/convert/${encodeURIComponent(jobId)}/ack`, {
			keyIds: [],
			sessionStored: false,
		});
		if (!options.json)
			print(
				`Earlier credentials were not stored and have been revoked (${recovered.revoked.length}). After the restart, run signet login and signet connect for each harness.`,
			);
		phase = "credentials_stored";
	}
	const control = await socketTransport((await readState(workspace))?.controlToken);
	if (phase === "credentials_stored" || phase === "files_relocated" || phase === "cutover")
		await control.post(`/api/org/convert/${encodeURIComponent(jobId)}/cutover`, {});
	if (options.restart !== false) await deps.restart(workspace);
	const statusClient = await socketTransport((await readState(workspace))?.controlToken);
	const status = await attemptAsync(() =>
		statusClient.get<ConversionView>(`/api/org/convert/${encodeURIComponent(jobId)}`),
	);
	if (!options.json) {
		print("This Signet is now an organization. Your existing memory is private to you.");
		print(
			status?.labeling.done
				? "Private labels are applied."
				: "Private labels are still being applied in the background; nothing is visible to anyone else meanwhile.",
		);
		if (options.restart === false) print("Restart the daemon to finish: signet daemon restart");
	}
	return status ?? { jobId, phase: "cutover" };
}

export function registerOrganizationConvert(program: Command, deps: ConvertDeps): void {
	const org = program.commands.find((command) => command.name() === "org");
	if (!org) throw new Error("org command is not registered");
	org
		.command("convert")
		.description("Turn this personal Signet into an organization, or revert a recent conversion")
		.option("--path <path>", "Workspace path")
		.option("--org-name <name>", "Organization name")
		.option("--username <name>", "Your organization username")
		.option("--display-name <name>", "Your display name")
		.option("--email <email>", "Your email")
		.option("--password-stdin", "Read your new password from stdin")
		.option("--harness <specs...>", "Harnesses to keep connected, as name or name=agent")
		.option("--legacy-keys <action>", "assign or revoke existing API keys", "assign")
		.option("--host-feature <features...>", "Host features to keep available in the dashboard")
		.option("--backup-root <path>", "Where to write the pre-conversion snapshot")
		.option("--revert", "Return to personal mode while you are the only user")
		.option("--no-restart", "Do not restart the daemon at the end")
		.option("--json", "Machine-readable output")
		.option("--non-interactive", "Never prompt")
		.action(async (options: ConvertOptions) => {
			try {
				const result = await convertWorkspace(options, deps);
				if (options.json) (deps.print ?? console.log)(JSON.stringify(result));
			} catch (error) {
				const body = error instanceof SignetApiError ? error.body : null;
				const reason = typeof body === "object" && body !== null ? Reflect.get(body, "reason") : undefined;
				reportAuthError(
					error instanceof SignetApiError && typeof reason === "string" && error.status !== 401 && error.status !== 403
						? new SignetError(error.message, reason)
						: error,
					options.json,
				);
			}
		});
}
