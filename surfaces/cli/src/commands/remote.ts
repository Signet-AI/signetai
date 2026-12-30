import { confirm, isPromptCanceled } from "../lib/prompts.js";
import { attemptAsync } from "@signet/core/attempt";
import { resolveSignetDaemonUrl } from "@signet/core/daemon-url";
import type { Command } from "commander";
import { SignetApiError, SignetTransport, SignetUnauthorizedError } from "../../../../libs/sdk/src/index.js";
import type { NodeTransport, ResolveTargetOptions } from "../../../../libs/sdk/src/node.js";
import { cliTransportContext, resolveCliTarget } from "../lib/organization-target.js";
import { createCliNodeTransport } from "../lib/socket-transport.js";

export interface RemoteConvertOptions {
	readonly passwordStdin?: boolean;
	readonly nonInteractive: boolean;
	readonly orgName?: string;
	readonly username?: string;
	readonly json?: boolean;
}

export interface RemoteCommandDeps extends ResolveTargetOptions {
	readonly print?: (value: string) => void;
	readonly host?: () => Promise<HostTransport>;
	readonly convert?: (options: RemoteConvertOptions) => Promise<void>;
	readonly confirm?: (message: string) => Promise<boolean>;
	readonly interactive?: boolean;
	readonly modeTimeoutMs?: number;
}

interface RemoteOptions {
	readonly publicUrl?: string;
	readonly json?: boolean;
	readonly yes?: boolean;
	readonly passwordStdin?: boolean;
	readonly orgName?: string;
	readonly username?: string;
}

interface AuthMethods {
	readonly mode?: string;
	readonly organization?: { readonly claimed?: boolean };
}

