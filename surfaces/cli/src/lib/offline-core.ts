import { randomUUID } from "node:crypto";
import {
	acquireSingleInstanceLock,
	releaseSingleInstanceLock,
} from "../../../../platform/daemon/src/runtime/service/single-instance-lock";
import { attemptAsync, resolveSqliteJournalConfig, resolveWorkspaceLayout } from "@signet/core";
import {
	LATEST_SCHEMA_VERSION,
	MAINTENANCE_CAPS,
	coreOperationMutates,
	maintenanceCall,
	open,
	type MaintenanceOperation,
	type MaintenanceRequests,
	type MaintenanceResponses,
	type OfflineCoreHost,
	type OfflineCoreHostOptions,
} from "@signet/core-binding";
import { basename, dirname, join, resolve } from "node:path";
import { existsSync, realpathSync, statfsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { createDaemonClient } from "./daemon.js";
import type { TargetCredential } from "../../../../libs/sdk/src/node.js";
import { cliLocalCredential, cliTarget } from "./organization-target.js";

export function offlineCoreOptions(
	workspace: string,
	access: OfflineCoreHostOptions["access"],
	online: OfflineCoreHostOptions["online"] = "prefer",
): OfflineCoreHostOptions {
	const path = resolve(workspace);
	return {
		workspace: path,
		principal: { kind: "workspaceMaintenance", operatorId: "signet-cli", local: true },
		access,
		online,
		now: new Date().toISOString(),
		networkFilesystem: resolveSqliteJournalConfig({ directory: dirname(resolveWorkspaceLayout(path).database) })
			.networkFilesystem,
	};
}

export function isWorkspaceInUse(workspace: string): boolean {
	const path = join(resolveWorkspaceLayout(workspace).runtime, "daemon.lock");
	if (!existsSync(path)) return false;
	const lock = acquireSingleInstanceLock(path, { writeMetadata: false, create: false });
	if (lock) releaseSingleInstanceLock(lock);
	return lock === null;
}

function checkPrincipal<K extends MaintenanceOperation>(
	options: OfflineCoreHostOptions,
	payload: MaintenanceRequests[K],
): void {
	const principal =
		"principal" in payload ? payload.principal : "scope" in payload ? payload.scope.principal : undefined;
	if (!isDeepStrictEqual(principal, options.principal))
		throw new Error("Core operation principal differs from admitted host");
}

function maintenanceError(body: unknown, fallback: Error): Error {
	const detail: unknown = typeof body === "object" && body !== null ? Reflect.get(body, "error") : undefined;
	if (typeof detail !== "object" || detail === null) return fallback;
	const code: unknown = Reflect.get(detail, "code");
	const message: unknown = Reflect.get(detail, "message");
	return typeof code === "string" && typeof message === "string"
		? Object.assign(new Error(message), { code })
		: fallback;
}

const admissions = new Map<string, { tail: Promise<void>; pending: number }>();
async function acquireHost(workspace: string): Promise<() => void> {
	const entry = admissions.get(workspace) ?? { tail: Promise.resolve(), pending: 0 };
	if (entry.pending >= 64) throw new Error("Local core host admission limit exceeded");
	admissions.set(workspace, entry);
	const previous = entry.tail;
	let unlock = () => {};
	const held = new Promise<void>((resolve) => {
		unlock = resolve;
	});
	entry.tail = previous.then(() => held);
	entry.pending++;
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		unlock();
		entry.pending--;
		if (entry.pending === 0) admissions.delete(workspace);
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			previous,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("Local core host admission deadline exceeded")), 30000);
			}),
		]);
		return release;
	} catch (error) {
		release();
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

export const openOfflineCoreHost = async (
	options: OfflineCoreHostOptions,
	snapshotRenewalIntervalMs = 60000,
): Promise<OfflineCoreHost> => {
	if (
		options.principal.kind !== "workspaceMaintenance" ||
		options.principal.local !== true ||
		!options.principal.operatorId.trim()
	)
		throw new Error("Offline hosts require an explicit local workspace-maintenance principal");
	const workspace = realpathSync(resolve(options.workspace));
	const clientNonce = randomUUID();
	const resourceIdleMs = options.resourceIdleMs ?? MAINTENANCE_CAPS.exportSnapshotTtlMs;
	const readonly = options.access === "read" || options.access === "repairRead";
	const layout = resolveWorkspaceLayout(workspace);
	const database = layout.database;
	const releaseHost = await acquireHost(workspace);
	let startupLock: ReturnType<typeof acquireSingleInstanceLock> = null;
	let handle: ReturnType<typeof open>;
	try {
		const startupPath = join(layout.runtime, "daemon.lock");
		if (!readonly || existsSync(startupPath)) {
			startupLock = acquireSingleInstanceLock(startupPath, { writeMetadata: false, create: !readonly });
			if (!startupLock)
				throw Object.assign(new Error("Workspace startup lock is owned or unavailable"), { code: "WORKSPACE_LOCK" });
		}
		handle = open(database, {
			now: options.now,
			networkFilesystem: options.networkFilesystem,
			readonly,
			requireWorkspaceLock: true,
			deferMigrations: options.access === "write",
			repair: options.access === "repairRead" || options.access === "repairWrite" || options.access === "currentWrite",
			repairWrite: options.access === "repairWrite" || options.access === "currentWrite",
			create: options.access === "write",
			resourceIdleMs: options.resourceIdleMs,
		});
	} catch (error) {
		if (startupLock) releaseSingleInstanceLock(startupLock);
		releaseHost();
		if (
			options.online === "refuse" ||
			!existsSync(database) ||
			!(error instanceof Error) ||
			!("code" in error) ||
			error.code !== "WORKSPACE_LOCK" ||
			error.message.includes("workspace is read-only: cannot take the workspace lock")
		)
			throw error;
		const client = createDaemonClient(3850, workspace);
		if (cliTarget()?.remote === true || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(client.url).hostname))
			throw new Error("A local workspace requires a local owner transport");
		const health = await client.fetchDaemonResult<{
			readonly agentsDir?: string;
			readonly epoch?: number;
			readonly port?: number;
			readonly organizationMode?: { readonly requiresTeam?: boolean };
		}>("/health", {
			timeout: 2000,
		});
		if (
			!health.ok ||
			typeof health.data.agentsDir !== "string" ||
			!existsSync(health.data.agentsDir) ||
			realpathSync(resolve(health.data.agentsDir)) !== workspace
		)
			throw new Error("Workspace owner unavailable or belongs to another workspace");
		const daemonPort = health.data.port;
		const claimedOrigin =
			client.transport === "socket" &&
			health.data.organizationMode?.requiresTeam === true &&
			typeof daemonPort === "number" &&
			Number.isInteger(daemonPort) &&
			daemonPort > 0 &&
			daemonPort < 65536
				? `http://127.0.0.1:${daemonPort}`
				: undefined;
		let exportCredential: Promise<{ readonly source: TargetCredential; token: string } | null> | undefined;
		const resolveExportCredential = async (origin: string) => {
			const source = await cliLocalCredential(origin);
			const token = await source?.get();
			return source && token ? { source, token } : null;
		};
		let closed = false;
		const snapshots = new Set<string>();
		let snapshotTimer: ReturnType<typeof setInterval> | undefined;
		let renewal: Promise<void> | undefined;
		const renewalWarnings = new Set<string>();
		const renewSnapshots = async () => {
			for (const id of snapshots) {
				const renewed = await attemptAsync(async () => {
					const result = await client.fetchDaemonResult(`/api/maintenance/core/snapshots/${encodeURIComponent(id)}`, {
						method: "POST",
						timeout: 5000,
					});
					return result.ok;
				});
				if (renewed !== true && !renewalWarnings.has(id)) {
					renewalWarnings.add(id);
					console.warn(`Workspace snapshot ${id} renewal failed; the allocation may expire before copying completes`);
				} else if (renewed === true) renewalWarnings.delete(id);
			}
		};
		return {
			mode: "online",
			epoch: health.data.epoch ?? 0,
			async initialize() {
				throw new Error("Online migration is inspect-only; stop the owner explicitly before offline schema work");
			},
			async call<K extends MaintenanceOperation>(
				op: K,
				payload: MaintenanceRequests[K],
			): Promise<MaintenanceResponses[K]> {
				if (closed) throw new Error("Core host is closed");
				checkPrincipal(options, payload);
				if (readonly && coreOperationMutates(op)) throw new Error("Read-only core host cannot mutate");
				const request: Record<string, unknown> = { ...payload };
				const exporting = ["offline.exportOpen", "offline.exportPage", "offline.exportClose"].includes(op);
				if (exporting) request.clientNonce = clientNonce;
				if (op === "storage.snapshot") Reflect.deleteProperty(request, "destination");
				const credential =
					exporting && claimedOrigin ? await (exportCredential ??= resolveExportCredential(claimedOrigin)) : null;
				const send = (token: string | null) =>
					client
						.fetchDaemonResult<MaintenanceResponses[K]>("/api/maintenance/core", {
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								...(token ? { Authorization: `Bearer ${token}` } : {}),
							},
							body: JSON.stringify({ op, payload: request }),
							timeout: 30000,
							socketOnly: token !== null,
						})
						.catch((error: unknown) => {
							if (error instanceof Error && "body" in error) throw maintenanceError(error.body, error);
							throw error;
						});
				let result = await send(credential?.token ?? null);
				if (!result.ok && result.status === 401 && credential?.source.refresh) {
					credential.token = await credential.source.refresh(credential.token);
					result = await send(credential.token);
				}
				if (!result.ok)
					throw maintenanceError(
						result.body,
						Object.assign(new Error(`Workspace owner operation unavailable: ${result.error ?? result.reason}`), {
							code: "UNAVAILABLE",
						}),
					);
				if (op === "storage.snapshot" && typeof result.data === "object" && result.data !== null) {
					const path: unknown = Reflect.get(result.data, "snapshotPath");
					if (typeof path === "string") {
						snapshots.add(basename(path, ".db"));
						snapshotTimer ??= setInterval(() => {
							if (renewal !== undefined) return;
							renewal = renewSnapshots().finally(() => {
								renewal = undefined;
							});
						}, snapshotRenewalIntervalMs);
						snapshotTimer.unref();
					}
				}
				return result.data;
			},
			async close() {
				if (closed) return;
				clearInterval(snapshotTimer);
				await renewal;
				const failures: Error[] = [];
				for (const id of snapshots) {
					try {
						const result = await client.fetchDaemonResult(`/api/maintenance/core/snapshots/${encodeURIComponent(id)}`, {
							method: "DELETE",
							timeout: 5000,
						});
						if (!result.ok) {
							const error = maintenanceError(result.body, new Error("Workspace snapshot release was not acknowledged"));
							if (!("code" in error) || error.code !== "SNAPSHOT_EXPIRED") throw error;
							console.warn(
								`SNAPSHOT_EXPIRED: workspace snapshot ${id} was already reclaimed by the daemon; completed copies are unchanged`,
							);
						}
						snapshots.delete(id);
					} catch (error) {
						failures.push(new Error(`Workspace snapshot ${id} release failed: ${String(error)}`, { cause: error }));
					}
				}
				if (failures.length > 0) throw new AggregateError(failures, failures.map((error) => error.message).join("; "));
				closed = true;
			},
		};
	}
	const core = handle;
	let closed = false;
	let importTimer: ReturnType<typeof setTimeout> | undefined;
	let importStarted: number | undefined;
	const host: OfflineCoreHost = {
		mode: "offline",
		get epoch() {
			return core.epoch;
		},
		async initialize(now) {
			if (closed || options.access !== "write")
				throw new Error("Schema initialization requires an open offline write host");
			const db = core.connection();
			if (core.epoch !== 0) return db.migrate({ now });
			const migrated = db.transaction(() => {
				const result = db.legacySchema<import("@signet/core-binding").MigrationResult>("ensure", now);
				if (result.errors.length > 0) throw new Error(result.errors.join("; "));
				return db.migrate({ now, targetVersion: LATEST_SCHEMA_VERSION });
			})();
			db.migrate({ now });
			return migrated;
		},
		async call<K extends MaintenanceOperation>(
			op: K,
			payload: MaintenanceRequests[K],
		): Promise<MaintenanceResponses[K]> {
			if (closed) throw new Error("Core host is closed");
			checkPrincipal(options, payload);
			if (coreOperationMutates(op) || op === "offline.importOpen") {
				if (readonly) throw new Error("Read-only core host cannot mutate");
				if (core.epoch === 0) throw new Error("Write host requires explicit schema initialization");
			}
			const disk = "destination" in payload ? statfsSync(dirname(payload.destination)) : undefined;
			const admittedPayload = {
				...payload,
				...(disk ? { freeBytes: disk.bavail * disk.bsize } : {}),
				...(["offline.exportOpen", "offline.exportPage", "offline.exportClose"].includes(op) ? { clientNonce } : {}),
			};
			try {
				const result = maintenanceCall(core, op, admittedPayload);
				if (op === "offline.importOpen") importStarted = performance.now();
				if ((op === "offline.importOpen" || op === "offline.importChunk") && importStarted !== undefined) {
					clearTimeout(importTimer);
					importTimer = setTimeout(
						async () => {
							const acknowledged = await attemptAsync(async () => {
								await host.close();
								return true;
							});
							if (acknowledged !== true) console.warn("Expired import cleanup was not acknowledged");
						},
						Math.max(1, Math.min(resourceIdleMs, 21600000 - (performance.now() - importStarted))),
					);
					importTimer.unref();
				} else if (op === "offline.importCommit" || op === "offline.importAbort") {
					clearTimeout(importTimer);
					importStarted = undefined;
				}
				return result;
			} catch (error) {
				if (op.startsWith("offline.import") && op !== "offline.importOpen") {
					clearTimeout(importTimer);
					importStarted = undefined;
				}
				throw error;
			}
		},
		async close() {
			clearTimeout(importTimer);
			if (!closed) {
				closed = true;
				try {
					core.close();
				} finally {
					if (startupLock) releaseSingleInstanceLock(startupLock);
					releaseHost();
				}
			}
		},
	};
	if (options.access === "currentWrite") {
		try {
			const inspected = await host.call("offline.inspect", {
				scope: { kind: "workspaceBackup", principal: options.principal },
				includeMemoryCount: false,
			});
			if (!inspected.current) throw new Error("Current schema required; run migrate-schema explicitly");
		} catch (error) {
			await host.close();
			throw error;
		}
	}
	return host;
};
