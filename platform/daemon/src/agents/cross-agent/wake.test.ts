import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeCrossAgentFixture, createAgentMessage } from "./__tests__/cross-agent-fixture";
import { acknowledgeAgentMessage, resetCrossAgentStateForTest, upsertAgentPresence } from "./messages";
import {
	activeWakeWaiterCount,
	claimDirectMessageWakes,
	consumeSessionEndWake,
	releaseDirectMessageWakes,
	resetDirectMessageWakeStateForTest,
	setWakeHistoryCapForTest,
	setWakeWaiterCapForTest,
	WAKE_RATE_LIMIT_PER_HOUR,
	waitForDirectMessageWake,
} from "./wake";

import { dbOwnerQuery, ownerStatement } from "../../db/owner/runtime";

let tempDir = "";

beforeEach(async () => {
	tempDir = mkdtempSync(join(tmpdir(), "signet-cross-agent-wake-"));
	await initTestDbAccessor(join(tempDir, "memory.db"), { agentsDir: tempDir });
});

afterEach(async () => {
	resetDirectMessageWakeStateForTest();
	resetCrossAgentStateForTest();
	await closeCrossAgentFixture();
	rmSync(tempDir, { recursive: true, force: true });
});

async function wakeRows(): Promise<ReadonlyArray<{ message_id: string; session_key: string; harness: string }>> {
	return await dbOwnerQuery<ReadonlyArray<{ message_id: string; session_key: string; harness: string }>>(
		ownerStatement("SELECT message_id, session_key, harness FROM cross_agent_message_wakes ORDER BY rowid", [], "all"),
		{ operation: "test.wake-rows", lane: "read" },
	);
}

