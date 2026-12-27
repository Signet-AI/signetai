import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { closeDbOwner, startDbOwner } from "../../db/owner/runtime";
import type { DbOwnerClient } from "../../db/owner/client";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSqliteVecExtension } from "../../../../core/binding/test/sqlite-vec";
import {
	closeDbAccessor,
	getDbAccessor,
	hasDbAccessor,
	initDbAccessor,
	initDbAccessorLite,
} from "../../db/owner/accessor";
import { type SynthesisRequest, handleSynthesisRequest } from "../../http/hooks/hooks";

const originalSignetPath = process.env.SIGNET_PATH;
const AGENTS_DIR = mkdtempSync(join(tmpdir(), "signet-synthesis-worker-"));
process.env.SIGNET_PATH = AGENTS_DIR;
const DB_PATH = join(AGENTS_DIR, "memory", "memories.db");
const VEC_EXT_PATH = findSqliteVecExtension();
const DB_AVAILABLE = VEC_EXT_PATH !== null;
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

describe("handleSynthesisRequest", () => {
	const origSigNetPath = process.env.SIGNET_PATH;
	let tmpDir: string | null = null;

	afterEach(async () => {
		await closeDbAccessor();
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

	test("returns SynthesisResponse without publishing", async () => {
		if (!DB_AVAILABLE) {
			console.warn("SKIP: real DB not available");
			return;
		}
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

		initFixtureDbAccessorLite();

		const req: SynthesisRequest = { trigger: "manual" };
		await handleSynthesisRequest(req, {
			agentId: "default",
		});

		expect(existsSync(join(tmpDir, "MEMORY.md"))).toBe(false);
	}, 60_000);
});
