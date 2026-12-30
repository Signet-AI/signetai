import { readFile, rm } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { input, password as passwordPrompt } from "../lib/prompts.js";
import {
	DISPLAY_NAME_HELP,
	USERNAME_HELP,
	attempt,
	attemptAsync,
	parseSimpleYaml,
	resolveWorkspacePath,
	resolveWorkspaceLayout,
	suggestUsername,
	usernameProblem,
} from "@signet/core";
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
import { connectorRegistryKey } from "@signet/connector-base";
import { sameWorkspace } from "../lib/host-target.js";
import { cliTransportContext, resolveCliTarget } from "../lib/organization-target.js";
import { createCliNodeTransport, selectLocalSocket } from "../lib/socket-transport.js";
import { readPasswordFromStdin } from "../lib/stdin-secret.js";
import { saveSnapshotProtection } from "../lib/workspace-protection.js";
import { reportCommandError } from "./auth.js";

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
	readonly status?: boolean;
	readonly wait?: boolean;
	readonly json?: boolean;
	readonly nonInteractive?: boolean;
}
interface LabelingAgent {
	readonly agentId: string;
	readonly status: string;
	readonly labeled: number;
	readonly error: string | null;
}
export interface ConversionView {
	readonly jobId: string;
	readonly phase: string;
	readonly status: string;
	readonly mode: string;
	readonly modeApplied: boolean;
	readonly snapshot?: string | null;
	readonly labeling: {
		readonly done: boolean;
		readonly pending?: number;
		readonly failed?: number;
		readonly complete?: number;
		readonly errors?: readonly string[];
		readonly agents?: readonly LabelingAgent[];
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
	readonly print?: (line: string) => void;
	readonly env?: NodeJS.ProcessEnv;
	readonly pollMs?: number;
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

function interactive(options: ConvertOptions): boolean {
	return !options.nonInteractive && process.stdin.isTTY === true;
}

function hostUser(env: NodeJS.ProcessEnv): string {
	return env.USER ?? env.USERNAME ?? attempt(() => userInfo().username) ?? "";
}

export async function claimantIdentity(
	options: ConvertOptions,
	env: NodeJS.ProcessEnv,
	print: (line: string) => void,
): Promise<{ username: string; displayName: string; organizationName: string }> {
	const suggested = suggestUsername(hostUser(env));
	if (!interactive(options) || options.passwordStdin) {
		const username = options.username ?? suggested;
		const problem = usernameProblem(username);
		if (problem) throw new SignetError(`Username "${username}": ${problem}`, "invalid_username");
		const displayName = options.displayName ?? username;
		return { username, displayName, organizationName: options.orgName ?? `${displayName}'s Signet` };
	}
	const organizationName =
		options.orgName ??
		(await input({ message: "Organization name", default: `${hostUser(env) || suggested}'s Signet` })).trim();
	let username = options.username;
	if (!username) {
		print(`Username: ${USERNAME_HELP}`);
		username = await input({
			message: "Username",
			default: suggested,
			validate: (value) => usernameProblem(value.trim()) ?? true,
		});
	}
	const problem = usernameProblem(username.trim());
	if (problem) throw new SignetError(`Username "${username}": ${problem}`, "invalid_username");
	let displayName = options.displayName;
	if (!displayName) {
		print(`Display name: ${DISPLAY_NAME_HELP}`);
		displayName = await input({ message: "Display name", default: hostUser(env) || username });
	}
	return { username: username.trim(), displayName: displayName.trim(), organizationName };
}

async function claimantPassword(options: ConvertOptions): Promise<string> {
	if (options.passwordStdin) return readPasswordFromStdin();
	if (!interactive(options))
		throw new SignetError("Pass --password-stdin in non-interactive mode", "interactive_required");
	const first = await passwordPrompt({ message: "Password (12 or more characters)" });
	const second = await passwordPrompt({ message: "Repeat the password" });
	if (first !== second) throw new SignetError("Passwords do not match", "password_mismatch");
	return first;
}

export function describeLabeling(view: ConversionView): string {
	const labeling = view.labeling;
	if (view.phase === "complete" || labeling.done) return "Private labels are applied.";
	const agents = labeling.agents ?? [];
	const lines = agents.map(
		(agent) =>
			`  ${agent.agentId}: ${agent.status === "complete" ? "done" : agent.status === "failed" ? `failed (${agent.error ?? "unknown"})` : "labeling"}, ${agent.labeled} rows labeled`,
	);
	const total = (labeling.complete ?? 0) + (labeling.pending ?? 0) + (labeling.failed ?? 0);
	return [
		`Private labeling: ${labeling.complete ?? 0} of ${total} agents done. Nothing is visible to anyone else meanwhile, and invitations stay closed until it finishes.`,
		...lines,
	].join("\n");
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

type ConversionHost = Pick<NodeTransport, "get" | "post">;

async function connectHost(workspace: string) {
	const target = await resolveCliTarget({ local: true });
	const context = cliTransportContext(target, workspace);
	const socket = await selectLocalSocket(context.workspace, context.local, context.socket);
	const open = (control?: string): NodeTransport =>
		createCliNodeTransport(
			target,
			{ ...context, socket: socket ?? false },
			{
				timeoutMs: 300_000,
				retries: 0,
				...(control ? { headers: { "x-signet-conversion-token": control } } : {}),
			},
		);
	const url = await workspaceDaemonUrl(open(), workspace);
	const verify = async (): Promise<void> => {
		try {
			await workspaceDaemonUrl(open(), workspace);
		} catch (error) {
			if (error instanceof SignetError && error.code === "wrong_daemon") throw error;
			throw new SignetError(
				`Could not verify the daemon for ${workspace}: ${error instanceof Error ? error.message : String(error)}. Check the conversion with --status and the same options, then run the same command again.`,
				"daemon_check_failed",
			);
		}
	};
	const host = (control?: string): ConversionHost => {
		const client = open(control);
		return {
			get: async <T>(path: string) => {
				await verify();
				return client.get<T>(path);
			},
			post: async <T>(path: string, body?: unknown) => {
				await verify();
				return client.post<T>(path, body);
			},
		};
	};
	return { url, host };
}

async function waitForLabeling(
	connect: (token?: string) => ConversionHost,
	workspace: string,
	jobId: string,
	options: ConvertOptions,
	deps: ConvertDeps,
): Promise<ConversionView | null> {
	const print = deps.print ?? console.log;
	let last = "";
	for (;;) {
		const client = connect((await readState(workspace))?.controlToken);
		const view = await client.get<ConversionView>(`/api/org/convert/${encodeURIComponent(jobId)}`).catch((error) => {
			if (error instanceof SignetError && ["daemon_check_failed", "wrong_daemon"].includes(error.code)) throw error;
			return null;
		});
		if (!view) return null;
		const settled = view.phase === "complete" || view.labeling.done || (view.labeling.failed ?? 0) > 0;
		if (!options.json) {
			const line = describeLabeling(view);
			if (line !== last) print(line);
			last = line;
		}
		if (settled || options.wait === false) return view;
		await new Promise((resolve) => setTimeout(resolve, deps.pollMs ?? 2000));
	}
}

function printModeSwitch(view: ConversionView, print: (line: string) => void): void {
	if (view.modeApplied) return;
	print(
		`Signet has not switched to ${view.phase === "reverted" ? "personal" : "organization"} mode yet. Run signet org convert again to finish; no restart is needed.`,
	);
}

export async function workspaceDaemonUrl(host: Pick<NodeTransport, "get">, workspace: string): Promise<string> {
	const daemon = await host.get<{ agentsDir: string; port: number }>("/health");
	if (!sameWorkspace(daemon.agentsDir, workspace))
		throw new SignetError(
			`This connection reaches ${daemon.agentsDir}, not ${workspace}. Start the daemon for ${workspace}, or check --path, --socket and SIGNET_PORT.`,
			"wrong_daemon",
		);
	return resolveSignetDaemonUrl({ env: { SIGNET_HOST: "127.0.0.1", SIGNET_PORT: String(daemon.port) } });
}

export async function convertWorkspace(options: ConvertOptions, deps: ConvertDeps = {}): Promise<unknown> {
	const env = deps.env ?? process.env;
	const print = deps.print ?? console.log;
	const workspace = options.path ?? resolveWorkspacePath().path;
	const state = await readState(workspace);
	const connection = await connectHost(workspace);
	const url = connection.url;
	const host = connection.host(state?.controlToken);
	const current = (await host.get<{ conversion: ConversionView | null }>("/api/org/convert")).conversion;
	if (options.status) {
		if (!options.json) {
			if (!current) print("This Signet has not been converted.");
			else {
				print(`Conversion ${current.jobId}: ${current.phase}${current.error ? ` (${current.error})` : ""}`);
				if (current.phase === "cutover" || current.phase === "labeling") print(describeLabeling(current));
				printModeSwitch(current, print);
			}
		}
		return { conversion: current };
	}
	if (options.revert) {
		if (!current) throw new SignetError("No conversion to revert", "not_found");
		if (!options.json) print("Removing private labels and returning to personal mode…");
		const reverted = await host.post<ConversionView & { changedFiles: string[] }>(
			`/api/org/convert/${encodeURIComponent(current.jobId)}/revert`,
			{},
		);
		if (state) await removeCredentials(workspace, state, env);
		if (!options.json) {
			print("This Signet is personal again. Your memory and everything captured since conversion stayed in place.");
			if (reverted.changedFiles.length)
				print(`Kept edited identity files beside the originals: ${reverted.changedFiles.join(", ")}`);
			printModeSwitch(reverted, print);
		}
		return reverted;
	}
	if (current && current.status === "running" && current.phase === "labeling") {
		const path = `/api/org/convert/${encodeURIComponent(current.jobId)}`;
		const retried =
			current.error === "labeling_failed"
				? await host.post<ConversionView & { rearmed: number }>(`${path}/labeling/retry`, {})
				: null;
		const status = retried ?? (await host.get<ConversionView>(path));
		const rearmed = retried?.rearmed ?? 0;
		if (!options.json && rearmed > 0)
			print(
				`Retrying ${rearmed} labeling job${rearmed === 1 ? "" : "s"} that failed (${current.labeling.errors?.join(", ") || "see signet logs"}).`,
			);
		const settled = await waitForLabeling(connection.host, workspace, current.jobId, options, deps);
		return { ...(settled ?? status), ...(retried ? { rearmed } : {}) };
	}
	let jobId: string;
	let phase: string;
	if (current && current.status === "running" && current.phase !== "prepared") {
		jobId = current.jobId;
		phase = current.phase;
	} else {
		const identity = await claimantIdentity(options, env, print);
		const secret = await claimantPassword(options);
		if (!options.json) print("Saving a snapshot of this workspace…");
		const prepared = await host.post<{ jobId: string; setupToken?: string; snapshot: string }>(
			"/api/org/convert/prepare",
			options.backupRoot ? { backupRoot: options.backupRoot } : {},
		);
		jobId = prepared.jobId;
		saveSnapshotProtection(workspace, prepared.snapshot);
		if (!options.json) print(`Snapshot saved to ${prepared.snapshot}`);
		const setupToken =
			prepared.setupToken ??
			(await readFile(join(resolveWorkspaceLayout(workspace).runtime, "setup-token"), "utf8")).trim();
		const bindings = parseHarnessBindings(
			options.harness?.length ? options.harness : await configuredHarnesses(workspace),
		);
		const result = await host.post<CommitResult>(`/api/org/convert/${encodeURIComponent(jobId)}/commit`, {
			setupToken,
			organizationName: identity.organizationName,
			admin: {
				username: identity.username,
				displayName: identity.displayName,
				...(options.email ? { email: options.email } : {}),
				password: secret,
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
			stored = await storeCredentials(workspace, new URL(url).origin, url, result, env);
		} catch (error) {
			const revoked = await attemptAsync(() =>
				host.post(`/api/org/convert/${encodeURIComponent(jobId)}/ack`, { keyIds: [], sessionStored: false }),
			);
			if (!revoked) print("Could not revoke the unstored credentials; rerun signet org convert to recover.");
			throw error;
		}
		const control = connection.host(result.controlToken);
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
				`Earlier credentials were not stored and have been revoked (${recovered.revoked.length}). Run signet login and signet connect for each harness.`,
			);
		phase = "credentials_stored";
	}
	const control = connection.host((await readState(workspace))?.controlToken);
	if (phase === "credentials_stored" || phase === "files_relocated" || phase === "cutover") {
		if (!options.json) print("Switching Signet to organization mode…");
		await control.post(`/api/org/convert/${encodeURIComponent(jobId)}/cutover`, {});
	}
	if (!options.json) print("This Signet is now an organization. Your existing memory is private to you.");
	const status = await waitForLabeling(connection.host, workspace, jobId, options, deps);
	if (!options.json && status) printModeSwitch(status, print);
	return status ?? { jobId, phase: "cutover" };
}

export function registerOrganizationConvert(program: Command, deps: ConvertDeps = {}): void {
	const org = program.commands.find((command) => command.name() === "org");
	if (!org) throw new Error("org command is not registered");
	org
		.command("convert")
		.description("Turn this personal Signet into an organization, or revert a recent conversion")
		.option("--path <path>", "Workspace path")
		.option("--org-name <name>", "Organization name")
		.option("--username <name>", `Username. ${USERNAME_HELP}`)
		.option("--display-name <name>", `Display name. ${DISPLAY_NAME_HELP}`)
		.option("--email <email>", "Your email")
		.option("--password-stdin", "Read your new password from stdin")
		.option("--harness <specs...>", "Harnesses to keep connected, as name or name=agent")
		.option("--legacy-keys <action>", "assign or revoke existing API keys", "assign")
		.option("--host-feature <features...>", "Host features to keep available in the dashboard")
		.option("--backup-root <path>", "Where the daemon writes the pre-conversion snapshot")
		.option("--revert", "Return to personal mode while you are the only user")
		.option("--status", "Show the conversion and private-labeling progress")
		.option("--no-wait", "Return once the mode has switched instead of waiting for private labeling")
		.option("--json", "Machine-readable output")
		.option("--non-interactive", "Never prompt")
		.action(async (options: ConvertOptions) => {
			try {
				const result = await convertWorkspace(options, deps);
				if (options.json) (deps.print ?? console.log)(JSON.stringify(result));
			} catch (error) {
				const body = error instanceof SignetApiError ? error.body : null;
				const reason = typeof body === "object" && body !== null ? Reflect.get(body, "reason") : undefined;
				reportCommandError(
					error instanceof SignetApiError && typeof reason === "string" && error.status !== 401 && error.status !== 403
						? new SignetError(error.message, reason)
						: error,
					options.json,
				);
			}
		});
}
