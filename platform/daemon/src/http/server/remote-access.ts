import { attempt, execFileHidden as execFile } from "@signet/core";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { IdentityError, readOrganization, setOrganizationPublicUrl } from "../../auth/organization-store";
import type { Principal } from "../../auth/principal";
import { reloadAuthority } from "../../auth/organization-mode-transition";
import { normalizeTrustedProxies } from "../../auth/request-network";
import { readAuthSetting, updateAuthSetting } from "../../config/runtime-file";
import { logger } from "../../runtime/logging/logger";
import { authorizeOperator } from "../../runtime/operator/settings";

const COMMAND_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_ATTEMPTS = 10;
const PROBE_INTERVAL_MS = 500;
const NONCE_TTL_MS = 60_000;
const PENDING_LIMIT = 32;
export const TRUSTED_LOOPBACK_PROXIES = ["127.0.0.1", "::1"] as const;
const PROBE_TRUSTED_PROXIES = normalizeTrustedProxies(TRUSTED_LOOPBACK_PROXIES);

export type TailscaleRunner = (args: readonly string[], signal: AbortSignal) => Promise<string>;

export class RemoteAccessError extends IdentityError {}

export class TailscaleCommandError extends Error {
	constructor(
		message: string,
		readonly missing: boolean,
	) {
		super(message);
	}
}

export const tailscaleCommand: TailscaleRunner = (args, signal) =>
	new Promise((resolve, reject) => {
		execFile(
			"tailscale",
			[...args],
			{ timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, signal, windowsHide: true },
			(error, stdout, stderr) => {
				if (error) {
					reject(
						new TailscaleCommandError(
							`tailscale ${args.join(" ")} failed: ${String(stderr || error.message)
								.trim()
								.slice(0, 500)}`,
							"code" in error && error.code === "ENOENT",
						),
					);
					return;
				}
				resolve(stdout);
			},
		);
	});

function object(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? Object.fromEntries(Object.entries(value))
		: {};
}

function parse(text: string, what: string): Record<string, unknown> {
	try {
		return object(JSON.parse(text || "{}"));
	} catch {
		throw new RemoteAccessError(503, "tailscale_unexpected_output", `Unexpected ${what} output from tailscale`);
	}
}

export async function tailnetHost(run: TailscaleRunner, signal: AbortSignal): Promise<string> {
	let output: string;
	try {
		output = await run(["status", "--json"], signal);
	} catch (error) {
		throw new RemoteAccessError(
			409,
			"tailscale_unavailable",
			`Tailscale is not available (${error instanceof Error ? error.message : String(error)}). Install and sign in to Tailscale, or use your own HTTPS proxy with a public URL.`,
		);
	}
	const status = parse(output, "status");
	if (status.BackendState !== "Running")
		throw new RemoteAccessError(409, "tailscale_disconnected", "Tailscale is not connected. Run `tailscale up` first.");
	const name = object(status.Self).DNSName;
	if (typeof name !== "string" || !/^[a-z0-9.-]+\.ts\.net\.?$/i.test(name))
		throw new RemoteAccessError(
			409,
			"tailscale_no_magicdns",
			"Tailscale did not report a MagicDNS name. Enable MagicDNS and HTTPS certificates for your tailnet.",
		);
	return name.replace(/\.$/, "").toLowerCase();
}

interface ServeEntry {
	readonly where: string;
	readonly path: string | null;
	readonly target: string;
	readonly funnel: boolean;
}

function serveEntries(config: Record<string, unknown>): ServeEntry[] {
	const funnel = object(config.AllowFunnel);
	const entries: ServeEntry[] = [];
	for (const [where, web] of Object.entries(object(config.Web)))
		for (const [path, handler] of Object.entries(object(object(web).Handlers))) {
			const proxy = object(handler).Proxy;
			if (typeof proxy === "string") entries.push({ where, path, target: proxy, funnel: funnel[where] === true });
		}
	for (const [port, handler] of Object.entries(object(config.TCP))) {
		const forward = object(handler).TCPForward;
		if (typeof forward === "string")
			entries.push({
				where: `:${port}`,
				path: null,
				target: forward,
				funnel: Object.entries(funnel).some(([where, on]) => on === true && where.endsWith(`:${port}`)),
			});
	}
	for (const nested of [...Object.values(object(config.Foreground)), ...Object.values(object(config.Services))])
		entries.push(...serveEntries(object(nested)));
	return entries;
}

const LOOPBACK_TARGETS = new Set(["127.0.0.1", "localhost", "[::1]", "::1", "0.0.0.0", "[::]"]);

