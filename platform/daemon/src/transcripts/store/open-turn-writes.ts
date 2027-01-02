import type { TurnCleanupCursor } from "./turn-rows";

export const openTurnWrites = new Set<TurnCleanupCursor>();

const queues = new Map<string, Promise<void>>();

export async function withTurnWrite<T>(
	session: TurnCleanupCursor,
	signal: AbortSignal | undefined,
	work: () => Promise<T>,
): Promise<T> {
	const key = JSON.stringify([session.agentId, session.sessionKey]);
	const done = Promise.withResolvers<void>();
	const earlier = queues.get(key) ?? Promise.resolve();
	const tail = earlier.then(() => done.promise);
	queues.set(key, tail);
	void tail.then(() => {
		if (queues.get(key) === tail) queues.delete(key);
	});
	const aborted = Promise.withResolvers<never>();
	const abort = () => aborted.reject(signal?.reason);
	signal?.addEventListener("abort", abort, { once: true });
	try {
		signal?.throwIfAborted();
		await Promise.race([earlier, aborted.promise]);
		openTurnWrites.add(session);
		return await work();
	} finally {
		signal?.removeEventListener("abort", abort);
		openTurnWrites.delete(session);
		done.resolve();
	}
}
