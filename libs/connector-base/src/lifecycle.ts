import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ConnectorRegistry, type ConnectorEntry } from "@signet/sdk/node";
import { resolveSignetDaemonUrl } from "@signet/core";
import { type IdentityProjection, type IdentitySources, removeGeneratedIdentity, writeIdentity } from "./identity";
import type { BaseConnector, InstallResult, UninstallResult } from "./index";
import { InstallLedger } from "./ledger";
import { type PendingRevoke, PendingRevokes } from "./revocations";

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

export function connectHarness(
	connector: BaseConnector,
	workspace: string,
	install: () => Promise<InstallResult> = () => connector.install(workspace),
	commit?: () => Promise<unknown>,
): Promise<InstallResult> {
	return connector.transact(workspace, async () => {
		const result = await install();
		const reason = failure(result) ?? (connector.isInstalled() ? null : "verification failed after install");
		if (reason !== null) throw new HarnessConnectError(`${connector.name} connect failed: ${reason}`, result);
		await commit?.();
		return result;
	});
}

export function disconnectHarness(
	connector: BaseConnector,
	workspace: string,
	commit?: () => Promise<unknown>,
): Promise<UninstallResult> {
	return connector.exclusive(async () => {
		const result = await connector.uninstall(workspace);
		if (connector.isInstalled())
			throw new Error(
				`${connector.name} is still installed; Signet could not verify the disconnect${
					result.kept?.length ? `. Changed since Signet wrote them, so left in place: ${result.kept.join(", ")}` : ""
				}`,
			);
		await commit?.();
		return result;
	});
}

export async function refreshIdentity(
	connector: BaseConnector,
	workspace: string,
	sources: IdentitySources | null,
): Promise<IdentityProjection | "removed" | "not-installed"> {
	const target = connector.identityTarget();
	if (target === null) return "not-installed";
	return connector.exclusive(async () => {
		if (!connector.isInstalled()) return "not-installed";
		const ledger = new InstallLedger(connector.installId());
		if (ledger.workspace !== null && ledger.workspace !== workspace) return "not-installed";
		ledger.enter(workspace);
		if (sources === null) return removeGeneratedIdentity(ledger, target) ? "removed" : "unchanged";
		return writeIdentity(ledger, workspace, target, sources, connector.identityFooter());
	});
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

export async function forgetConnection(
	key: string,
	options: { readonly env?: Env } = {},
): Promise<PendingRevoke | undefined> {
	const registry = new ConnectorRegistry(options);
	const entry = (await registry.read())[key];
	if (!entry) return undefined;
	const pending = entry.keyId ? { harness: key, url: entry.url, keyId: entry.keyId } : undefined;
	if (pending) await new PendingRevokes(options).add(pending);
	if (entry.keyFile) await rm(entry.keyFile, { force: true });
	await registry.remove(key);
	return pending;
}

export async function readConnectedHarnesses(options: { readonly env?: Env } = {}): Promise<readonly string[]> {
	return Object.keys(await new ConnectorRegistry(options).read()).filter((key) => !key.includes("."));
}

export async function connectedHarnesses(
	listed: readonly string[],
	create: (harness: string) => Promise<BaseConnector | null>,
	options: { readonly env?: Env } = {},
): Promise<readonly string[]> {
	const recorded = await readConnectedHarnesses(options);
	const connected: string[] = [];
	for (const harness of new Set([...recorded, ...listed])) {
		if (!(await create(harness))?.isInstalled()) continue;
		await recordConnection(connectorRegistryKey(harness, undefined, options.env), options);
		connected.push(harness);
	}
	return connected;
}