function reachesPort(target: string, port: number): boolean {
	const raw = target.trim();
	if (/^\d+$/.test(raw)) return Number(raw) === port;
	const url = attempt(() => new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`));
	if (!url || !LOOPBACK_TARGETS.has(url.hostname.toLowerCase())) return false;
	const explicit = url.port || (url.protocol === "http:" ? "80" : url.protocol === "https:" ? "443" : "");
	return explicit === String(port);
}

interface ServeState {
	readonly proxy: string | null;
	readonly funnel: boolean;
	readonly own: readonly ServeEntry[];
	readonly exposures: readonly ServeEntry[];
}

function signetHandler(entry: ServeEntry, backend: string): boolean {
	return entry.path === "/" && entry.where.endsWith(":443") && entry.target === backend;
}

async function serveState(
	run: TailscaleRunner,
	host: string | null,
	port: number,
	signal: AbortSignal,
): Promise<ServeState> {
	const config = parse(await run(["serve", "status", "--json"], signal), "serve status");
	const backend = `http://127.0.0.1:${port}`;
	const entries = serveEntries(config);
	const own = entries.filter((entry) => signetHandler(entry, backend));
	const root = entries.find(
		(entry) => entry.path === "/" && (host ? entry.where === `${host}:443` : entry.where.endsWith(":443")),
	);
	return {
		proxy: root?.target ?? null,
		funnel: host !== null && object(config.AllowFunnel)[`${host}:443`] === true,
		own,
		exposures: entries.filter((entry) => !signetHandler(entry, backend) && reachesPort(entry.target, port)),
	};
}

function exposureView(entries: readonly ServeEntry[]) {
	return entries.map((entry) => ({ where: entry.where, path: entry.path, target: entry.target, funnel: entry.funnel }));
}

async function enableServe(run: TailscaleRunner, host: string, port: number, signal: AbortSignal) {
	const target = `http://127.0.0.1:${port}`;
	const state = await serveState(run, host, port, signal);
	const funneled = state.exposures.find((entry) => entry.funnel);
	if (state.funnel || funneled || state.own.some((entry) => entry.funnel))
		throw new RemoteAccessError(
			409,
			"tailscale_funnel_on",
			`Tailscale Funnel publishes ${funneled ? funneled.where : `${host}:443`} to the internet and it reaches this Signet. Signet does not run behind Funnel. Turn it off with \`tailscale funnel --https=${(funneled?.where ?? ":443").split(":").at(-1)} off\`.`,
		);
	const other = state.exposures[0];
	if (other)
		throw new RemoteAccessError(
			409,
			"tailscale_exposed_elsewhere",
			`tailscale serve already forwards ${other.where}${other.path ?? ""} to this Signet (${other.target}). Remove that entry first so Signet's only tailnet route is the one it manages.`,
		);
	if (state.proxy === target) return "unchanged" as const;
	if (state.proxy !== null)
		throw new RemoteAccessError(
			409,
			"tailscale_handler_taken",
			`tailscale serve already sends https://${host}/ to ${state.proxy}. Signet won't replace another app's handler. Remove it first, or use your own HTTPS proxy with a public URL.`,
		);
	await run(["serve", "--bg", "--https=443", target], signal);
	if ((await serveState(run, host, port, signal)).proxy !== target)
		throw new RemoteAccessError(503, "tailscale_serve_failed", "tailscale serve did not apply the Signet handler");
	return "configured" as const;
}

async function disableServe(run: TailscaleRunner, port: number, signal: AbortSignal) {
	const state = await serveState(run, null, port, signal);
	if (!state.own.length) return state.proxy === null ? ("absent" as const) : ("foreign" as const);
	await run(["serve", "--https=443", "off"], signal);
	if ((await serveState(run, null, port, signal)).own.length)
		throw new RemoteAccessError(503, "tailscale_serve_failed", "tailscale serve still has the Signet handler");
	return "removed" as const;
}

export function publicUrlOrigin(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new IdentityError(400, "invalid_public_url", "Public URL must be an absolute HTTPS origin");
	}
	if (url.protocol !== "https:")
		throw new IdentityError(400, "public_url_not_https", "Public URL must use HTTPS; terminate TLS in front of Signet");
	if (url.username || url.password || url.search || url.hash || url.pathname !== "/")
		throw new IdentityError(
			400,
			"invalid_public_url",
			"Public URL must be an origin without path, query, or credentials",
		);
	return url.origin;
}

const pending = new Map<string, { readonly origin: string; readonly expiresAt: number }>();
const digest = (nonce: string) => createHash("sha256").update(nonce).digest("base64url");

function startProbe(origin: string): string {
	const now = Date.now();
	for (const [key, entry] of pending) if (entry.expiresAt <= now) pending.delete(key);
	if (pending.size >= PENDING_LIMIT) throw new IdentityError(429, "busy", "Too many public URL checks in progress");
	const nonce = randomBytes(32).toString("base64url");
	pending.set(digest(nonce), { origin, expiresAt: now + NONCE_TTL_MS });
	return nonce;
}