describe("direct message wake", () => {
	it("wakes a waiting session when a direct message arrives and records one durable claim", async () => {
		upsertAgentPresence({ sessionKey: "beta-1", agentId: "beta", harness: "claude-code" });
		const pending = waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "beta-1",
			harness: "claude-code",
			waitMs: 5_000,
		});
		await Bun.sleep(50);
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			fromSessionKey: "alpha-1",
			toAgentId: "beta",
			content: "Can you review the migration?",
			type: "question",
		});

		const result = await pending;
		expect(result.wake).toBe(true);
		if (!result.wake) throw new Error("expected wake");
		expect(result.messageIds).toEqual([message.id]);
		expect(result.inject).toContain("Direct message from another agent");
		expect(result.inject).toContain("> Can you review the migration?");
		expect(result.inject).toContain("Your session key is beta-1");
		expect(result.inject).toContain("alpha-1");
		expect(await wakeRows()).toEqual([{ message_id: message.id, session_key: "beta-1", harness: "claude-code" }]);
		expect(activeWakeWaiterCount()).toBe(0);
	});

	it("claims backlog immediately and never wakes for the same message twice", async () => {
		const message = await createAgentMessage({ fromAgentId: "alpha", toAgentId: "beta", content: "queued while idle" });

		const first = await waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
			waitMs: 0,
		});
		expect(first.wake).toBe(true);

		const second = await waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b2",
			harness: "pi",
			waitMs: 0,
		});
		expect(second).toEqual({ wake: false, reason: "timeout" });
		expect((await wakeRows()).map((row) => row.message_id)).toEqual([message.id]);
	});

	it("does not wake for broadcasts, acknowledged messages, or the sender's own session", async () => {
		await createAgentMessage({ fromAgentId: "alpha", broadcast: true, content: "broadcast" });
		const acked = await createAgentMessage({ fromAgentId: "alpha", toAgentId: "beta", content: "already handled" });
		acknowledgeAgentMessage({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			messageId: acked.id,
			agentId: "beta",
		});
		await createAgentMessage({ fromAgentId: "beta", fromSessionKey: "b1", toAgentId: "beta", content: "note to self" });

		const result = await waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
			waitMs: 0,
		});
		expect(result).toEqual({ wake: false, reason: "timeout" });

		const other = await waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b2",
			harness: "pi",
			waitMs: 0,
		});
		expect(other.wake).toBe(true);
	});

	it("keeps waiters for two agents that share a session key separate", async () => {
		upsertAgentPresence({ sessionKey: "shared", agentId: "beta", harness: "pi" });
		const alphaWait = waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "alpha",
			sessionKey: "shared",
			harness: "pi",
			waitMs: 1_500,
		});
		const betaWait = waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "shared",
			harness: "pi",
			waitMs: 1_500,
		});
		await Bun.sleep(30);
		const message = await createAgentMessage({
			fromAgentId: "gamma",
			toSessionKey: "shared",
			toSessionAgentId: "beta",
			content: "for beta",
		});
		const beta = await betaWait;
		expect(beta.wake).toBe(true);
		expect(beta.wake ? beta.messageIds : []).toEqual([message.id]);
		expect((await alphaWait).reason).toBe("timeout");
	});

	it("routes session-addressed messages only to that session", async () => {
		upsertAgentPresence({ sessionKey: "b1", agentId: "beta", harness: "hermes-agent" });
		upsertAgentPresence({ sessionKey: "b2", agentId: "beta", harness: "hermes-agent" });
		const message = await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "b2", content: "for b2 only" });

		expect(
			await claimDirectMessageWakes({
				readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
				agentId: "beta",
				sessionKey: "b1",
				harness: "hermes-agent",
			}),
		).toEqual([]);
		const claimed = await claimDirectMessageWakes({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b2",
			harness: "hermes-agent",
		});
		expect(claimed.map((item) => item.id)).toEqual([message.id]);
	});

	it("wakes the most recently active waiting session for agent-addressed messages", async () => {
		upsertAgentPresence({ sessionKey: "old", agentId: "beta", harness: "pi" });
		await Bun.sleep(5);
		upsertAgentPresence({ sessionKey: "new", agentId: "beta", harness: "pi" });
		await claimDirectMessageWakes({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "warmup",
			harness: "pi",
		});
		const older = waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "old",
			harness: "pi",
			waitMs: 1_500,
		});
		const newer = waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "new",
			harness: "pi",
			waitMs: 1_500,
		});
		await Bun.sleep(300);
		await createAgentMessage({ fromAgentId: "alpha", toAgentId: "beta", content: "pick one" });

		const [olderResult, newerResult] = await Promise.all([older, newer]);
		expect(newerResult.wake).toBe(true);
		expect(olderResult).toEqual({ wake: false, reason: "timeout" });
	});

	it("can skip agent-addressed backlog so a more recent waiter keeps it", async () => {
		upsertAgentPresence({ sessionKey: "b1", agentId: "beta", harness: "pi" });
		await createAgentMessage({ fromAgentId: "alpha", toAgentId: "beta", content: "for any beta session" });
		const direct = await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "b1", content: "for b1" });
		const claimed = await claimDirectMessageWakes({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
			includeAgentAddressed: false,
		});
		expect(claimed.map((message) => message.id)).toEqual([direct.id]);
	});

	it("releases a claim when the waiter finished before the claim committed", async () => {
		await createAgentMessage({ fromAgentId: "alpha", toAgentId: "beta", content: "racing" });
		const first = waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
			waitMs: 5_000,
		});
		const second = waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
			waitMs: 5_000,
		});
		const results = await Promise.all([first, second]);
		const woke = results.filter((result) => result.wake);
		expect(woke).toHaveLength(1);
		expect(results[0]).toEqual({ wake: false, reason: "superseded" });
		expect((await wakeRows()).map((row) => row.session_key)).toEqual(["b1"]);
	});

	it("lets an older waiter take agent-addressed messages sent by the only more recent waiter", async () => {
		upsertAgentPresence({ sessionKey: "b-old", agentId: "beta", harness: "pi" });
		const fromSender = await createAgentMessage({
			fromAgentId: "beta",
			fromSessionKey: "b-new",
			toAgentId: "beta",
			content: "from the newer session",
		});
		await createAgentMessage({ fromAgentId: "alpha", toAgentId: "beta", content: "from someone else" });
		const claimed = await claimDirectMessageWakes({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b-old",
			harness: "pi",
			agentAddressedOnlyFromSession: "b-new",
		});
		expect(claimed.map((message) => message.id)).toEqual([fromSender.id]);
	});

	it("rejects new waiters past the global cap", async () => {
		setWakeWaiterCapForTest(1);
		const first = waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
			waitMs: 2_000,
		});
		await Bun.sleep(20);
		const second = await waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b2",
			harness: "pi",
			waitMs: 0,
		});
		expect(second).toEqual({ wake: false, reason: "rate_limited", retryAfterMs: 30_000 });
		resetDirectMessageWakeStateForTest();
		expect((await first).wake).toBe(false);
	});

	it("releases every submitted claim, beyond one batch", async () => {
		upsertAgentPresence({ sessionKey: "b1", agentId: "beta", harness: "pi" });
		const ids: string[] = [];
		for (let index = 0; index < 12; index++)
			ids.push((await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "b1", content: `m${index}` })).id);
		await claimDirectMessageWakes({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
		});
		await claimDirectMessageWakes({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
		});
		expect(await wakeRows()).toHaveLength(12);
		expect(await releaseDirectMessageWakes({ agentId: "beta", sessionKey: "b1", messageIds: ids })).toBe(12);
		expect(await wakeRows()).toHaveLength(0);
	});

	it("supersedes an earlier waiter for the same session", async () => {
		const first = waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "claude-code",
			waitMs: 5_000,
		});
		await Bun.sleep(20);
		const second = waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "claude-code",
			waitMs: 50,
		});
		expect(await first).toEqual({ wake: false, reason: "superseded" });
		expect(await second).toEqual({ wake: false, reason: "timeout" });
	});

	it("ends the wait when the caller aborts", async () => {
		const controller = new AbortController();
		const pending = waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
			waitMs: 5_000,
			signal: controller.signal,
		});
		await Bun.sleep(20);
		controller.abort();
		expect(await pending).toEqual({ wake: false, reason: "aborted" });
		expect(activeWakeWaiterCount()).toBe(0);
	});

	it("rate limits wakes per session so peers cannot wake each other forever", async () => {
		upsertAgentPresence({ sessionKey: "b1", agentId: "beta", harness: "pi" });
		for (let index = 0; index < WAKE_RATE_LIMIT_PER_HOUR; index++) {
			await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "b1", content: `ping ${index}` });
			const result = await waitForDirectMessageWake({
				readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
				agentId: "beta",
				sessionKey: "b1",
				harness: "pi",
				waitMs: 0,
			});
			expect(result.wake).toBe(true);
		}
		await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "b1", content: "one too many" });
		const limited = await waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
			waitMs: 0,
		});
		expect(limited.wake).toBe(false);
		if (limited.wake) throw new Error("expected rate limit");
		expect(limited.reason).toBe("rate_limited");
		expect(limited.retryAfterMs).toBeGreaterThan(0);
		expect(await wakeRows()).toHaveLength(WAKE_RATE_LIMIT_PER_HOUR);

		const whileBusy = await waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
			busy: true,
			waitMs: 0,
		});
		expect(whileBusy.wake).toBe(true);
	});

	it("refunds only released wake batches, including partial and out-of-order releases", async () => {
		upsertAgentPresence({ sessionKey: "b1", agentId: "beta", harness: "pi" });
		const input = {
			readScope: { reach: { kind: "all" as const }, compartments: "all" as const, projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
			waitMs: 0,
		};
		const batches: string[][] = [];
		for (let index = 0; index < WAKE_RATE_LIMIT_PER_HOUR; index++) {
			for (let part = 0; part < 2; part++) {
				await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "b1", content: `batch ${index}/${part}` });
			}
			const result = await waitForDirectMessageWake(input);
			if (!result.wake) throw new Error("expected wake");
			batches.push([...result.messageIds]);
		}
		expect((await waitForDirectMessageWake(input)).reason).toBe("rate_limited");
		const first = batches[0];
		const second = batches[1];
		if (!first || !second) throw new Error("missing wake batches");
		expect(await releaseDirectMessageWakes({ ...input, agentId: "other", messageIds: first })).toBe(0);
		expect(await releaseDirectMessageWakes({ ...input, sessionKey: "b2", messageIds: first })).toBe(0);
		expect((await waitForDirectMessageWake(input)).reason).toBe("rate_limited");
		await releaseDirectMessageWakes({ ...input, messageIds: [first[0] as string] });
		expect((await waitForDirectMessageWake(input)).reason).toBe("rate_limited");
		await releaseDirectMessageWakes({ ...input, messageIds: [first[1] as string] });
		const retry = await waitForDirectMessageWake(input);
		expect(retry.wake).toBe(true);
		if (!retry.wake) throw new Error("expected retry wake");
		expect(new Set(retry.messageIds)).toEqual(new Set(first));
		await releaseDirectMessageWakes({ ...input, messageIds: second });
		const retrySecond = await waitForDirectMessageWake(input);
		expect(retrySecond.wake).toBe(true);
		if (!retrySecond.wake) throw new Error("expected second retry wake");
		expect(new Set(retrySecond.messageIds)).toEqual(new Set(second));
		expect((await waitForDirectMessageWake(input)).reason).toBe("rate_limited");
		const release = [...retry.messageIds, ...retrySecond.messageIds, ...batches.slice(2).flat()];
		expect(await releaseDirectMessageWakes({ ...input, messageIds: release })).toBe(60);
		expect((await waitForDirectMessageWake(input)).wake).toBe(true);
	});

	it("keeps a limited session's wake history when the tracked-session table is full", async () => {
		setWakeHistoryCapForTest(2);
		upsertAgentPresence({ sessionKey: "b1", agentId: "beta", harness: "pi" });
		const limitedInput = {
			readScope: { reach: { kind: "all" as const }, compartments: "all" as const, projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
			waitMs: 0,
		};
		for (let index = 0; index < WAKE_RATE_LIMIT_PER_HOUR; index++) {
			await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "b1", content: `ping ${index}` });
			expect((await waitForDirectMessageWake(limitedInput)).wake).toBe(true);
		}
		for (const sessionKey of ["b2", "b3"]) {
			upsertAgentPresence({ sessionKey, agentId: "beta", harness: "pi" });
			await createAgentMessage({ fromAgentId: "alpha", toSessionKey: sessionKey, content: `for ${sessionKey}` });
		}
		expect(
			(
				await waitForDirectMessageWake({
					readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
					...limitedInput,
					sessionKey: "b2",
				})
			).wake,
		).toBe(true);
		const full = await waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			...limitedInput,
			sessionKey: "b3",
		});
		expect(full.wake).toBe(false);
		if (full.wake) throw new Error("expected tracked-session capacity refusal");
		expect(full.reason).toBe("rate_limited");
		expect(full.retryAfterMs).toBeGreaterThan(0);
		await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "b1", content: "one too many" });
		expect((await waitForDirectMessageWake(limitedInput)).reason).toBe("rate_limited");
		expect(await wakeRows()).toHaveLength(WAKE_RATE_LIMIT_PER_HOUR + 1);
	});

	it("does not report a consumed session-end wake again after other sessions end", async () => {
		setWakeHistoryCapForTest(2);
		upsertAgentPresence({ sessionKey: "b1", agentId: "beta", harness: "codex" });
		await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "b1", content: "ping" });
		const input = {
			readScope: { reach: { kind: "all" as const }, compartments: "all" as const, projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "codex",
			waitMs: 0,
		};
		expect((await waitForDirectMessageWake(input)).wake).toBe(true);
		expect(consumeSessionEndWake("beta", "b1")).toBe(true);
		expect(consumeSessionEndWake("beta", "b1")).toBe(false);
		for (const sessionKey of ["b2", "b3", "b4"]) expect(consumeSessionEndWake("beta", sessionKey)).toBe(false);
		expect(consumeSessionEndWake("beta", "b1")).toBe(false);
	});

	it("expires the wake quota by elapsed time even after the wall clock moves backwards", async () => {
		const wall = spyOn(Date, "now").mockReturnValue(Date.now());
		const monotonic = spyOn(performance, "now").mockReturnValue(performance.now());
		const start = performance.now();
		try {
			upsertAgentPresence({ sessionKey: "clock-beta", agentId: "beta", harness: "pi" });
			const input = {
				readScope: { reach: { kind: "all" as const }, compartments: "all" as const, projects: null },
				agentId: "beta",
				sessionKey: "clock-beta",
				harness: "pi",
				waitMs: 0,
			};
			for (let i = 0; i < WAKE_RATE_LIMIT_PER_HOUR; i++) {
				await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "clock-beta", content: `ping ${i}` });
				expect((await waitForDirectMessageWake(input)).wake).toBe(true);
			}
			await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "clock-beta", content: "after the hour" });
			wall.mockReturnValue(Date.now() - 2 * 60 * 60 * 1000);
			expect(await waitForDirectMessageWake(input)).toMatchObject({ wake: false, reason: "rate_limited" });
			monotonic.mockReturnValue(start + 60 * 60 * 1000 + 1);
			expect((await waitForDirectMessageWake(input)).wake).toBe(true);
		} finally {
			wall.mockRestore();
			monotonic.mockRestore();
		}
	});

	it("reserves history capacity before concurrent claims complete", async () => {
		setWakeHistoryCapForTest(2);
		const inputs = [];
		for (const sessionKey of ["one", "two", "three"]) {
			upsertAgentPresence({ sessionKey, agentId: "beta", harness: "pi" });
			await createAgentMessage({ fromAgentId: "alpha", toSessionKey: sessionKey, content: "ping" });
			inputs.push({
				readScope: { reach: { kind: "all" as const }, compartments: "all" as const, projects: null },
				agentId: "beta",
				sessionKey,
				harness: "pi",
				waitMs: 0,
			});
		}
		const results = await Promise.all(inputs.map(waitForDirectMessageWake));
		expect(results.filter((result) => result.wake)).toHaveLength(2);
		expect(results.filter((result) => !result.wake)).toEqual([
			{ wake: false, reason: "rate_limited", retryAfterMs: 30_000 },
		]);
		expect(await wakeRows()).toHaveLength(2);
	});

	it("keeps wake claims across a daemon restart", async () => {
		await createAgentMessage({ fromAgentId: "alpha", toAgentId: "beta", content: "before restart" });
		expect(
			(
				await waitForDirectMessageWake({
					readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
					agentId: "beta",
					sessionKey: "b1",
					harness: "pi",
					waitMs: 0,
				})
			).wake,
		).toBe(true);
		resetDirectMessageWakeStateForTest();
		await closeCrossAgentFixture();
		await initTestDbAccessor(join(tempDir, "memory.db"), { agentsDir: tempDir });

		const after = await waitForDirectMessageWake({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			sessionKey: "b1",
			harness: "pi",
			waitMs: 0,
		});
		expect(after).toEqual({ wake: false, reason: "timeout" });
	});
});
