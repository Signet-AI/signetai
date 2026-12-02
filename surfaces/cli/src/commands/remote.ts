import { confirm } from "@inquirer/prompts";
import { attemptAsync } from "@signet/core/attempt";
import { resolveSignetDaemonUrl } from "@signet/core/daemon-url";
import type { Command } from "commander";
import { SignetApiError, SignetTransport, SignetUnauthorizedError } from "../../../../libs/sdk/src/index.js";
import {
	NodeTransport,
	type ResolveTargetOptions,
	type ResolvedTarget,
	resolveTarget,
} from "../../../../libs/sdk/src/node.js";
import {
	type TailscaleRunner,
	disableServe,
	enableServe,
	tailnetHost,
	tailscaleRunner,
} from "../lib/tailscale-serve.js";

export interface RemoteConvertOptions {
	readonly passwordStdin?: boolean;
	readonly nonInteractive: boolean;
	readonly orgName?: string;
	readonly username?: string;
	readonly json?: boolean;
}

export interface RemoteCommandDeps extends ResolveTargetOptions {
	readonly print?: (value: string) => void;
	readonly tailscale?: TailscaleRunner;
	readonly confirmAttempts?: number;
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
const PROXIES = ["127.0.0.1", "::1"];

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
				"The conversion finished, but the daemon did not come back in organization mode. Run `signet daemon restart`, then `signet remote enable` again.",
				1,
				"restart_pending",
			);
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	if (!options.json) print("Step 2 of 3: checking this machine's sign-in…");
	return true;
}

async function session(
	url: string,
	deps: RemoteCommandDeps,
): Promise<{ target: ResolvedTarget; transport: NodeTransport }> {
	const target = await resolveTarget({ ...deps, flagUrl: url, harness: undefined });
	if (target.credential.source === "none")
		throw new RemoteSetupError(
			`Sign in on this machine first: signet login --url ${new URL(url).origin}`,
			3,
			"missing_credential",
		);
	return { target, transport: new NodeTransport(target, { env: deps.env }) };
}

async function verify(
	local: NodeTransport,
	target: ResolvedTarget,
	publicUrl: string,
	deps: RemoteCommandDeps,
): Promise<string> {
	const attempts = Math.max(1, deps.confirmAttempts ?? 20);
	let last: unknown;
	for (let attempt = 0; attempt < attempts; attempt++) {
		const started = await local.post<{ nonce: string; publicUrl: string }>("/api/org/public-url/verify", { publicUrl });
		const remote = new NodeTransport(
			{ ...target, url: started.publicUrl, origin: started.publicUrl, remote: true },
			{ env: deps.env, retries: 0 },
		);
		try {
			const confirmed = await remote.post<{ publicUrl: string }>("/api/org/public-url/confirm", {
				nonce: started.nonce,
			});
			return confirmed.publicUrl;
		} catch (error) {
			last = error;
			if (
				!(error instanceof SignetApiError) ||
				error.status === 401 ||
				(error.status !== 400 && error.status !== 409 && error.status < 500)
			)
				throw error;
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
	throw new RemoteSetupError(
		`${publicUrl} did not reach this Signet over HTTPS (${last instanceof Error ? last.message : String(last)}). Check that the proxy forwards to ${target.origin} and sets X-Forwarded-Proto and X-Forwarded-Host.`,
		1,
		"public_url_unverified",
	);
}

export async function enableRemote(options: RemoteOptions, deps: RemoteCommandDeps = {}) {
	const env = deps.env ?? process.env;
	const url = localUrl(env);
	const converted = await convertFirst(url, options, deps);
	await requireClaimed(url);
	const { target, transport } = await session(url, deps);
	if (converted && !options.json) (deps.print ?? console.log)("Step 3 of 3: enabling remote access…");
	const backend = `http://127.0.0.1:${new URL(url).port || "80"}`;
	let serve: "configured" | "unchanged" | "not-used" = "not-used";
	let publicUrl = options.publicUrl;
	if (!publicUrl) {
		const run = deps.tailscale ?? tailscaleRunner("tailscale", env);
		const host = await tailnetHost(run);
		serve = await enableServe(run, host, backend);
		publicUrl = `https://${host}`;
	}
	await transport.patch("/api/org/operator/settings", { section: "trustedProxies", value: PROXIES });
	const verified = await verify(transport, target, publicUrl, deps);
	return {
		enabled: true,
		publicUrl: verified,
		exposure: options.publicUrl ? "public-url" : "tailscale-serve",
		serve,
		trustedProxies: PROXIES,
		joinCommand: `signet setup --join ${verified}`,
	};
}

export async function disableRemote(deps: RemoteCommandDeps = {}) {
	const env = deps.env ?? process.env;
	const url = localUrl(env);
	await requireClaimed(url);
	const { transport } = await session(url, deps);
	const run = deps.tailscale ?? tailscaleRunner("tailscale", env);
	const host = await attemptAsync(() => tailnetHost(run));
	const serve =
		host === undefined ? "unavailable" : await disableServe(run, host, `http://127.0.0.1:${new URL(url).port || "80"}`);
	await transport.del("/api/org/public-url");
	return { enabled: false, serve, publicUrl: null };
}

function report(error: unknown, json: boolean): void {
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
			? "Your session for this machine expired. Run `signet login` against the local daemon and retry."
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
								: "Remote access disabled. Devices already signed in keep their sessions until you revoke them in Account → Devices and connectors.",
				);
			} catch (error) {
				report(error, json);
			}
		});
}