export function acceptProbe(
	raw: unknown,
	arrival: (trustedProxies: readonly string[]) => { readonly origin: string; readonly secure: boolean },
) {
	const input = z
		.object({ nonce: z.string().min(16).max(256) })
		.strict()
		.parse(raw);
	const key = digest(input.nonce);
	const entry = pending.get(key);
	if (!entry || entry.expiresAt <= Date.now())
		throw new IdentityError(409, "invalid_nonce", "This check expired or was already used");
	const network = arrival(PROBE_TRUSTED_PROXIES);
	if (!network.secure)
		throw new IdentityError(400, "public_url_not_https", "The check must arrive over HTTPS through the public URL");
	if (network.origin !== entry.origin)
		throw new IdentityError(409, "public_url_mismatch", `The check arrived through ${network.origin}`);
	pending.delete(key);
	return { verified: true };
}

async function verifyPublicUrl(origin: string, signal: AbortSignal): Promise<void> {
	let last = "no response";
	for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt++) {
		signal.throwIfAborted();
		const nonce = startProbe(origin);
		try {
			const response = await fetch(`${origin}/api/org/remote/probe`, {
				method: "POST",
				headers: { "content-type": "application/json", accept: "application/json" },
				body: JSON.stringify({ nonce }),
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
			});
			if (response.ok) return;
			last = `HTTP ${response.status} ${(await response.text()).slice(0, 200)}`;
		} catch (error) {
			pending.delete(digest(nonce));
			last = error instanceof Error ? error.message : String(error);
		}
		await new Promise((resolve) => setTimeout(resolve, PROBE_INTERVAL_MS));
	}
	throw new RemoteAccessError(
		503,
		"public_url_unverified",
		`${origin} did not reach this Signet over HTTPS (${last}). Check that the proxy forwards to this machine's Signet and sets X-Forwarded-Proto and X-Forwarded-Host.`,
	);
}

let busy: AbortController | null = null;

async function exclusive<T>(deadlineMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
	if (busy) throw new IdentityError(409, "remote_access_busy", "Another remote access change is still running");
	const controller = new AbortController();
	busy = controller;
	const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(deadlineMs)]);
	try {
		return await work(signal);
	} finally {
		busy = null;
	}
}

export function cancelRemoteAccess(): void {
	busy?.abort(new Error("Signet is shutting down"));
}

export function requireOrganizationMode(mode: string): void {
	if (mode !== "team")
		throw new IdentityError(
			409,
			"local_mode",
			"This Signet is still a personal workspace, so other devices have nothing to sign in to. Convert it first with signet org convert or from Settings › Organization.",
		);
}

export interface RemoteAccessContext {
	readonly workspace: string;
	readonly port: number;
	readonly run?: TailscaleRunner;
}

export async function remoteAccessStatus(context: RemoteAccessContext) {
	const run = context.run ?? tailscaleCommand;
	const backend = `http://127.0.0.1:${context.port}`;
	const org = await readOrganization();
	const signal = AbortSignal.timeout(COMMAND_TIMEOUT_MS * 2);
	let tailscale: Record<string, unknown>;
	try {
		const host = await tailnetHost(run, signal);
		const state = await serveState(run, host, context.port, signal);
		tailscale = {
			available: true,
			host,
			funnel: state.funnel,
			handler: state.proxy === null ? "absent" : state.proxy === backend ? "signet" : "foreign",
			proxy: state.proxy,
			exposures: exposureView(state.exposures),
		};
	} catch (error) {
		tailscale = {
			available: false,
			reason: error instanceof IdentityError ? error.reason : "tailscale_unavailable",
			error: error instanceof Error ? error.message : String(error),
		};
	}
	return { enabled: org.public_url !== null, publicUrl: org.public_url, backend, tailscale };
}

function sameProxies(value: unknown): boolean {
	return (
		Array.isArray(value) &&
		value.length === TRUSTED_LOOPBACK_PROXIES.length &&
		TRUSTED_LOOPBACK_PROXIES.every((address, index) => value[index] === address)
	);
}

