import { AsyncLocalStorage } from "node:async_hooks";
import { withFileLock } from "@signet/core/private-state";

const held = new AsyncLocalStorage<ReadonlySet<string>>();
const WAIT_MS = 300_000;

export async function exclusive<T>(lock: string, run: () => Promise<T>): Promise<T> {
	const current = held.getStore() ?? new Set<string>();
	if (current.has(lock)) return run();
	return withFileLock(lock, () => held.run(new Set([...current, lock]), run), AbortSignal.timeout(WAIT_MS));
}
