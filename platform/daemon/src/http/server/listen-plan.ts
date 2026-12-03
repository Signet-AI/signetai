import { networkInterfaces } from "node:os";
import { type ListenPlan, type NetworkMode, isLoopbackBind, planListenAddresses } from "@signet/core";

let current: ListenPlan | null = null;

export function planDaemonListen(mode: NetworkMode, bind: string | null, authMode: string): ListenPlan {
	current = planListenAddresses({ mode, bind, authMode, interfaces: networkInterfaces() });
	return current;
}

export function listenPlan(): ListenPlan | null {
	return current;
}

export function listenNetworkMode(): NetworkMode {
	return current?.addresses.some((address) => !isLoopbackBind(address)) ? "tailscale" : "localhost";
}

export function internalSelfHost(): string {
	const address = current?.addresses[0] ?? "127.0.0.1";
	if (address === "0.0.0.0" || address === "::") return "127.0.0.1";
	return address.includes(":") ? `[${address}]` : address;
}
