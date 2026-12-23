import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { configDirectory, withFileLock } from "@signet/core/private-state";

const held = new AsyncLocalStorage<ReadonlySet<string>>();
const WAIT_MS = 300_000;

export function holding<T>(install: string, run: () => Promise<T>): Promise<T> {
	return held.run(new Set([...(held.getStore() ?? []), install]), run);
}

export async function exclusive<T>(
	install: string,
	run: () => Promise<T>,
	wait: AbortSignal = AbortSignal.timeout(WAIT_MS),
): Promise<T> {
	if (held.getStore()?.has(install)) return run();
	const lock = join(configDirectory(), "connector-locks", `install-${install}.lock`);
	return withFileLock(lock, () => holding(install, run), wait);
}
