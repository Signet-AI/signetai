import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
	IdentityError,
	auditStatement,
	organizationWrite,
	readOrganization,
	statement,
} from "./auth/organization-store";
import type { Principal } from "./auth/principal";
import { authorizeOperator, writeOperatorSettings } from "./operator-settings";

const COMMAND_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_ATTEMPTS = 10;
const PROBE_INTERVAL_MS = 500;
const NONCE_TTL_MS = 60_000;
const PENDING_LIMIT = 32;
export const TRUSTED_LOOPBACK_PROXIES = ["127.0.0.1", "::1"] as const;

export type TailscaleRunner = (args: readonly string[], signal: AbortSignal) => Promise<string>;

export class RemoteAccessError extends IdentityError {}

export const tailscaleCommand: TailscaleRunner = (args, signal) =>
	new Promise((resolve, reject) => {
		execFile(
			"tailscale",
			[...args],
			{ timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, signal, windowsHide: true },
			(error, stdout, stderr) => {
				if (error) {
					reject(
						new Error(
							`tailscale ${args.join(" ")} failed: ${String(stderr || error.message)
								.trim()
								.slice(0, 500)}`,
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

interface ServeState {
	readonly proxy: string | null;
	readonly funnel: boolean;
}

async function serveState(run: TailscaleRunner, host: string, signal: AbortSignal): Promise<ServeState> {
	const status = parse(await run(["serve", "status", "--json"], signal), "serve status");
	const key = `${host}:443`;
	const handler = object(object(object(object(status.Web)[key]).Handlers)["/"]).Proxy;
	return { proxy: typeof handler === "string" ? handler : null, funnel: object(status.AllowFunnel)[key] === true };
}

async function enableServe(run: TailscaleRunner, host: string, target: string, signal: AbortSignal) {
	const state = await serveState(run, host, signal);
	if (state.funnel)
		throw new RemoteAccessError(
			409,
			"tailscale_funnel_on",
			`Tailscale Funnel is on for ${host}, which publishes this machine to the internet. Signet does not run behind Funnel. Turn it off with \`tailscale funnel --https=443 off\`.`,
		);
	if (state.proxy === target) return "unchanged" as const;
	if (state.proxy !== null)
		throw new RemoteAccessError(
			409,
			"tailscale_handler_taken",
			`tailscale serve already sends https://${host}/ to ${state.proxy}. Signet won't replace another app's handler. Remove it first, or use your own HTTPS proxy with a public URL.`,
		);
	await run(["serve", "--bg", "--https=443", target], signal);
	if ((await serveState(run, host, signal)).proxy !== target)
		throw new RemoteAccessError(503, "tailscale_serve_failed", "tailscale serve did not apply the Signet handler");
	return "configured" as const;
}

async function disableServe(run: TailscaleRunner, host: string, target: string, signal: AbortSignal) {
	const state = await serveState(run, host, signal);
	if (state.proxy === null) return "absent" as const;
	if (state.proxy !== target) return "foreign" as const;
	await run(["serve", "--https=443", "off"], signal);
	if ((await serveState(run, host, signal)).proxy !== null)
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

export function acceptProbe(raw: unknown, arrival: { readonly origin: string; readonly secure: boolean }) {
	const input = z
		.object({ nonce: z.string().min(16).max(256) })
		.strict()
		.parse(raw);
	const key = digest(input.nonce);
	const entry = pending.get(key);
	if (!entry || entry.expiresAt <= Date.now())
		throw new IdentityError(409, "invalid_nonce", "This check expired or was already used");
	if (!arrival.secure)
		throw new IdentityError(400, "public_url_not_https", "The check must arrive over HTTPS through the public URL");
	if (arrival.origin !== entry.origin)
		throw new IdentityError(409, "public_url_mismatch", `The check arrived through ${arrival.origin}`);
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

async function setPublicUrl(p: Principal, origin: string | null): Promise<void> {
	await organizationWrite([
		statement("UPDATE organization SET public_url=?,updated_at=? WHERE id=1", [origin, new Date().toISOString()]),
		auditStatement(p, origin ? "organization.public_url_set" : "organization.public_url_cleared", "organization", "1", {
			publicUrl: origin,
		}),
	]);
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
		const state = await serveState(run, host, signal);
		tailscale = {
			available: true,
			host,
			funnel: state.funnel,
			handler: state.proxy === null ? "absent" : state.proxy === backend ? "signet" : "foreign",
			proxy: state.proxy,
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

export async function enableRemoteAccess(p: Principal, context: RemoteAccessContext, raw: unknown) {
	const input = z
		.object({ publicUrl: z.string().min(1).max(2048).optional() })
		.strict()
		.parse(raw ?? {});
	const run = context.run ?? tailscaleCommand;
	const backend = `http://127.0.0.1:${context.port}`;
	return exclusive(120_000, async (signal) => {
		let serve: "configured" | "unchanged" | "not-used" = "not-used";
		let origin: string;
		if (input.publicUrl) origin = publicUrlOrigin(input.publicUrl);
		else {
			const host = await tailnetHost(run, signal);
			serve = await enableServe(run, host, backend, signal);
			origin = `https://${host}`;
		}
		await writeOperatorSettings(
			p,
			context.workspace,
			{ section: "trustedProxies", value: [...TRUSTED_LOOPBACK_PROXIES] },
			async (principal) => {
				if (!principal.osIdentity) await authorizeOperator(principal);
			},
		);
		await verifyPublicUrl(origin, signal);
		await setPublicUrl(p, origin);
		return {
			enabled: true,
			publicUrl: origin,
			exposure: input.publicUrl ? ("public-url" as const) : ("tailscale-serve" as const),
			serve,
			trustedProxies: [...TRUSTED_LOOPBACK_PROXIES],
			joinCommand: `signet setup --join ${origin}`,
		};
	});
}

export async function disableRemoteAccess(p: Principal, context: RemoteAccessContext) {
	const run = context.run ?? tailscaleCommand;
	const backend = `http://127.0.0.1:${context.port}`;
	return exclusive(60_000, async (signal) => {
		let host: string | null = null;
		try {
			host = await tailnetHost(run, signal);
		} catch (error) {
			if (!(error instanceof RemoteAccessError)) throw error;
		}
		const serve = host === null ? ("unavailable" as const) : await disableServe(run, host, backend, signal);
		await setPublicUrl(p, null);
		return { enabled: false, serve, publicUrl: null };
	});
}
