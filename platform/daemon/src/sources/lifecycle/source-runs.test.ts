import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { SignetSourceEntry } from "@signet/core";
import { type SourceRun, type SourceRunRequest, type SourceRunResult, SourceRuns } from "./source-runs";

const AGENT = "agent-a";

function source(overrides: Partial<SignetSourceEntry> = {}): SignetSourceEntry {
	return {
		id: "obsidian:one",
		kind: "obsidian",
		name: "Vault",
		root: "/vault",
		enabled: true,
		mode: "read-only",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

interface Started {
	readonly run: SourceRun;
	readonly settings: string;
	readonly finish: (result: SourceRunResult) => void;
}

function harness(runs = new SourceRuns()) {
	const started: Started[] = [];
	const reported: string[] = [];
	const admit = (entry = source(), background = false, agentId = AGENT) =>
		runs.admit({
			source: entry,
			agentId,
			background,
			execute: (run) =>
				new Promise((resolve) => {
					const finish = (result: SourceRunResult): void =>
						resolve({
							result,
							report: async () => {
								reported.push(result.status);
							},
						});
					run.signal.addEventListener("abort", () => finish({ status: "cancelled" }), { once: true });
					started.push({ run, settings: entry.name, finish });
				}),
		});
	return { runs, started, reported, admit };
}

async function flush(): Promise<void> {
	await Bun.sleep(5);
}

describe("source run admission", () => {
	test("duplicate requests join one execution and one job", async () => {
		const { started, admit, runs } = harness();
		const first = admit();
		await flush();
		const joined = Array.from({ length: 8 }, () => admit());
		await Bun.sleep(180);
		expect(started).toHaveLength(1);
		expect(new Set([first?.id, ...joined.map((job) => job?.id)]).size).toBe(1);
		started[0]?.finish({ status: "complete", indexed: 3 });
		await flush();
		expect(started).toHaveLength(1);
		expect(runs.job(AGENT, "obsidian:one")).toMatchObject({ status: "complete", indexed: 3 });
	});

	test("changed settings cancel the live run and only the newest settings run next", async () => {
		const { started, admit, runs } = harness();
		const first = admit();
		await flush();
		admit(source({ name: "Second" }));
		const third = admit(source({ name: "Third" }));
		expect(started[0]?.run.signal.aborted).toBe(true);
		await flush();
		expect(started.map((entry) => entry.settings)).toEqual(["Vault", "Third"]);
		expect(third?.id).not.toBe(first?.id);
		expect(runs.job(AGENT, "obsidian:one")).toMatchObject({ id: third?.id, status: "running" });
	});

	test("a hold cancels the live and queued runs, blocks new ones, and settles after the live run", async () => {
		const runs = new SourceRuns();
		let release = (): void => {};
		let writes = 0;
		runs.admit({
			source: source(),
			agentId: AGENT,
			background: true,
			execute: () =>
				new Promise((resolve) => {
					release = () => {
						writes++;
						resolve({ result: { status: "complete", indexed: 1 } });
					};
				}),
		});
		await flush();
		const { admit, started } = harness(runs);
		admit(source({ name: "Queued" }));
		const hold = runs.hold(AGENT, "obsidian:one");
		expect(admit()).toBeUndefined();
		expect(await hold.drained(10)).toBe(false);
		release();
		expect(await hold.drained(1_000)).toBe(true);
		expect(writes).toBe(1);
		expect(started).toHaveLength(0);
		expect(runs.job(AGENT, "obsidian:one")).toBeUndefined();
		hold.release();
		expect(admit()?.status).toBe("queued");
	});

	test("sources and agents are admitted independently", async () => {
		const { started, admit, runs } = harness();
		admit();
		admit(source({ id: "obsidian:two" }));
		admit(source(), false, "agent-b");
		await flush();
		expect(started).toHaveLength(3);
		runs.hold(AGENT, "obsidian:one");
		expect(started.map((entry) => entry.run.signal.aborted)).toEqual([true, false, false]);
	});

	test("a background run settles the paused job it retried", async () => {
		const { started, admit, runs, reported } = harness();
		admit();
		await flush();
		started[0]?.finish({
			status: "paused",
			pauseReason: "provider_unavailable",
			resumeFrontier: "/vault/A.md",
			scanned: 2,
			indexed: 1,
		});
		await flush();
		expect(runs.job(AGENT, "obsidian:one")).toMatchObject({
			status: "paused",
			partial: true,
			pauseReason: "provider_unavailable",
			resumeFrontier: "/vault/A.md",
		});
		admit(source(), true);
		await flush();
		started[1]?.run.progress({ scanned: 3, total: 4, indexed: 1, currentPath: "/vault/B.md" });
		expect(runs.job(AGENT, "obsidian:one")?.status).toBe("paused");
		started[1]?.finish({ status: "complete", indexed: 0 });
		await flush();
		const settled = runs.job(AGENT, "obsidian:one");
		expect(settled).toMatchObject({ status: "complete", indexed: 0, scanned: 3 });
		expect(settled?.pauseReason).toBeUndefined();
		expect(reported).toEqual(["paused", "complete"]);
	});

	test("an unchanged background run keeps the finished job and records when it last ran", async () => {
		const { started, admit, runs, reported } = harness();
		const first = admit();
		await flush();
		started[0]?.finish({ status: "complete", indexed: 5 });
		await flush();
		const before = runs.job(AGENT, "obsidian:one");
		admit(source(), true);
		await flush();
		started[1]?.finish({ status: "complete", indexed: 0 });
		await flush();
		const after = runs.job(AGENT, "obsidian:one");
		expect(after).toMatchObject({ id: first?.id, indexed: 5, finishedAt: before?.finishedAt });
		expect(Date.parse(after?.lastRunAt ?? "")).toBeGreaterThan(Date.parse(before?.lastRunAt ?? ""));
		expect(reported).toEqual(["complete"]);
	});

	test("a background run that indexed something is reported even if it fails the same way again", async () => {
		const { started, admit, runs, reported } = harness();
		for (const [index, indexed] of [0, 0, 3].entries()) {
			admit(source(), true);
			await flush();
			started[index]?.finish({ status: "error", error: "1 failure(s)", indexed });
			await flush();
		}
		expect(reported).toEqual(["error", "error"]);
		expect(runs.job(AGENT, "obsidian:one")).toMatchObject({ status: "error", indexed: 3 });
	});

	test("a request that joins a background run makes its job visible", async () => {
		const { started, admit, runs } = harness();
		admit();
		await flush();
		started[0]?.finish({ status: "complete", indexed: 1 });
		await flush();
		const background = admit(source(), true);
		await flush();
		expect(runs.job(AGENT, "obsidian:one")?.status).toBe("complete");
		expect(admit()?.id).toBe(background?.id);
		expect(runs.job(AGENT, "obsidian:one")).toMatchObject({ id: background?.id, status: "running" });
		expect(started).toHaveLength(2);
	});

	test("consecutive failures are counted until a run succeeds", async () => {
		const { started, admit, runs } = harness();
		for (const [index, expected] of [1, 2].entries()) {
			admit(source(), true);
			await flush();
			started[index]?.finish({ status: "error", error: "unreachable" });
			await flush();
			expect(runs.history(AGENT, "obsidian:one")?.failures).toBe(expected);
		}
		admit(source(), true);
		await flush();
		started[2]?.finish({ status: "complete", indexed: 0 });
		await flush();
		expect(runs.history(AGENT, "obsidian:one")?.failures).toBe(0);
	});

	test("stopping closes admission, cancels live work, and reports it once", async () => {
		const { started, admit, runs, reported } = harness();
		admit();
		await flush();
		await runs.stop();
		await runs.stop();
		expect(started[0]?.run.signal.aborted).toBe(true);
		expect(reported).toEqual(["cancelled"]);
		expect(admit()).toBeUndefined();
	});

	test("late progress cannot reopen a settled job, and a cleared status message disappears", async () => {
		const { started, admit, runs } = harness();
		admit();
		await flush();
		const progress = { scanned: 1, total: 1, indexed: 1, currentPath: "/vault/A.md" };
		started[0]?.run.progress({ ...progress, statusMessage: "embeddings pending - provider down" });
		expect(runs.job(AGENT, "obsidian:one")?.statusMessage).toBe("embeddings pending - provider down");
		started[0]?.run.progress({ ...progress, statusMessage: undefined });
		expect(runs.job(AGENT, "obsidian:one")?.statusMessage).toBeUndefined();
		started[0]?.finish({ status: "complete", indexed: 1 });
		await flush();
		started[0]?.run.progress({ ...progress, scanned: 9 });
		expect(runs.job(AGENT, "obsidian:one")).toMatchObject({ status: "complete", scanned: 1 });
	});

	const brokenRuns: Readonly<Record<string, SourceRunRequest["execute"]>> = {
		"throws before it starts": () => {
			throw new Error("boom");
		},
		rejects: async () => {
			throw new Error("boom");
		},
		"cannot report its result": async () => ({
			result: { status: "error", error: "boom" },
			report: async () => {
				throw new Error("telemetry down");
			},
		}),
		"throws while reporting": async () => ({
			result: { status: "error", error: "boom" },
			report: () => {
				throw new Error("telemetry down");
			},
		}),
	};

	test.each(Object.keys(brokenRuns))(
		"a run that %s settles, frees its source, and lets the next one start",
		async (name) => {
			const { started, admit, runs } = harness();
			const execute = brokenRuns[name];
			if (!execute) throw new Error(`Unknown case: ${name}`);
			runs.admit({ source: source(), agentId: AGENT, background: false, execute });
			await flush();
			expect(runs.job(AGENT, "obsidian:one")).toMatchObject({ status: "error", error: "boom" });
			admit();
			await flush();
			expect(started).toHaveLength(1);
			started[0]?.finish({ status: "complete", indexed: 1 });
			const hold = runs.hold(AGENT, "obsidian:one");
			expect(await hold.drained(1_000)).toBe(true);
		},
	);

	test("a run whose report rejects still hands over to the settings that replaced it", async () => {
		const { started, admit, runs } = harness();
		let report = (): void => {};
		runs.admit({
			source: source(),
			agentId: AGENT,
			background: false,
			execute: async () => ({
				result: { status: "complete", indexed: 1 },
				report: () =>
					new Promise((_resolve, reject) => {
						report = () => reject(new Error("telemetry down"));
					}),
			}),
		});
		await flush();
		admit(source({ name: "Second" }));
		report();
		await flush();
		expect(started.map((entry) => entry.settings)).toEqual(["Second"]);
	});

	test.each(["held", "not held"])(
		"forgetting a source with a live run that is %s cannot detach that run",
		async (held) => {
			const runs = new SourceRuns();
			let release = (): void => {};
			let live = 0;
			let most = 0;
			const execute: SourceRunRequest["execute"] = () => {
				most = Math.max(most, ++live);
				return new Promise((resolve) => {
					release = () => {
						live--;
						resolve({ result: { status: "complete", indexed: 0 } });
					};
				});
			};
			const admit = () => runs.admit({ source: source(), agentId: AGENT, background: true, execute });
			admit();
			await flush();
			const hold = held === "held" ? runs.hold(AGENT, "obsidian:one") : undefined;
			runs.forget(AGENT, "obsidian:one");
			expect(runs.job(AGENT, "obsidian:one")).toBeUndefined();
			if (hold) expect(admit()).toBeUndefined();
			hold?.release();
			admit();
			await flush();
			expect(most).toBe(1);
			let stopped = false;
			const stopping = runs.stop().then(() => {
				stopped = true;
			});
			await flush();
			expect(stopped).toBe(false);
			release();
			await stopping;
			expect(live).toBe(0);
		},
	);

	test("refused requests after a stop and forgotten sources leave nothing behind", async () => {
		const { started, admit, runs } = harness();
		const kept = (): number => Reflect.get(runs, "slots").size;
		admit();
		await flush();
		started[0]?.finish({ status: "complete", indexed: 1 });
		await flush();
		const hold = runs.hold(AGENT, "obsidian:one");
		runs.forget(AGENT, "obsidian:one");
		hold.release();
		expect(kept()).toBe(0);
		await runs.stop();
		expect(admit(source({ id: "obsidian:two" }))).toBeUndefined();
		expect(kept()).toBe(0);
	});

	test("a run that settles after its source was held, forgotten, and released leaves nothing behind", async () => {
		const { started, admit, runs } = harness();
		admit();
		await flush();
		const hold = runs.hold(AGENT, "obsidian:one");
		runs.forget(AGENT, "obsidian:one");
		hold.release();
		expect(Reflect.get(runs, "slots").size).toBe(1);
		started[0]?.finish({ status: "complete", indexed: 1 });
		await hold.settled;
		expect(Reflect.get(runs, "slots").size).toBe(0);
	});
});

describe("the wait before a source removal is retried", () => {
	test("does not keep an otherwise idle process alive (#2699)", () => {
		const started = Date.now();
		const child = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`import { SourceRuns } from ${JSON.stringify(join(import.meta.dir, "source-runs.ts"))}; void new SourceRuns().wait(20_000);`,
			],
			{ timeout: 30_000 },
		);
		expect(child.exitCode).toBe(0);
		expect(Date.now() - started).toBeLessThan(15_000);
	}, 40_000);

	test("lets shutdown finish only after a removal lets go of its source (#2699)", async () => {
		const runs = new SourceRuns();
		const hold = runs.hold(AGENT, "obsidian:one");
		let stopped = false;
		const stopping = runs.stop().then(() => {
			stopped = true;
		});
		const unheld = new SourceRuns();
		const letGo = unheld.hold(AGENT, "obsidian:one");
		const finished = unheld.stop();
		letGo.release();
		await finished;
		expect(stopped).toBe(false);
		hold.release();
		await stopping;
	});

	test("ends without another attempt when the daemon stops (#2699)", async () => {
		const runs = new SourceRuns();
		const waiting = runs.wait(60_000);
		await runs.stop();
		expect(await waiting).toBe(false);
		expect(await runs.wait(60_000)).toBe(false);
	});
});
