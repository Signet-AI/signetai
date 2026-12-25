import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { closeDbOwner, startDbOwner } from "../../db/owner/runtime";
import type { DbOwnerClient } from "../../db/owner/client";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { findSqliteVecExtension } from "../../../../core/binding/test/sqlite-vec";
import * as db from "../../db/owner/accessor";
import {
	closeDbAccessor,
	getDbAccessor,
	hasDbAccessor,
	initDbAccessor,
	initDbAccessorLite,
} from "../../db/owner/accessor";
import * as lineage from "../../sources/lifecycle/memory-lineage";
import {
	type SynthesisRequest,
	getSynthesisWorker,
	handleSynthesisRequest,
	setSynthesisWorker,
} from "../../http/hooks/hooks";

const originalSignetPath = process.env.SIGNET_PATH;
const AGENTS_DIR = mkdtempSync(join(tmpdir(), "signet-synthesis-worker-"));
process.env.SIGNET_PATH = AGENTS_DIR;
const DB_PATH = join(AGENTS_DIR, "memory", "memories.db");
const VEC_EXT_PATH = findSqliteVecExtension();
const DB_AVAILABLE = VEC_EXT_PATH !== null;
const WORKER_PATH = join(import.meta.dir, "synthesis-render-worker.ts");
let owner: DbOwnerClient;

beforeEach(async () => {
	if (!DB_AVAILABLE) return;
	await closeDbAccessor();
	owner = await startDbOwner(DB_PATH);
	await owner.initialize(AGENTS_DIR);
});

function initFixtureDbAccessorLite(): void {
	initDbAccessorLite(
		DB_PATH,
		"builtin:sqlite-vec",
		() => owner.health(),
		() => owner.retireWrites(),
	);
}

beforeAll(async () => {
	if (!DB_AVAILABLE) return;
	initDbAccessor(DB_PATH, { agentsDir: AGENTS_DIR });
	await closeDbAccessor();
});

afterAll(async () => {
	await closeDbAccessor();
	await closeDbOwner(DB_PATH);
	rmSync(AGENTS_DIR, { recursive: true, force: true });
	if (originalSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = originalSignetPath;
});

function waitForWorkerMessage<T>(worker: Worker, pred: (m: T) => boolean, timeout = 10_000): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			worker.off("message", handler);
			reject(new Error(`waitForWorkerMessage timed out after ${timeout}ms`));
		}, timeout);

		function handler(msg: unknown): void {
			if (pred(msg as T)) {
				clearTimeout(timer);
				worker.off("message", handler);
				resolve(msg as T);
			}
		}

		worker.on("message", handler);
	});
}

describe("initDbAccessorLite", () => {
	afterEach(async () => {
		await closeDbAccessor();
	});

	test("initializes without error on real DB", () => {
		if (!DB_AVAILABLE) {
			console.warn("SKIP: real DB not available");
			return;
		}
		expect(() => initFixtureDbAccessorLite()).not.toThrow();
		expect(hasDbAccessor()).toBe(true);
	});

	test("getDbAccessor returns accessor after init", () => {
		if (!DB_AVAILABLE) {
			console.warn("SKIP: real DB not available");
			return;
		}
		initFixtureDbAccessorLite();
		const acc = getDbAccessor();
		expect(acc).toBeTruthy();
	});

	test("withReadDb can query memories table", () => {
		if (!DB_AVAILABLE) {
			console.warn("SKIP: real DB not available");
			return;
		}
		initFixtureDbAccessorLite();
		const acc = getDbAccessor();
		const result = acc.withReadDb((db) => {
			return db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number } | undefined;
		});
		expect(result).toBeTruthy();
		expect(typeof result?.n).toBe("number");
	});

	test("withReadDb can call vec_version() after extension load", () => {
		if (!DB_AVAILABLE) {
			console.warn("SKIP: real DB not available");
			return;
		}
		initFixtureDbAccessorLite();
		const acc = getDbAccessor();
		const result = acc.withReadDb((db) => {
			return db.prepare("SELECT vec_version() AS v").get() as { v: string } | undefined;
		});
		expect(result).toBeTruthy();
		expect(typeof result?.v).toBe("string");
		expect((result?.v ?? "").length).toBeGreaterThan(0);
	});

	test("throws if called twice without closeDbAccessor", () => {
		if (!DB_AVAILABLE) {
			console.warn("SKIP: real DB not available");
			return;
		}
		initFixtureDbAccessorLite();
		expect(() => initFixtureDbAccessorLite()).toThrow("DbAccessor already initialised");
	});
});

