import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rm, statfs } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { Context, Hono } from "hono";

import { z } from "zod";
import type { MaintenanceCommand, MaintenancePrincipal } from "@signet/core-binding";
import { attempt, attemptAsync } from "@signet/core";
import components from "../../../../core/binding/generated/openapi-components.json";
import { requirePermission } from "../../auth";
import { unrestrictedAdministratorSession } from "../../auth/principal";
import { isLoopbackRequest } from "../../auth/middleware";
import { classifyCoreIsolationError } from "../../auth/write-destination";
import { localTransportIdentity } from "../server/local-endpoint";
import { jsonBody } from "../server/request-body";
import type { DbOwnerClient } from "../../db/owner/client";
import { getDbOwner } from "../../db/owner/runtime";
import { coreOperation } from "../../db/maintenance/core-operation";
import { AGENTS_DIR, authConfig } from "./state";
import { logger } from "../../runtime/logging/logger";

const SNAPSHOT_TTL_MS = 300_000;
const SNAPSHOT_MAX_AGE_MS = 21_600_000;
const SNAPSHOT_RECORD = "signet-core-snapshot-v1";
type SnapshotAllocation = {
	readonly id: string;
	readonly path: string;
	readonly operator: string;
	expiresAt: number;
	hardExpiresAt: number;
	timer?: ReturnType<typeof setTimeout>;
};

function snapshotWarning(error: unknown): void {
	logger.warn("maintenance", "Snapshot allocation cleanup skipped", { error: String(error) });
}

async function removeSnapshot(path: string): Promise<void> {
	for (const suffix of ["", "-wal", "-shm"]) await rm(`${path}${suffix}`, { force: true });
	await rm(`${path.slice(0, -3)}.allocation`, { force: true });
}

declare module "hono" {
	interface ContextVariableMap {
		coreMaintenanceLocal: boolean;
	}
}

const onlineSchemas = {
	"offline.inspect": "OfflineInspectRequest",
	"offline.vectorInspect": "OfflineVectorInspectRequest",
	"offline.exportOpen": "OfflineExportOpenRequest",
	"offline.exportPage": "OfflineExportPageRequest",
	"offline.exportClose": "OfflineExportCloseRequest",
	"storage.snapshot": "StorageSnapshotRequest",
	"telemetry.cliEnqueue": "TelemetryCliEnqueueRequest",
	"telemetry.cliClaim": "TelemetryCliClaimRequest",
	"telemetry.cliFinish": "TelemetryCliFinishRequest",
} as const;

type OnlineOperation = keyof typeof onlineSchemas;
type OnlineCommand = Extract<MaintenanceCommand, { readonly op: OnlineOperation }>;
const schemas = new Map(
	Object.entries(onlineSchemas).map(([op, name]) => [
		op,
		z.fromJSONSchema({
			$ref: `#/$defs/${name}`,
			$defs: JSON.parse(JSON.stringify(components.schemas).replaceAll("#/components/schemas/", "#/$defs/")),
		}),
	]),
);
const commandSchema = z.custom<OnlineCommand>((value) => {
	if (!isRecord(value) || typeof value.op !== "string") return false;
	return schemas.get(value.op)?.safeParse(value.payload).success === true;
});
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function snapshotRoot(workspace: string): Promise<string> {
	const workspaceRoot = await realpath(workspace);
	const root = join(workspaceRoot, "backups", "core");
	await mkdir(root, { recursive: true, mode: 0o700 });
	const canonical = await realpath(root);
	if (canonical !== resolve(root) || !canonical.startsWith(`${workspaceRoot}${sep}`))
		throw new Error("Backup root escapes the admitted workspace");
	await chmod(canonical, 0o700);
	return canonical;
}

async function clearStaleSnapshots(workspace: string, active: ReadonlyMap<string, SnapshotAllocation>): Promise<void> {
	const root = await snapshotRoot(workspace);
	for (const entry of await readdir(root, { withFileTypes: true })) {
		if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.allocation$/.test(entry.name)) continue;
		try {
			const record = join(root, entry.name);
			const id = entry.name.slice(0, -11);
			if (active.has(id)) continue;
			const metadata = await lstat(record);
			if (
				!metadata.isFile() ||
				metadata.size > 128 ||
				(await readFile(record, "utf8")) !== `${SNAPSHOT_RECORD}:${id}\n`
			)
				throw new Error(`Invalid snapshot allocation record: ${entry.name}`);
			await removeSnapshot(join(root, `${id}.db`));
		} catch (error) {
			snapshotWarning(error);
		}
	}
}

