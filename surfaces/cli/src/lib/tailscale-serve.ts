import { execFileHidden as execFile } from "@signet/core";

export type TailscaleRunner = (args: readonly string[]) => Promise<string>;

export function tailscaleRunner(binary = "tailscale", env: NodeJS.ProcessEnv = process.env): TailscaleRunner {
	return (args) =>
		new Promise((resolve, reject) => {
			execFile(binary, [...args], { env, timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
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
			});
		});
}

function object(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? Object.fromEntries(Object.entries(value))
		: {};
}

function parse(text: string, what: string): Record<string, unknown> {
	try {
		return object(JSON.parse(text || "{}"));
	} catch {
		throw new Error(`Unexpected ${what} output from tailscale`);
	}
}

export async function tailnetHost(run: TailscaleRunner): Promise<string> {
	let output: string;
	try {
		output = await run(["status", "--json"]);
	} catch (error) {
		throw new Error(
			`Tailscale is not available (${error instanceof Error ? error.message : String(error)}). Install and sign in to Tailscale, or pass --public-url for your own HTTPS proxy.`,
		);
	}
	const status = parse(output, "status");
	if (status.BackendState !== "Running") throw new Error("Tailscale is not connected. Run `tailscale up` first.");
	const name = object(status.Self).DNSName;
	if (typeof name !== "string" || !/^[a-z0-9.-]+\.ts\.net\.?$/i.test(name))
		throw new Error(
			"Tailscale did not report a MagicDNS name. Enable MagicDNS and HTTPS certificates for your tailnet.",
		);
	return name.replace(/\.$/, "").toLowerCase();
}

export interface ServeState {
	readonly proxy: string | null;
	readonly funnel: boolean;
}

export async function serveState(run: TailscaleRunner, host: string): Promise<ServeState> {
	const status = parse(await run(["serve", "status", "--json"]), "serve status");
	const key = `${host}:443`;
	const handler = object(object(object(object(status.Web)[key]).Handlers)["/"]).Proxy;
	return {
		proxy: typeof handler === "string" ? handler : null,
		funnel: object(status.AllowFunnel)[key] === true,
	};
}

export async function enableServe(
	run: TailscaleRunner,
	host: string,
	target: string,
): Promise<"configured" | "unchanged"> {
	const state = await serveState(run, host);
	if (state.funnel)
		throw new Error(
			`Tailscale Funnel is on for ${host}, which publishes this machine to the internet. Signet does not run behind Funnel. Turn it off with \`tailscale funnel --https=443 off\`.`,
		);
	if (state.proxy === target) return "unchanged";
	if (state.proxy !== null)
		throw new Error(
			`tailscale serve already sends https://${host}/ to ${state.proxy}. Remove that handler first or pass --public-url.`,
		);
	await run(["serve", "--bg", "--https=443", target]);
	const applied = await serveState(run, host);
	if (applied.proxy !== target) throw new Error("tailscale serve did not apply the Signet handler");
	return "configured";
}

export async function disableServe(
	run: TailscaleRunner,
	host: string,
	target: string,
): Promise<"removed" | "absent" | "foreign"> {
	const state = await serveState(run, host);
	if (state.proxy === null) return "absent";
	if (state.proxy !== target) return "foreign";
	await run(["serve", "--https=443", "off"]);
	if ((await serveState(run, host)).proxy !== null) throw new Error("tailscale serve still has the Signet handler");
	return "removed";
}