describe("synthesis-render-worker message protocol", () => {
	let worker: Worker | null = null;

	beforeAll(() => {
		if (!DB_AVAILABLE) return;
		worker = new Worker(WORKER_PATH);
	});

	afterAll(async () => {
		if (worker !== null) {
			await worker.terminate();
			worker = null;
		}
	});

	test("init message produces ready response", async () => {
		if (!DB_AVAILABLE || worker === null) {
			console.warn("SKIP: real DB not available");
			return;
		}

		const readyPromise = waitForWorkerMessage<{ type: string }>(
			worker,
			(m) => typeof m === "object" && m !== null && (m as Record<string, unknown>).type === "ready",
		);

		worker.postMessage({
			type: "init",
			dbPath: DB_PATH,
			vecExtensionPath: VEC_EXT_PATH,
		});

		const msg = await readyPromise;
		expect(msg.type).toBe("ready");
	}, 15_000);

	test("render message produces result response", async () => {
		if (!DB_AVAILABLE || worker === null) {
			console.warn("SKIP: real DB not available");
			return;
		}

		const requestId = "test-render-001";
		const resultPromise = waitForWorkerMessage<Record<string, unknown>>(
			worker,
			(m) => {
				const obj = m as Record<string, unknown>;
				return (
					typeof obj === "object" &&
					obj !== null &&
					(obj.type === "result" || obj.type === "error") &&
					obj.requestId === requestId
				);
			},
			60_000,
		);

		worker.postMessage({ type: "render", agentId: "default", requestId });

		const msg = await resultPromise;
		expect(msg.requestId).toBe(requestId);
		expect(["result", "error"]).toContain(msg.type as string);
		if (msg.type === "result") {
			expect(typeof msg.content).toBe("string");
			expect(typeof msg.fileCount).toBe("number");
		}
	}, 90_000);

	test("render with unknown agentId returns error or empty result", async () => {
		if (!DB_AVAILABLE || worker === null) {
			console.warn("SKIP: real DB not available");
			return;
		}

		const requestId = "test-render-unknown-agent";
		const resultPromise = waitForWorkerMessage<Record<string, unknown>>(
			worker,
			(m) => {
				const obj = m as Record<string, unknown>;
				return (
					typeof obj === "object" &&
					obj !== null &&
					(obj.type === "result" || obj.type === "error") &&
					obj.requestId === requestId
				);
			},
			60_000,
		);

		worker.postMessage({
			type: "render",
			agentId: "nonexistent-agent-xyz-12345",
			requestId,
		});

		const msg = await resultPromise;
		expect(msg.requestId).toBe(requestId);
		expect(["result", "error"]).toContain(msg.type as string);
	}, 90_000);
});