export function registerCoreMaintenanceRoutes(
	app: Hono,
	deps?: {
		readonly workspace?: string;
		readonly owner?: () => Promise<DbOwnerClient>;
		readonly clock?: () => number;
	},
): void {
	const workspace = deps?.workspace ?? AGENTS_DIR;
	const allocations = new Map<string, SnapshotAllocation>();
	const expired = new Map<string, { readonly operator: string; readonly until: number }>();
	const clock = deps?.clock ?? (() => performance.now());
	const pruneExpired = () => {
		for (const [id, record] of expired) if (record.until <= clock()) expired.delete(id);
	};
	let startup: Promise<void> | undefined;
	const retire = async (allocation: SnapshotAllocation) => {
		await removeSnapshot(allocation.path);
		clearTimeout(allocation.timer);
		allocations.delete(allocation.id);
	};
	const expireAllocation = async (allocation: SnapshotAllocation) => {
		pruneExpired();
		expired.set(allocation.id, { operator: allocation.operator, until: clock() + SNAPSHOT_MAX_AGE_MS });
		try {
			await retire(allocation);
		} catch (error) {
			snapshotWarning(error);
		} finally {
			clearTimeout(allocation.timer);
			allocations.delete(allocation.id);
		}
	};
	const renewAllocation = (allocation: SnapshotAllocation) => {
		clearTimeout(allocation.timer);
		allocation.expiresAt = Math.min(clock() + SNAPSHOT_TTL_MS, allocation.hardExpiresAt);
		allocation.timer = setTimeout(
			() => {
				if (clock() >= allocation.expiresAt) void expireAllocation(allocation);
			},
			Math.max(1, allocation.expiresAt - clock()),
		);
		allocation.timer.unref();
	};
	const expire = async () => {
		for (const allocation of allocations.values()) {
			if (clock() >= allocation.expiresAt) await expireAllocation(allocation);
		}
	};
	const admission = async (c: import("hono").Context, next: import("hono").Next) => {
		const authority = c.req.header("host") ?? new URL(c.req.url).host;
		const host = attempt(() => new URL(`http://${authority}`).hostname);
		const local =
			localTransportIdentity() !== undefined ||
			(isLoopbackRequest(c) &&
				!/[\s/@?#\\]/.test(authority) &&
				host !== undefined &&
				["localhost", "127.0.0.1", "[::1]"].includes(host));
		const organization = c.get("organization");
		const principal = c.get("principal");
		const hostPrivate =
			principal?.kind === "local" &&
			principal.credential.kind === "local" &&
			localTransportIdentity()?.uid === process.getuid?.() &&
			process.getuid !== undefined;
		if (
			!local ||
			(organization?.claimed_at && !hostPrivate && (!principal?.userId || principal.userId !== organization.claimed_by))
		)
			return c.json({ error: { code: "UNAUTHORIZED", message: "Local workspace owner required" } }, 403);
		c.set("coreMaintenanceLocal", local);
		return next();
	};
	app.use("/api/maintenance/core/*", admission);
	app.use("/api/maintenance/core", admission);
	app.use("/api/maintenance/core/*", async (c, next) => requirePermission("admin", authConfig)(c, next));
	const allocationOperation = async (c: Context) => {
		const authenticated = c.get("principal");
		if (!authenticated || (authenticated.kind !== "local" && !unrestrictedAdministratorSession(authenticated)))
			return c.json({ error: { code: "UNAUTHORIZED", message: "Local workspace administrator required" } }, 403);
		const id = c.req.param("id") ?? "";
		const allocation = allocations.get(id);
		const operator = `daemon:${authenticated.kind}:${authenticated.credential.id}`;
		pruneExpired();
		if (expired.get(id)?.operator === operator)
			return c.json(
				{ error: { code: "SNAPSHOT_EXPIRED", message: "Snapshot allocation expired and was reclaimed" } },
				409,
			);
		if (!allocation || allocation.operator !== operator)
			return c.json(
				{ error: { code: "UNAUTHORIZED", message: "Snapshot allocation is not owned by this principal" } },
				403,
			);
		try {
			if (clock() >= allocation.expiresAt) {
				await expireAllocation(allocation);
				return c.json(
					{ error: { code: "SNAPSHOT_EXPIRED", message: "Snapshot allocation expired and was reclaimed" } },
					409,
				);
			}
			if (c.req.method === "POST") {
				renewAllocation(allocation);
				return c.json({ renewed: true });
			}
			await retire(allocation);
			return c.json({ released: true });
		} catch {
			return c.json({ error: { code: "UNAVAILABLE", message: "Snapshot release failed" } }, 503);
		}
	};
	app.post("/api/maintenance/core/snapshots/:id", allocationOperation);
	app.delete("/api/maintenance/core/snapshots/:id", allocationOperation);
	app.use("/api/maintenance/core", async (c, next) => requirePermission("admin", authConfig)(c, next));
	app.post(
		"/api/maintenance/core",

		async (c) => {
			const authenticated = c.get("principal");
			if (!authenticated || (authenticated.kind !== "local" && !unrestrictedAdministratorSession(authenticated)))
				return c.json({ error: { code: "UNAUTHORIZED", message: "Local workspace administrator required" } }, 403);
			const body = await attemptAsync(() => jsonBody(c)<unknown>());
			if (!isRecord(body) || typeof body.op !== "string" || !isRecord(body.payload))
				return c.json({ error: { code: "INVALID_REQUEST", message: "Expected {op,payload}" } }, 400);
			if (!schemas.has(body.op))
				return c.json({ error: { code: "UNAUTHORIZED", message: "Operation is not online-capable" } }, 403);
			const organization = c.get("organization");
			if (organization?.claimed_at) {
				if (body.op === "storage.snapshot") {
					if (
						authenticated.kind !== "local" ||
						authenticated.credential.kind !== "local" ||
						process.getuid === undefined ||
						localTransportIdentity()?.uid !== process.getuid()
					)
						return c.json(
							{
								error: {
									code: "UNAUTHORIZED",
									message:
										"Claimed-organization snapshots require the host-private Unix socket as the daemon user; run the CLI on the instance host",
								},
							},
							403,
						);
				} else if (!authenticated.userId || authenticated.userId !== organization.claimed_by) {
					return c.json(
						{ error: { code: "UNAUTHORIZED", message: "Organization owner required for audience-scoped maintenance" } },
						403,
					);
				}
			}
			const principal: MaintenancePrincipal = {
				kind: "workspaceMaintenance",
				local: c.get("coreMaintenanceLocal"),
				operatorId: `daemon:${authenticated.kind}:${authenticated.credential.id}`,
			};
			const payload: Record<string, unknown> = { ...body.payload, principal };
			let allocation: SnapshotAllocation | undefined;
			let retained = false;
			let recorded = false;
			try {
				if (isRecord(body.payload.scope)) {
					Reflect.deleteProperty(payload, "principal");
					payload.scope = {
						...body.payload.scope,
						principal:
							body.payload.scope.kind === "agent" && c.get("organization")?.claimed_at
								? { kind: "agent", agentId: body.payload.scope.agentId, userId: authenticated.userId }
								: principal,
						...(body.payload.scope.kind === "workspaceBackup"
							? { audienceUserId: c.get("organization")?.claimed_at ? authenticated.userId : null }
							: {}),
					};
				}
				if (body.op === "storage.snapshot") {
					if ("destination" in body.payload)
						return c.json(
							{ error: { code: "INVALID_REQUEST", message: "Snapshot destinations are daemon allocated" } },
							400,
						);
					startup ??= clearStaleSnapshots(workspace, allocations).catch((error: unknown) => {
						startup = undefined;
						snapshotWarning(error);
					});
					await startup;
					await expire();
					const root = await snapshotRoot(workspace);
					if (allocations.size >= 64) throw new Error("Snapshot allocation limit reached");
					pruneExpired();
					if (allocations.size + expired.size >= 4096) throw new Error("Snapshot expiry receipt limit reached");
					const id = randomUUID();
					allocation = {
						id,
						path: join(root, `${id}.db`),
						operator: principal.operatorId,
						expiresAt: Number.POSITIVE_INFINITY,
						hardExpiresAt: Number.POSITIVE_INFINITY,
					};
					allocations.set(id, allocation);
					const record = await open(join(root, `${id}.allocation`), "wx", 0o600);
					recorded = true;
					try {
						await record.writeFile(`${SNAPSHOT_RECORD}:${id}\n`);
						await record.sync();
					} finally {
						await record.close();
					}
					payload.destination = allocation.path;
					payload.now = new Date().toISOString();
					const disk = await statfs(dirname(allocation.path));
					payload.freeBytes = disk.bavail * disk.bsize;
				}
				if (body.op === "offline.exportOpen") {
					payload.now = new Date().toISOString();
				}
				const command = commandSchema.safeParse({ op: body.op, payload });
				if (!command.success)
					return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid maintenance request" } }, 400);
				const owner = await (deps?.owner ?? getDbOwner)();
				const result = await coreOperation(owner, command.data, { deadlineMs: 30000, signal: c.req.raw.signal });
				if (allocation) {
					allocation.hardExpiresAt = clock() + SNAPSHOT_MAX_AGE_MS;
					renewAllocation(allocation);
					retained = true;
				}
				return c.json(result);
			} catch (error) {
				const code =
					error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "UNAVAILABLE";
				const message = error instanceof Error ? error.message : "Maintenance owner unavailable";
				if (code === "LIMIT_EXCEEDED" && message === "Export resource concurrency limit reached") {
					c.header("Retry-After", "1");
					return c.json({ error: { code, message }, retryable: true }, 429);
				}
				return c.json(
					{ error: { code, message } },
					classifyCoreIsolationError(error)?.status ??
						(code === "INVALID_REQUEST" || code === "LIMIT_EXCEEDED" ? 400 : 503),
				);
			} finally {
				if (allocation && !retained) {
					try {
						if (recorded) await retire(allocation);
					} catch (error) {
						snapshotWarning(error);
					} finally {
						allocations.delete(allocation.id);
					}
				}
			}
		},
	);
}
