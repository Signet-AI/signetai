import { expect, test } from "bun:test";
import { openTurnWrites, withTurnWrite } from "./open-turn-writes";

test("a cancelled write leaves the session's queue intact", async () => {
	const session = { agentId: "agent", sessionKey: "session" };
	const first = Promise.withResolvers<void>();
	const order: string[] = [];
	const running = withTurnWrite(session, undefined, async () => {
		order.push("first starts");
		await first.promise;
		order.push("first ends");
	});
	const cancel = new AbortController();
	const cancelled = withTurnWrite(session, cancel.signal, async () => {
		order.push("cancelled write ran");
	});
	cancel.abort(new Error("caller left"));
	await expect(cancelled).rejects.toThrow("caller left");
	const last = withTurnWrite(session, undefined, async () => {
		order.push("last starts");
	});
	await withTurnWrite({ agentId: "agent", sessionKey: "other" }, undefined, async () => {
		order.push("other session");
	});
	first.resolve();
	await Promise.all([running, last]);
	expect(order).toEqual(["first starts", "other session", "first ends", "last starts"]);
	expect(openTurnWrites.size).toBe(0);
});
