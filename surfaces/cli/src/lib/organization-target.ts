import { attempt, resolveWorkspacePath } from "@signet/core";
import type { CliTransportContext } from "./socket-transport.js";
import { readDaemonUrlConfig } from "./daemon.js";
import { resolve } from "node:path";
import { SignetError } from "../../../../libs/sdk/src/index.js";
import { resolveSignetDaemonUrl } from "@signet/core/daemon-url";
import type { Command } from "commander";
import {
	NodeTransport,
	resolveTarget,
	type ResolvedTarget,
	type ResolveTargetOptions,
	type TargetCredential,
} from "../../../../libs/sdk/src/node.js";

export interface CliTargetOptions {
	readonly json?: boolean;
	readonly path?: string;
	readonly local?: boolean;
	readonly socket?: string | false;
	readonly org?: boolean;
	readonly url?: string;
	readonly agent?: string;
	readonly nonInteractive?: boolean;
	readonly join?: string;
	readonly host?: boolean;
	readonly schema?: boolean;
}
const localWorkspaceTargets = new WeakSet<ResolvedTarget>();
let workspace: string | undefined;
export function cliWorkspace(): string | undefined {
	return workspace;
}
export function cliLocalWorkspace(target = selected): boolean {
	return target !== undefined && localWorkspaceTargets.has(target);
}
let selected: ResolvedTarget | undefined;
let transport: NodeTransport | undefined;
let selectedAgent: string | undefined;
let selectedSocket: string | false | undefined;
let localCredential: ((daemonOrigin: string) => Promise<TargetCredential | null>) | undefined;
export function cliLocalCredential(daemonOrigin: string): Promise<TargetCredential | null> {
	return localCredential?.(daemonOrigin) ?? Promise.resolve(null);
}
async function resolveLocalCredential(
	deps: ResolveTargetOptions,
	nonInteractive: boolean,
	daemonOrigin: string,
): Promise<TargetCredential | null> {
	const env = deps.env ?? process.env;
	const origin = new URL(daemonOrigin).origin;
	const configured = [env.SIGNET_DAEMON_URL, deps.flagUrl, deps.configUrl].flatMap((url) => url?.trim() || []);
	if (configured.some((url) => new URL(resolveSignetDaemonUrl({ env: { SIGNET_DAEMON_URL: url } })).origin !== origin))
		return null;
	const target = await resolveTarget(
		credentialOptions(
			{ ...deps, harness: undefined, flagKey: undefined, flagUrl: origin, configUrl: undefined },
			nonInteractive,
		),
	);
	return target.credential.source === "none" ? null : target.credential;
}
export function cliSocket(): string | false | undefined {
	return selectedSocket;
}
export function cliTransportContext(target: ResolvedTarget, path = workspace): CliTransportContext {
	return {
		workspace: resolve(path ?? resolveWorkspacePath().path),
		local: !target.remote && (localWorkspaceTargets.has(target) || typeof selectedSocket === "string"),
		socket: selectedSocket,
	};
}
export function cliTarget(): ResolvedTarget | undefined {
	return selected;
}
export function cliTransport(): NodeTransport | undefined {
	return transport;
}
export function cliAgent(): string | undefined {
	return selectedAgent;
}
export function credentialOptions<T extends ResolveTargetOptions>(deps: T, nonInteractive: boolean): T {
	if (!nonInteractive) return deps;
	return {
		...deps,
		keyring: {
			get: async () => {
				throw new SignetError(
					"Keychain access requires interactive mode; provide an environment credential or protected key file",
					"interactive_required",
				);
			},
			set: async () => {
				throw new SignetError("Keychain writes require interactive mode", "interactive_required");
			},
		},
	};
}
export async function resolveCliTarget(
	options: CliTargetOptions,
	deps: ResolveTargetOptions = {},
): Promise<ResolvedTarget> {
	if (options.local && (options.org || options.url)) throw new Error("--local cannot be combined with --org or --url");
	if (options.local) {
		const env = deps.env ?? process.env;
		const url = resolveSignetDaemonUrl({ env: { SIGNET_HOST: "127.0.0.1", SIGNET_PORT: env.SIGNET_PORT } });
		const target: ResolvedTarget = {
			url,
			origin: new URL(url).origin,
			remote: false,
			credential: { source: "none", get: async () => null },
		};
		localWorkspaceTargets.add(target);
		return target;
	}
	if (
		options.nonInteractive &&
		!options.org &&
		!options.url &&
		!deps.flagUrl &&
		!deps.configUrl &&
		!(deps.env ?? process.env).SIGNET_DAEMON_URL &&
		!(deps.env ?? process.env).SIGNET_API_KEY &&
		!(deps.env ?? process.env).SIGNET_API_KEY_FILE
	)
		return resolveCliTarget({ local: true }, deps);
	const target = await resolveTarget(
		credentialOptions({ ...deps, flagUrl: options.url ?? deps.flagUrl }, options.nonInteractive === true),
	);
	if (options.org && !target.remote)
		throw new Error("No organization instance is configured. Run `signet login --url <url>`.");
	if (
		!target.remote &&
		!options.url &&
		!deps.flagUrl &&
		!deps.configUrl &&
		!(deps.env ?? process.env).SIGNET_DAEMON_URL?.trim()
	)
		localWorkspaceTargets.add(target);
	return target;
}
function localDaemonOrigin(env: NodeJS.ProcessEnv): string {
	return new URL(resolveSignetDaemonUrl({ env: { SIGNET_HOST: "127.0.0.1", SIGNET_PORT: env.SIGNET_PORT } })).origin;
}
export function localOnlyMessage(name: string): string {
	return `This manages a local daemon. Your current target is \`${name}\` (remote). Pass \`--local\`, or run it on the instance host.`;
}
function registerTargetFlags(command: Command): void {
	command.enablePositionalOptions();
	const inherited = command.parent?.opts<CliTargetOptions>();
	for (const [key, flags, description] of [
		["json", "--json", "Use JSON where supported and structure command errors"],
		["org", "--org", "Use the signed-in organization"],
		["local", "--local", "Use the local workspace"],
		["url", "--url <url>", "Override the instance URL"],
		["agent", "--agent <id>", "Agent for this request"],
		["socket", "--socket <path>", "Use a private local daemon socket"],
		["nonInteractive", "--non-interactive", "Never open a browser or prompt"],
	] as const) {
		if (!command.options.some((option) => option.attributeName() === key)) command.option(flags, description);
		const value = inherited?.[key];
		if (value !== undefined) command.setOptionValueWithSource(key, value, "cli");
	}
	if (!command.options.some((option) => option.long === "--no-socket"))
		command.option("--no-socket", "Force TCP instead of the local socket");
	command.hook("preSubcommand", (_parent, child) => registerTargetFlags(child));
}
const targetOwningCommands = new Set([
	"remote enable",
	"remote disable",
	"org convert",
	"org password reset",
	"connect",
	"disconnect",
	"connector mcp",
	"connector install",
	"connector rotate",
	"connector list",
	"connector doctor",
	"hook session-start",
	"hook user-prompt-submit",
	"hook notifications",
	"hook wake",
	"hook session-end",
	"hook stop",
	"hook pre-compaction",
	"hook compaction-complete",
	"hook synthesis",
]);
const remoteCommands = new Set([
	"login",
	"logout",
	"whoami",
	"dashboard",
	"status",
	"restart",
	"pause",
	"resume",
	"logs",
	"remember",
	"recall",
	"search",
	"memory list",
	"memory show",
	"session search",
	"session list",
	"sources list",
	"sources imports upload",
	"dream status",
	"import",
	"export",
	"export transcripts",
	"export bundle",
	"doctor",
	"daemon restart",
	"daemon pause",
	"daemon resume",
	"daemon status",
	"daemon logs",
	"embed audit",
	"embed backfill",
	"repair queue requeue",
	"repair queue retry-dead-capture",
	"repair queue cancel",
	"repair queue prune",
	"agent use",
	"agent transfer",
	"agent list",
	"agent add",
	"agent remove",
	"agent restore",
	"agent purge",
	"agent info",
	"agent show",
	"agent set",
	"secret put",
	"secret list",
	"secret delete",
	"secret get",
	"secret has",
	"api-key create",
	"api-key list",
	"api-key revoke",
	"auth sso set",
	"auth sso link",
	"auth sso unlink",
	"auth devices",
	"auth devices revoke",
	"auth devices rename",
	"auth sessions",
	"auth sessions revoke",
	"org remote-features list",
	"org remote-features allow",
	"org remote-features deny",
	"org users list",
	"org users invite",
	"org users role",
	"org users reactivate",
	"org users deactivate",
	"org teams list",
	"org teams create",
	"org teams show",
	"org teams delete",
	"org teams rename",
	"org teams add",
	"org teams remove",
	"org access",
	"org jobs",
	"org agents list",
	"audit",
	"classification list",
	"classification create",
	"classification audience",
	"classification jobs",
	"classification cancel",
	"classify",
]);
export function registerOrganizationTarget(program: Command, deps: ResolveTargetOptions = {}): void {
	selected = undefined;
	workspace = undefined;
	transport = undefined;
	selectedAgent = undefined;
	selectedSocket = undefined;
	localCredential = undefined;
	registerTargetFlags(program);
	program.hook("preAction", async (_root, command) => {
		for (const name of ["json", "nonInteractive"]) {
			if (program.getOptionValue(name) === true) command.setOptionValueWithSource(name, true, "cli");
		}
		let top = command;
		while (top.parent && top.parent !== program) top = top.parent;
		const path: string[] = [];
		for (let node: Command | null = command; node && node !== program; node = node.parent) path.unshift(node.name());
		const options = command.opts<CliTargetOptions>();
		const basePath = resolve(command.optsWithGlobals<CliTargetOptions>().path ?? resolveWorkspacePath().path);
		workspace = basePath;
		selectedSocket = options.socket;
		const setupWithoutTarget =
			top.name() === "setup" && (options.join !== undefined || options.host === true || options.schema === true);
		if (setupWithoutTarget || targetOwningCommands.has(path.join(" "))) return;
		if (options.nonInteractive && top.name() === "dashboard")
			throw new SignetError("Browser opening is disabled by --non-interactive", "non_interactive");
		const configUrl =
			top.name() === "status" || top.name() === "doctor" ? attempt(() => readDaemonUrlConfig(basePath)) : undefined;
		const localSetup = top.name() === "setup" && options.nonInteractive && !options.org && !options.url;
		selected = await resolveCliTarget(localSetup ? { local: true } : options, {
			...deps,
			configUrl: deps.configUrl ?? configUrl,
		});
		if (
			selected.remote &&
			!options.org &&
			!remoteCommands.has(path.join(" ")) &&
			selected.origin === localDaemonOrigin(deps.env ?? process.env)
		)
			selected = await resolveCliTarget({ local: true }, deps);
		selectedAgent = options.agent;
		const nonInteractive = options.nonInteractive === true;
		localCredential = cliLocalWorkspace(selected)
			? (daemonOrigin) => resolveLocalCredential(deps, nonInteractive, daemonOrigin)
			: undefined;
		if (selected.remote && typeof selectedSocket === "string")
			throw new Error("--socket cannot target a remote instance");
		transport = selected.remote ? new NodeTransport(selected, { env: deps.env }) : undefined;
		if (selected.remote && top.name() === "import" && !selectedAgent)
			throw new Error("Organization imports require --agent <id>.");

		if (selected.remote && !remoteCommands.has(path.join(" ")))
			throw new Error(localOnlyMessage(new URL(selected.url).hostname));
	});
}
