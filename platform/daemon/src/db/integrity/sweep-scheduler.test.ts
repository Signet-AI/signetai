import { describe, expect, it } from "bun:test";
import { createIntegritySweepScheduler } from "./sweep-scheduler";

function harness() {
	const state = { active: 0, peak: 0, started: 0, paused: false, stopped: false };
	const finish: ((retryDelayMs: number | null) => void)[] = [];
	const sweep = createIntegritySweepScheduler({
		stopped: () => state.stopped,
		paused: () => state.paused,
		runBatch: async () => {
			state.started++;
			state.peak = Math.max(state.peak, ++state.active);
			const retryDelayMs = await new Promise<number | null>((resolve) => finish.push(resolve));
			state.active--;
			return retryDelayMs;
		},
	});
	return { state, finish, sweep };
}

const settle = () => Bun.sleep(20);

describe("integrity sweep scheduler", () => {
	it("coalesces restarts requested during a batch into one batch after it", async () => {
		const { state, finish, sweep } = harness();
		sweep.request();
		await settle();
		sweep.request();
		sweep.request();
		await settle();
		expect(state).toMatchObject({ started: 1, active: 1 });
		finish[0]?.(null);
		await settle();
		expect(state).toMatchObject({ started: 2, active: 1, peak: 1 });
		finish[1]?.(null);
		await settle();
		expect(state).toMatchObject({ started: 2, active: 0, peak: 1 });
	});

	it("keeps the retry delay of a batch that asked to continue", async () => {
		const { state, finish, sweep } = harness();
		sweep.request();
		await settle();
		sweep.request();
		finish[0]?.(60_000);
		await settle();
		expect(state.started).toBe(1);
	});

	it("holds a restart until a manual check ends, even if a batch outlives the check", async () => {
		const { state, finish, sweep } = harness();
		sweep.request();
		await settle();
		state.paused = true;
		sweep.request();
		state.paused = false;
		sweep.resume();
		await settle();
		expect(state).toMatchObject({ started: 1, active: 1 });
		state.paused = true;
		finish[0]?.(null);
		await settle();
		expect(state.started).toBe(1);
		state.paused = false;
		sweep.resume();
		await settle();
		expect(state).toMatchObject({ started: 2, active: 1, peak: 1 });
	});

	it("keeps the retry delay of a batch that ended during a manual check", async () => {
		const { state, finish, sweep } = harness();
		sweep.request();
		await settle();
		state.paused = true;
		const ended = performance.now();
		finish[0]?.(300);
		await settle();
		sweep.request();
		state.paused = false;
		sweep.resume();
		while (state.started < 2) await Bun.sleep(5);
		expect(performance.now() - ended).toBeGreaterThanOrEqual(299);
	});

	it("starts nothing without a request or after shutdown", async () => {
		const { state, sweep } = harness();
		sweep.resume();
		await settle();
		state.stopped = true;
		sweep.request();
		await settle();
		expect(state.started).toBe(0);
	});
});
