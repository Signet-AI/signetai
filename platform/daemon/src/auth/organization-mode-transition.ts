import { AsyncResource } from "node:async_hooks";
import { IdentityError } from "./organization-store";

export type OrganizationMode = "local" | "team";

export interface ModeTransitionResult {
	readonly mode: string;
	readonly listeners: { readonly bound: readonly string[]; readonly failed: readonly string[] };
}

type ModeApplier = () => Promise<ModeTransitionResult>;

let applier: ModeApplier | null = null;
let running: Promise<ModeTransitionResult> = Promise.resolve({ mode: "local", listeners: { bound: [], failed: [] } });
let deferred = false;

const daemonScope = new AsyncResource("signet.organization-mode");

function enqueue(apply: ModeApplier): Promise<ModeTransitionResult> {
	const detached = () => daemonScope.runInAsyncScope(apply);
	const next = running.then(detached, detached);
	running = next;
	return next;
}

const registered = Promise.withResolvers<void>();

export function modeApplierRegistered(): Promise<void> {
	return registered.promise;
}

export function registerOrganizationModeApplier(next: ModeApplier | null): boolean {
	applier = next;
	if (next) registered.resolve();
	const pending = next !== null && deferred;
	deferred = false;
	return pending;
}

export function reloadAuthority(): Promise<ModeTransitionResult | null> {
	const apply = applier;
	if (!apply) {
		deferred = true;
		return Promise.resolve(null);
	}
	return enqueue(apply);
}

let switching: Promise<void> | null = null;
let admittedTurns = 0;
const drainWaiters = new Set<() => void>();

function turnRequest(request: Request): boolean {
	return request.method === "POST" && new URL(request.url).pathname.startsWith("/api/hooks/");
}

function healthRequest(request: Request): boolean {
	return request.method === "GET" && new URL(request.url).pathname.startsWith("/health");
}

async function admitTurn(run: () => Response | Promise<Response>): Promise<Response> {
	while (switching) await switching;
	admittedTurns++;
	try {
		return await run();
	} finally {
		admittedTurns--;
		if (admittedTurns === 0) for (const drained of [...drainWaiters]) drained();
	}
}

async function admitAfterSwitch(run: () => Response | Promise<Response>): Promise<Response> {
	while (switching) await switching;
	return run();
}

export function admitUnderAuthority(
	request: Request,
	run: () => Response | Promise<Response>,
): Response | Promise<Response> {
	if (turnRequest(request)) return admitTurn(run);
	if (switching && !healthRequest(request)) return admitAfterSwitch(run);
	return run();
}

function drainTurns(deadlineMs: number): Promise<boolean> {
	if (admittedTurns === 0) return Promise.resolve(true);
	return new Promise((resolve) => {
		const drained = () => {
			clearTimeout(timer);
			drainWaiters.delete(drained);
			resolve(true);
		};
		const timer = setTimeout(() => {
			drainWaiters.delete(drained);
			resolve(false);
		}, deadlineMs);
		drainWaiters.add(drained);
	});
}

export async function switchAuthority<T>(drainDeadlineMs: number, change: () => Promise<T>): Promise<T> {
	while (switching) await switching;
	let release = () => {};
	switching = new Promise<void>((resolve) => {
		release = resolve;
	});
	try {
		if (!(await drainTurns(drainDeadlineMs)))
			throw new IdentityError(
				503,
				"authority_busy",
				"Harness turns admitted under the current authority did not finish; nothing changed, try again",
			);
		return await change();
	} finally {
		switching = null;
		release();
	}
}

export function applyOrganizationMode(mode: OrganizationMode): Promise<ModeTransitionResult> {
	const apply = applier;
	if (!apply)
		return Promise.reject(
			new IdentityError(503, "mode_transition_unavailable", "This daemon cannot change its mode while it is starting"),
		);
	return enqueue(apply).then((result) => {
		if (result.mode !== mode)
			throw new IdentityError(503, "mode_transition_incomplete", `The daemon is still running in ${result.mode} mode`);
		return result;
	});
}