describe("handleSynthesisRequest", () => {
	const origSigNetPath = process.env.SIGNET_PATH;
	let tmpDir: string | null = null;

	afterEach(async () => {
		await closeDbAccessor();
		setSynthesisWorker(null);
		if (origSigNetPath !== undefined) {
			process.env.SIGNET_PATH = origSigNetPath;
		} else {
			Reflect.deleteProperty(process.env, "SIGNET_PATH");
		}
		if (tmpDir !== null && existsSync(tmpDir)) {
			rmSync(tmpDir, { recursive: true, force: true });
			tmpDir = null;
		}
	});

	test("returns SynthesisResponse without publishing (null worker fallback)", async () => {
		if (!DB_AVAILABLE) {
			console.warn("SKIP: real DB not available");
			return;
		}
		setSynthesisWorker(null);
		initFixtureDbAccessorLite();

		const req: SynthesisRequest = { trigger: "manual" };
		const resp = await handleSynthesisRequest(req, {
			agentId: "default",
		});

		expect(resp.harness).toBe("daemon");
		expect(resp.model).toBe("projection");
		expect(typeof resp.prompt).toBe("string");
		expect(typeof resp.fileCount).toBe("number");
	}, 60_000);

	test("ignores the retired writeToDisk publication option", async () => {
		if (!DB_AVAILABLE) {
			console.warn("SKIP: real DB not available");
			return;
		}
		tmpDir = mkdtempSync(join(tmpdir(), "signet-synthesis-request-"));
		mkdirSync(join(tmpDir, "memory"), { recursive: true });
		process.env.SIGNET_PATH = tmpDir;

		setSynthesisWorker(null);
		initFixtureDbAccessorLite();

		const req: SynthesisRequest = { trigger: "manual" };
		await handleSynthesisRequest(req, {
			agentId: "default",
		});

		expect(existsSync(join(tmpDir, "MEMORY.md"))).toBe(false);
	}, 60_000);

	test("null worker fallback returns valid response shape", async () => {
		if (!DB_AVAILABLE) {
			console.warn("SKIP: real DB not available");
			return;
		}
		setSynthesisWorker(null);
		initFixtureDbAccessorLite();

		const req: SynthesisRequest = { trigger: "scheduled" };
		const resp = await handleSynthesisRequest(req, { agentId: "default" });

		expect(resp).toHaveProperty("harness");
		expect(resp).toHaveProperty("model");
		expect(resp).toHaveProperty("prompt");
		expect(resp).toHaveProperty("fileCount");
		expect(resp.harness).toBe("daemon");
		expect(resp.model).toBe("projection");
	}, 60_000);

	test("worker render errors fall back to sync rendering instead of returning an empty success", async () => {
		if (!DB_AVAILABLE) {
			console.warn("SKIP: real DB not available");
			return;
		}
		initFixtureDbAccessorLite();
		const worker = new Worker(
			`
				const { parentPort } = require("node:worker_threads");
				parentPort.on("message", (msg) => {
					if (msg.type === "render") {
						parentPort.postMessage({
							type: "error",
							requestId: msg.requestId,
							error: "boom",
						});
					}
				});
			`,
			{ eval: true },
		);
		setSynthesisWorker(worker);

		try {
			const req: SynthesisRequest = { trigger: "scheduled" };
			const resp = await handleSynthesisRequest(req, { agentId: "default" });

			expect(resp.harness).toBe("daemon");
			expect(resp.model).toBe("projection");
			expect(typeof resp.prompt).toBe("string");
			expect(typeof resp.fileCount).toBe("number");
			expect(getSynthesisWorker()).toBeNull();
		} finally {
			await worker.terminate();
		}
	}, 120_000);

	test("a request still in its purge step waits for a terminating worker before rendering", async () => {
		let releasePurge = (): void => {};
		const purgeGate = new Promise<number>((resolve) => {
			releasePurge = () => resolve(0);
		});
		const accessor = spyOn(db, "hasDbAccessor").mockReturnValue(true);
		const purge = spyOn(lineage, "purgeCanonicalNoiseSessionsOnce").mockImplementation((agent) =>
			agent === "delayed" ? purgeGate : Promise.resolve(0),
		);
		let workerExited = false;
		const renders: Array<{ readonly agent: string; readonly exited: boolean }> = [];
		const render = spyOn(lineage, "renderMemoryProjection").mockImplementation(async (agent = "default") => {
			renders.push({ agent, exited: workerExited });
			return { content: "rendered", fileCount: 0, indexBlock: "" };
		});
		const worker = new Worker(
			`
				const { parentPort } = require("node:worker_threads");
				parentPort.on("message", (msg) => {
					parentPort.postMessage({ type: "error", requestId: msg.requestId, error: "boom" });
					Bun.sleepSync(1200);
				});
			`,
			{ eval: true },
		);
		worker.on("exit", () => {
			workerExited = true;
		});
		setSynthesisWorker(worker);
		try {
			const delayed = handleSynthesisRequest({ trigger: "manual" }, { agentId: "delayed" });
			const failing = handleSynthesisRequest({ trigger: "manual" }, { agentId: "failing" });
			const deadline = performance.now() + 3000;
			while (getSynthesisWorker() !== null && performance.now() < deadline) await Bun.sleep(5);
			expect(getSynthesisWorker()).toBeNull();
			releasePurge();
			await Promise.all([delayed, failing]);
			expect(renders.map((entry) => entry.agent).sort()).toEqual(["delayed", "failing"]);
			expect(renders.every((entry) => entry.exited)).toBe(true);
		} finally {
			releasePurge();
			accessor.mockRestore();
			purge.mockRestore();
			render.mockRestore();
			await worker.terminate();
		}
	}, 10_000);

	test("regression: getSynthesisWorker returns null after setSynthesisWorker(null)", () => {
		setSynthesisWorker(null);
		expect(getSynthesisWorker()).toBeNull();
	});

	test("concurrent render messages are serialized (second waits for first)", async () => {
		const log: string[] = [];
		const worker = new Worker(
			`
				const { parentPort } = require("node:worker_threads");
				const pending = [];
				let busy = false;

				async function drain() {
					if (busy) return;
					busy = true;
					while (pending.length > 0) {
						const req = pending.shift();
						parentPort.postMessage({ type: "start", requestId: req.requestId });
						await new Promise(r => setTimeout(r, 50));
						parentPort.postMessage({
							type: "result",
							requestId: req.requestId,
							content: "ok-" + req.requestId,
							fileCount: 1,
							indexBlock: "",
						});
					}
					busy = false;
				}

				parentPort.on("message", (msg) => {
					if (msg.type === "render") {
						pending.push(msg);
						drain();
					}
				});
			`,
			{ eval: true },
		);

		try {
			const results: Array<{ requestId: string; order: number }> = [];
			let counter = 0;

			const collect = (msg: Record<string, unknown>): void => {
				if (msg.type === "start") {
					counter++;
					log.push(`start-${msg.requestId}-at-${counter}`);
				}
				if (msg.type === "result") {
					results.push({ requestId: msg.requestId as string, order: counter });
					log.push(`result-${msg.requestId}`);
				}
			};
			worker.on("message", collect);

			worker.postMessage({ type: "render", agentId: "default", requestId: "r1" });
			worker.postMessage({ type: "render", agentId: "default", requestId: "r2" });

			await new Promise<void>((resolve) => {
				const check = setInterval(() => {
					if (results.length >= 2) {
						clearInterval(check);
						resolve();
					}
				}, 10);
			});

			worker.off("message", collect);

			expect(results).toHaveLength(2);
			expect(results[0]?.requestId).toBe("r1");
			expect(results[1]?.requestId).toBe("r2");
			expect(log[0]).toBe("start-r1-at-1");
			expect(log[2]).toBe("start-r2-at-2");
		} finally {
			await worker.terminate();
		}
	}, 10_000);
});
