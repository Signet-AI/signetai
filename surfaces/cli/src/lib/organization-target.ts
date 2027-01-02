import { resolveWorkspacePath } from "@signet/core";
import { selectLocalSocket } from "./socket-transport.js";
import { readDaemonUrlConfig } from "./daemon.js";
import { sameWorkspace } from "./host-target.js";
import { normalizeWorkspacePath } from "./workspace.js";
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
export interface CliSelection {
	readonly target: ResolvedTarget;
	readonly workspace: string;
	readonly local: boolean;
	readonly agent: string | undefined;
	readonly transport: NodeTransport | undefined;
	readonly socket: () => Promise<string | undefined>;
	readonly localCredential: (daemonOrigin: string) => Promise<TargetCredential | null>;
}
let requested: CliTargetOptions = {};
let selected: CliSelection | undefined;
let selectionFailure: SignetError | undefined;
export function cliWorkspace(): string {
	return normalizeWorkspacePath(requested.path ?? resolveWorkspacePath().path);
}
export function cliSelection(): CliSelection {
	if (selected) return selected;
	throw selectionFailure ?? new Error("No daemon is selected for this command");
}
export function cliTarget(): ResolvedTarget | undefined {
	return selected?.target;
}
export function cliTransport(): NodeTransport | undefined {
	return selected?.transport;
}
export function cliAgent(): string | undefined {
	return selected?.agent;
}
export async function selectionOr(options: CliTargetOptions, deps?: ResolveTargetOptions): Promise<CliSelection> {
	return selected ?? selectDaemon(options, deps);
}
export function selectHostDaemon(path = requested.path): Promise<CliSelection> {
	return selectDaemon({ ...requested, path, local: true, org: undefined, url: undefined });
}
export async function selectWorkspaceDaemon(path: string): Promise<CliSelection> {
	return selected && sameWorkspace(selected.workspace, path)
		? selected
		: selectDaemon({ ...requested, path, org: undefined });
}
async function resolveLocalCredential(
	deps: ResolveTargetOptions,
	savedUrl: string | undefined,
	nonInteractive: boolean,
	daemonOrigin: string,
): Promise<TargetCredential | null> {
	const env = deps.env ?? process.env;
	const origin = new URL(daemonOrigin).origin;
	const configured = [env.SIGNET_DAEMON_URL, deps.flagUrl, savedUrl].flatMap((url) => url?.trim() || []);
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
const keychainRequired = () =>
	new SignetError(
		"Keychain access requires interactive mode; provide an environment credential or protected key file",
		"interactive_required",
	);
export function credentialOptions<T extends ResolveTargetOptions>(deps: T, nonInteractive: boolean): T {
	if (!nonInteractive) return deps;
	return {
		...deps,
		keyring: {
			get: async () => {
				throw keychainRequired();
			},
			set: async () => {
				throw new SignetError("Keychain writes require interactive mode", "interactive_required");
			},
		},
	};
}
function hostTarget(env: NodeJS.ProcessEnv): ResolvedTarget {
	const url = resolveSignetDaemonUrl({ env: { SIGNET_HOST: "127.0.0.1", SIGNET_PORT: env.SIGNET_PORT } });
	return {
		url,
		origin: new URL(url).origin,
		remote: false,
		credential: { source: "none", get: async () => null },
	};
}
export async function selectDaemon(
	options: CliTargetOptions = {},
	deps: ResolveTargetOptions = {},
): Promise<CliSelection> {
	if (options.local && (options.org || options.url)) throw new Error("--local cannot be combined with --org or --url");
	const workspace = normalizeWorkspacePath(options.path ?? resolveWorkspacePath().path);
	const nonInteractive = options.nonInteractive === true;
	const savedUrl = () => deps.configUrl ?? readDaemonUrlConfig(workspace);
	const env = deps.env ?? process.env;
	const { keyring } = credentialOptions(deps, nonInteractive);
	const target = options.local
		? hostTarget(env)
		: await resolveTarget({
				...deps,
				keyring: nonInteractive && keyring ? { ...keyring, get: async () => ({ state: "unsupported" }) } : keyring,
				flagUrl: options.url ?? deps.flagUrl,
				get configUrl() {
					return savedUrl();
				},
			});
	if (options.org && !target.remote)
		throw new Error("No organization instance is configured. Run `signet login --url <url>`.");
	if (nonInteractive && target.remote && target.credential.source === "none") throw keychainRequired();
	const explicitSocket = typeof options.socket === "string";
	const local = !target.remote && !target.named && !explicitSocket;
	let connection: Promise<string | undefined> | undefined;
	return {
		target,
		workspace,
		local,
		agent: options.agent,
		transport: target.remote ? new NodeTransport(target, { env: deps.env }) : undefined,
		socket: async () => {
			connection ??= selectLocalSocket(workspace, !target.remote && (local || explicitSocket), options.socket);
			const path = await connection;
			return path && selectLocalSocket(workspace, true, path);
		},
		localCredential: async (origin) =>
			local ? resolveLocalCredential(deps, savedUrl(), nonInteractive, origin) : null,
	};
}
const workspaceProcessCommands = new Set(["start", "stop", "restart"]);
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
	selectionFailure = undefined;
	requested = {};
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
		const localSetup = top.name() === "setup" && options.nonInteractive && !options.org && !options.url;
		requested = {
			...options,
			path: command.optsWithGlobals<CliTargetOptions>().path,
			local: options.local || localSetup,
		};
		const setupWithoutTarget =
			top.name() === "setup" && (options.join !== undefined || options.host === true || options.schema === true);
		if (setupWithoutTarget || targetOwningCommands.has(path.join(" "))) return;
		const daemonCommand = path[0] === "daemon" ? path.slice(1).join(" ") : path.join(" ");
		if (typeof options.socket === "string" && workspaceProcessCommands.has(daemonCommand))
			throw new Error(
				`\`signet daemon ${daemonCommand}\` acts on a workspace, not on a socket. Use --path <workspace> instead of --socket.`,
			);
		if (options.nonInteractive && top.name() === "dashboard")
			throw new SignetError("Browser opening is disabled by --non-interactive", "non_interactive");
		try {
			selected = await selectDaemon(requested, deps);
		} catch (error) {
			const reportsLocally = daemonCommand === "status" || daemonCommand === "doctor";
			if (!reportsLocally || !(error instanceof SignetError) || error.code !== "invalid_config") throw error;
			selectionFailure = error;
			return;
		}
		const remoteCapable = remoteCommands.has(path.join(" "));
		if (
			selected.target.remote &&
			!options.org &&
			!remoteCapable &&
			selected.target.origin === hostTarget(deps.env ?? process.env).origin
		)
			selected = await selectDaemon({ ...requested, local: true, url: undefined }, deps);
		const { target } = selected;
		if (!target.remote) return;
		if (typeof options.socket === "string") throw new Error("--socket cannot target a remote instance");
		if (top.name() === "import" && !options.agent) throw new Error("Organization imports require --agent <id>.");
		if (!remoteCapable) throw new Error(localOnlyMessage(new URL(target.url).hostname));
	});
}
