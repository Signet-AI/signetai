import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ConnectorRegistry, type ConnectorEntry } from "@signet/sdk/node";
import { resolveSignetDaemonUrl } from "@signet/core";
import type { BaseConnector, InstallResult, UninstallResult } from "./index";

type Env = Readonly<Record<string, string | undefined>>;

export class HarnessConnectError extends Error {
	readonly result: InstallResult;
	constructor(message: string, result: InstallResult) {
		super(message);
		this.name = "HarnessConnectError";
		this.result = result;
	}
}

export function connectorRegistryKey(harness: string, profileHome?: string, env: Env = process.env): string {
	if (harness !== "hermes-agent") return harness;
	const defaultHome = resolve(join(env.HOME ?? homedir(), ".hermes"));
	const home = resolve(profileHome ?? env.HERMES_HOME ?? defaultHome);
	if (home === defaultHome) return harness;
	return `${harness}.${createHash("sha256").update(home).digest("hex").slice(0, 16)}`;
}

function failure(result: InstallResult): string | null {
	const required = (result.skipped ?? []).filter((step) => step.required);
	if (required.length > 0) return required.map((step) => `${step.step}: ${step.reason}`).join("; ");
	return result.success ? null : result.message;
}

export async function connectHarness(
	connector: BaseConnector,
	workspace: string,
	install: () => Promise<InstallResult> = () => connector.install(workspace),
): Promise<InstallResult> {
	const installed = connector.isInstalled();
	try {
		return await connector.transact(workspace, async (notes) => {
			const result = await install();
			const reason = failure(result) ?? (connector.isInstalled() ? null : "verification failed after install");
			if (reason !== null) throw new HarnessConnectError(`${connector.name} connect failed: ${reason}`, result);
			return notes.length > 0 ? { ...result, warnings: [...(result.warnings ?? []), ...notes] } : result;
		});
	} catch (error) {
		if (!installed) await connector.uninstall(workspace);
		throw error;
	}
}

export async function disconnectHarness(connector: BaseConnector, workspace: string): Promise<UninstallResult> {
	const result = await connector.uninstall(workspace);
	if (connector.isInstalled())
		throw new Error(`${connector.name} is still installed; Signet could not verify the disconnect`);
	return result;
}

export async function recordConnection(
	key: string,
	options: { readonly env?: Env } = {},
	entry: ConnectorEntry = { url: resolveSignetDaemonUrl() },
): Promise<void> {
	const registry = new ConnectorRegistry(options);
	if ((await registry.read())[key]) return;
	await registry.set(key, entry);
}

export async function forgetConnection(key: string, options: { readonly env?: Env } = {}): Promise<void> {
	await new ConnectorRegistry(options).remove(key);
}

export async function readConnectedHarnesses(options: { readonly env?: Env } = {}): Promise<readonly string[]> {
	return Object.keys(await new ConnectorRegistry(options).read()).filter((key) => !key.includes("."));
}

export async function connectedHarnesses(
	listed: readonly string[],
	create: (harness: string) => Promise<BaseConnector | null>,
	options: { readonly env?: Env } = {},
): Promise<readonly string[]> {
	const connected = new Set(await readConnectedHarnesses(options));
	for (const harness of listed) {
		if (connected.has(harness)) continue;
		const connector = await create(harness);
		if (!connector?.isInstalled()) continue;
		await recordConnection(connectorRegistryKey(harness, undefined, options.env), options);
		connected.add(harness);
	}
	return [...connected];
}