export async function enableRemoteAccess(p: Principal, context: RemoteAccessContext, raw: unknown) {
	const input = z
		.object({ publicUrl: z.string().min(1).max(2048).optional() })
		.strict()
		.parse(raw ?? {});
	const run = context.run ?? tailscaleCommand;
	return exclusive(120_000, async (signal) => {
		const previousUrl = (await readOrganization()).public_url;
		let serve: "configured" | "unchanged" | "not-used" = "not-used";
		let proxies: { readonly changed: boolean; readonly previous: unknown } | null = null;
		let urlChanged = false;
		try {
			let origin: string;
			if (input.publicUrl) origin = publicUrlOrigin(input.publicUrl);
			else {
				const host = await tailnetHost(run, signal);
				serve = await enableServe(run, host, context.port, signal);
				origin = `https://${host}`;
			}
			await verifyPublicUrl(origin, signal);
			if (!p.osIdentity) await authorizeOperator(p);
			proxies = await updateAuthSetting(context.workspace, "trustedProxies", [...TRUSTED_LOOPBACK_PROXIES]);
			await reloadAuthority();
			urlChanged = origin !== previousUrl;
			await setOrganizationPublicUrl(p, origin);
			return {
				enabled: true,
				publicUrl: origin,
				exposure: input.publicUrl ? ("public-url" as const) : ("tailscale-serve" as const),
				serve,
				trustedProxies: [...TRUSTED_LOOPBACK_PROXIES],
				joinCommand: `signet setup --join ${origin}`,
			};
		} catch (error) {
			const undo: Array<() => Promise<unknown>> = [];
			if (urlChanged) undo.push(() => setOrganizationPublicUrl(p, previousUrl));
			if (proxies?.changed)
				undo.push(async () => {
					await updateAuthSetting(context.workspace, "trustedProxies", proxies?.previous);
					await reloadAuthority();
				});
			if (serve === "configured")
				undo.push(() => disableServe(run, context.port, AbortSignal.timeout(COMMAND_TIMEOUT_MS * 3)));
			let incomplete = false;
			for (const step of undo) {
				try {
					await step();
				} catch (undoError) {
					incomplete = true;
					logger.error(
						"auth",
						"Could not undo a remote access change",
						undoError instanceof Error ? undoError : new Error(String(undoError)),
					);
				}
			}
			if (incomplete)
				throw new RemoteAccessError(
					503,
					"remote_enable_rollback_failed",
					`Remote access was not enabled (${error instanceof Error ? error.message : String(error)}), and Signet could not undo every change it made. Run signet remote disable, then check signet remote status.`,
				);
			throw error;
		}
	});
}

export interface RemoteTeardown {
	readonly serve: "removed" | "absent" | "foreign" | "unavailable" | "skipped";
	readonly publicUrl: "cleared" | "unchanged";
	readonly trustedProxies: "cleared" | "unchanged";
}

function tailscaleOrigin(origin: string | null): boolean {
	return origin !== null && /\.ts\.net$/i.test(attempt(() => new URL(origin).hostname) ?? "");
}

async function removeServe(
	run: TailscaleRunner,
	port: number,
	signal: AbortSignal,
	required: boolean,
): Promise<RemoteTeardown["serve"]> {
	try {
		return await disableServe(run, port, signal);
	} catch (error) {
		if (!required || (error instanceof TailscaleCommandError && error.missing)) return "unavailable";
		throw new RemoteAccessError(
			503,
			"remote_teardown_failed",
			`Signet could not remove its tailscale serve handler (${error instanceof Error ? error.message : String(error)}). Nothing was changed. Make sure Tailscale is running, then try again or run \`tailscale serve --https=443 off\`.`,
		);
	}
}

export async function teardownRemoteExposure(
	p: Principal | null,
	context: RemoteAccessContext,
	options: { readonly consultTailscale: "always" | "when-enabled"; readonly trustedProxies: "all" | "signet" },
): Promise<RemoteTeardown> {
	const run = context.run ?? tailscaleCommand;
	return exclusive(60_000, async (signal) => {
		const org = await readOrganization();
		const tailnet = tailscaleOrigin(org.public_url);
		const serve =
			options.consultTailscale === "always" || tailnet
				? await removeServe(run, context.port, signal, tailnet)
				: ("skipped" as const);
		if (org.public_url !== null) await setOrganizationPublicUrl(p, null);
		const proxies = await readAuthSetting(context.workspace, "trustedProxies");
		const clear = proxies !== undefined && (options.trustedProxies === "all" || sameProxies(proxies));
		if (clear) await updateAuthSetting(context.workspace, "trustedProxies", undefined);
		return {
			serve,
			publicUrl: org.public_url === null ? "unchanged" : "cleared",
			trustedProxies: clear ? "cleared" : "unchanged",
		};
	});
}

export async function disableRemoteAccess(p: Principal, context: RemoteAccessContext, mode: string) {
	const result = await teardownRemoteExposure(p, context, {
		consultTailscale: "always",
		trustedProxies: mode === "team" ? "signet" : "all",
	});
	if (result.trustedProxies === "cleared") await reloadAuthority();
	return { enabled: false, serve: result.serve, publicUrl: null };
}
