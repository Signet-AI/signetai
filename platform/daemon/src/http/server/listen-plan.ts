import { networkInterfaces } from "node:os";
import { type ListenPlan, type NetworkMode, isLoopbackBind, planListenAddresses } from "@signet/core";

let current: ListenPlan | null = null;
let bound: readonly string[] = [];

export function planDaemonListen(mode: NetworkMode, bind: string | null, authMode: string): ListenPlan {
	return planListenAddresses({ mode, bind, authMode, interfaces: networkInterfaces() });
}

export function recordDaemonListen(plan: ListenPlan, listening: readonly string[]): void {
	current = plan;
	bound = [...listening];
}

export function listenPlan(): (ListenPlan & { readonly unbound?: readonly string[] }) | null {
	if (!current) return null;
	const unbound = current.addresses.filter((address) => !bound.includes(address));
	return unbound.length ? { ...current, addresses: [...bound], unbound } : { ...current, addresses: [...bound] };
}

export function listenNetworkMode(): NetworkMode {
	return bound.some((address) => !isLoopbackBind(address)) ? "tailscale" : "localhost";
}

export function internalSelfHost(): string {
	const address = bound[0] ?? current?.addresses[0] ?? "127.0.0.1";
	if (address === "0.0.0.0" || address === "::") return "127.0.0.1";
	return address.includes(":") ? `[${address}]` : address;
}