export class RemoteSetupError extends Error {
	constructor(
		message: string,
		readonly exitCode: number,
		readonly reason: string,
	) {
		super(message);
	}
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

function localUrl(env: NodeJS.ProcessEnv): string {
	const url = resolveSignetDaemonUrl({ env });
	if (!LOOPBACK.has(new URL(url).hostname))
		throw new RemoteSetupError(
			`signet remote runs on the machine that hosts Signet; ${url} is not this machine's loopback daemon.`,
			1,
			"not_instance_host",
		);
	return url;
}

async function authMethods(url: string): Promise<AuthMethods> {
	return new SignetTransport({ baseUrl: url, retries: 0 }).get<AuthMethods>("/api/auth/methods");
}

function localModeError(convertible: boolean): RemoteSetupError {
	return new RemoteSetupError(
		[
			"This Signet is still a personal workspace in local mode, so other devices have nothing to sign in to.",
			"Convert it first, then run this command again:",
			"",
			"  signet org convert",
			"",
			"Conversion keeps your memories private to you and makes you the only user.",
			...(convertible ? ["Or run signet remote enable --yes --password-stdin to convert and enable in one step."] : []),
		].join("\n"),
		2,
		"local_mode",
	);
}

async function requireClaimed(url: string): Promise<void> {
	const methods = await authMethods(url);
	if (methods.mode !== "team") throw localModeError(false);
	if (methods.organization?.claimed !== true)
		throw new RemoteSetupError(
			"Finish setting up this instance first: run `signet setup --host` and create the first account.",
			2,
			"unclaimed",
		);
}

async function requireHostOrPersonal(url: string): Promise<void> {
	if ((await authMethods(url)).mode === "team") await requireClaimed(url);
}

async function convertFirst(url: string, options: RemoteOptions, deps: RemoteCommandDeps): Promise<boolean> {
	if ((await authMethods(url)).mode === "team") return false;
	const run = deps.convert;
	if (!run) throw localModeError(false);
	const interactive = deps.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
	if (!options.yes) {
		if (!interactive) throw localModeError(true);
		const accepted = await (deps.confirm ?? ((message) => confirm({ message, default: false })))(
			"This Signet is a personal workspace. Turn it into an organization, sign this machine in, and enable remote access now?",
		);
		if (!accepted) throw localModeError(true);
	}
	if (!interactive && !options.passwordStdin)
		throw new RemoteSetupError(
			"Converting without a terminal needs your new password on stdin: add --password-stdin.",
			2,
			"password_required",
		);
	const print = deps.print ?? console.log;
	if (!options.json) print("Step 1 of 3: turning this Signet into an organization…");
	await run({
		passwordStdin: options.passwordStdin,
		nonInteractive: !interactive,
		orgName: options.orgName,
		username: options.username,
		json: options.json,
	});
	const deadline = Date.now() + (deps.modeTimeoutMs ?? 60_000);
	for (;;) {
		const methods = await attemptAsync(() => authMethods(url));
		if (methods?.mode === "team" && methods.organization?.claimed === true) break;
		if (Date.now() > deadline)
			throw new RemoteSetupError(
				"The conversion has not finished switching this Signet to organization mode. Check signet org convert --status, then run signet remote enable again.",
				1,
				"mode_pending",
			);
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	if (!options.json) print("Step 2 of 3: checking this machine's sign-in…");
	return true;
}

export type HostTransport = Pick<NodeTransport, "get" | "post">;

async function hostTransport(deps: RemoteCommandDeps): Promise<HostTransport> {
	if (deps.host) return deps.host();
	const target = await resolveCliTarget({ local: true });
	return createCliNodeTransport(target, cliTransportContext(target), { timeoutMs: 180_000, retries: 0 });
}

function hostError(error: unknown): unknown {
	if (!(error instanceof SignetApiError)) return error;
	const body = error.body;
	const reason = typeof body === "object" && body !== null ? Reflect.get(body, "reason") : undefined;
	const message = typeof body === "object" && body !== null ? Reflect.get(body, "error") : undefined;
	if (reason === "local_mode") return localModeError(true);
	if (typeof reason !== "string") return error;
	return new RemoteSetupError(
		typeof message === "string" ? message : error.message,
		reason === "host_operation_local_only" ? 4 : 1,
		reason,
	);
}

export interface RemoteEnabled {
	readonly enabled: true;
	readonly publicUrl: string;
	readonly exposure: "public-url" | "tailscale-serve";
	readonly serve: "configured" | "unchanged" | "not-used";
	readonly trustedProxies: readonly string[];
	readonly joinCommand: string;
}

export async function enableRemote(options: RemoteOptions, deps: RemoteCommandDeps = {}): Promise<RemoteEnabled> {
	const env = deps.env ?? process.env;
	const url = localUrl(env);
	const converted = await convertFirst(url, options, deps);
	await requireClaimed(url);
	if (converted && !options.json) (deps.print ?? console.log)("Step 3 of 3: enabling remote access…");
	try {
		return await (await hostTransport(deps)).post<RemoteEnabled>(
			"/api/org/remote/enable",
			options.publicUrl ? { publicUrl: options.publicUrl } : {},
		);
	} catch (error) {
		throw hostError(error);
	}
}

export async function disableRemote(deps: RemoteCommandDeps = {}) {
	const env = deps.env ?? process.env;
	await requireHostOrPersonal(localUrl(env));
	try {
		return await (await hostTransport(deps)).post<{ enabled: false; serve: string; publicUrl: null }>(
			"/api/org/remote/disable",
			{},
		);
	} catch (error) {
		throw hostError(error);
	}
}

export async function remoteStatus(deps: RemoteCommandDeps = {}) {
	const env = deps.env ?? process.env;
	await requireHostOrPersonal(localUrl(env));
	try {
		return await (await hostTransport(deps)).get<Record<string, unknown>>("/api/org/remote");
	} catch (error) {
		throw hostError(error);
	}
}

function report(error: unknown, json: boolean): void {
	if (isPromptCanceled(error)) throw error;
	const exit =
		error instanceof RemoteSetupError
			? error.exitCode
			: error instanceof SignetUnauthorizedError || (error instanceof SignetApiError && error.status === 401)
				? 3
				: error instanceof SignetApiError && error.status === 403
					? 4
					: 1;
	const reason =
		error instanceof RemoteSetupError
			? error.reason
			: error instanceof SignetUnauthorizedError
				? error.reason
				: error instanceof SignetApiError
					? `http_${error.status}`
					: "remote_failed";
	const message =
		exit === 3 && !(error instanceof RemoteSetupError)
			? "The daemon refused this request. Run signet remote on the machine that runs Signet."
			: error instanceof Error
				? error.message
				: String(error);
	process.stderr.write(`${json ? JSON.stringify({ error: message, reason }) : message}\n`);
	process.exitCode = exit;
}

export function registerRemoteCommands(program: Command, deps: RemoteCommandDeps = {}): void {
	const print = deps.print ?? console.log;
	const remote = program.command("remote").description("Use this Signet from your other devices");
	remote
		.command("enable")
		.description("Expose this Signet to your devices over HTTPS (tailscale serve by default)")
		.option("--public-url <url>", "Use your own HTTPS reverse proxy instead of tailscale serve")
		.option("--yes", "On a personal workspace, convert it to an organization first without asking")
		.option("--password-stdin", "When converting, read your new organization password from stdin")
		.option("--org-name <name>", "When converting, the organization name")
		.option("--username <name>", "When converting, your organization username")
		.option("--json", "Machine-readable output")
		.action(async (options: RemoteOptions) => {
			const json = options.json === true || program.opts().json === true;
			try {
				const result = await enableRemote({ ...options, json }, deps);
				print(
					json
						? JSON.stringify(result)
						: [
								`Signet is reachable at ${result.publicUrl}`,
								"",
								"On your other device, run:",
								"",
								`  ${result.joinCommand}`,
								"",
								"Approve the sign-in there with your Signet password, or from this machine's dashboard.",
							].join("\n"),
				);
			} catch (error) {
				report(error, json);
			}
		});
	remote
		.command("status")
		.description("Show whether this Signet is reachable from other devices")
		.option("--json", "Machine-readable output")
		.action(async (options: RemoteOptions) => {
			const json = options.json === true || program.opts().json === true;
			try {
				const result = await remoteStatus(deps);
				const tailscale = result.tailscale;
				const handler =
					typeof tailscale === "object" && tailscale !== null ? Reflect.get(tailscale, "handler") : undefined;
				print(
					json
						? JSON.stringify(result)
						: result.enabled
							? `Remote access is on at ${String(result.publicUrl)}`
							: handler === "signet"
								? "Remote access is off, but tailscale serve still forwards to this Signet. Run signet remote disable to remove it."
								: result.publicUrlInvalid === true
									? "Remote access is off. Public URL: not set (stored value invalid)."
									: "Remote access is off.",
				);
			} catch (error) {
				report(error, json);
			}
		});
	remote
		.command("disable")
		.description("Stop exposing this Signet to other devices")
		.option("--json", "Machine-readable output")
		.action(async (options: RemoteOptions) => {
			const json = options.json === true || program.opts().json === true;
			try {
				const result = await disableRemote(deps);
				print(
					json
						? JSON.stringify(result)
						: result.serve === "foreign"
							? "Public URL cleared. tailscale serve points somewhere else, so it was left unchanged."
							: result.serve === "unavailable"
								? "Public URL cleared. Tailscale is not available here, so no serve handler was checked."
								: "Remote access disabled. Devices already signed in keep their sessions until you revoke them in Settings → Devices & sessions.",
				);
			} catch (error) {
				report(error, json);
			}
		});
}
