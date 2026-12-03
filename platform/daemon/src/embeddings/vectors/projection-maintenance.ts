import { logger } from "../../runtime/logging/logger";
import type { DbOwnerClient } from "../../db/owner/client";
import { repairVectorAdmissionThroughOwner } from "./projection";

export interface VectorProjectionMaintenanceHandle {
	readonly stop: () => Promise<void>;
}

export const VECTOR_PROJECTION_MAINTENANCE_INTERVAL_MS = 10_000;
const VECTOR_PROJECTION_MAINTENANCE_FAILURE_MS = 60_000;

export function startVectorProjectionMaintenance(
	owner: DbOwnerClient,
	intervalMs = VECTOR_PROJECTION_MAINTENANCE_INTERVAL_MS,
): VectorProjectionMaintenanceHandle {
	const stopping = new AbortController();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let running: Promise<void> = Promise.resolve();
	const schedule = (delayMs: number): void => {
		if (stopping.signal.aborted) return;
		timer = setTimeout(() => {
			timer = null;
			running = pass();
		}, delayMs);
	};
	const pass = async (): Promise<void> => {
		let delayMs = intervalMs;
		try {
			await repairVectorAdmissionThroughOwner(owner, stopping.signal);
		} catch (error) {
			if (stopping.signal.aborted) return;
			delayMs = Math.max(intervalMs, VECTOR_PROJECTION_MAINTENANCE_FAILURE_MS);
			logger.warn("embedding", "Vector projection maintenance failed; retrying", {
				error: error instanceof Error ? error.message : String(error),
				retryMs: delayMs,
			});
		}
		schedule(delayMs);
	};
	schedule(intervalMs);
	return {
		async stop() {
			stopping.abort();
			if (timer) clearTimeout(timer);
			timer = null;
			await running;
		},
	};
}
