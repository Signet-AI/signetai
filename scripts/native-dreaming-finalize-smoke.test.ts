import { createMigrationDb } from "../platform/core/binding/test/migrations/fixture.ts";

import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runMigrations } from "../platform/core/binding/test/migrations/fixture.ts";
import type { DbOwnerDreamingPassFinalize } from "../platform/daemon/src/db/owner/protocol";

const root = join(import.meta.dir, "..");
const enabled = process.env.SIGNET_DB_OWNER_SMOKE === "1";
const tempDirs: string[] = [];
const children = new Map<ChildProcessWithoutNullStreams, Promise<unknown>>();
const SMOKE_TIMEOUT_MS = 30_000;

function nativeSmokeBinary(): string {
	const override = process.env.SIGNET_NATIVE_SMOKE_BINARY;
	if (override) return resolve(root, override);
	const key = `${process.platform}-${process.arch}`;
	const name = `signet-${key}`;
	return join(root, "dist", "native", key.startsWith("win32-") ? `${name}.exe` : name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

async function waitForJsonEvent(
	output: () => string,
	stderr: () => string,
	child: ChildProcessWithoutNullStreams,
	processError: () => Error | null,
	predicate: (event: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
	const deadline = Date.now() + SMOKE_TIMEOUT_MS;
	while (Date.now() < deadline) {
		for (const line of output().split("\n")) {
			if (line.length === 0) continue;
			try {
				const event: unknown = JSON.parse(line);
				if (isRecord(event) && predicate(event)) return event;
			} catch {}
		}
		const error = processError();
		if (error !== null) throw error;
		if (child.exitCode !== null) {
			throw new Error(`native DB-owner child exited with ${child.exitCode}: ${stderr()}`);
		}
		await Bun.sleep(10);
	}
	throw new Error(`native DB-owner event did not arrive within ${SMOKE_TIMEOUT_MS}ms: ${stderr()}`);
}

afterEach(async () => {
	for (const [child, closed] of children) {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await closed;
	}
	children.clear();
	for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
}, SMOKE_TIMEOUT_MS);

test("force-closes prepared SQLite handles before temporary workspace cleanup (#1932)", () => {
	const directory = mkdtempSync(join(tmpdir(), "signet-native-dreaming-finalize-cleanup-"));
	tempDirs.push(directory);
	const database = createMigrationDb(join(directory, "memory.db"));
	const prepared = database.prepare("CREATE TABLE prepared_fixture (value TEXT NOT NULL)");
	prepared.run();
	database.close(true);

	expect(() => rmSync(directory, { recursive: true, force: true })).not.toThrow();
});

describe("compiled native Dreaming finalization", () => {
	const smoke = enabled ? test : test.skip;

	smoke(
		"completes dreaming_pass_finalize through the embedded DB owner (#1824)",
		async () => {
			const binary = nativeSmokeBinary();
			if (!existsSync(binary)) {
				throw new Error(`native binary not found at ${binary}; build it first (bun run build:native-bun)`);
			}
			const directory = mkdtempSync(join(tmpdir(), "signet-native-dreaming-finalize-"));
			tempDirs.push(directory);
			const dbPath = join(directory, "memory.db");
			const database = createMigrationDb(dbPath);
			runMigrations(database as unknown as Parameters<typeof runMigrations>[0]);
			const prepared = database.prepare("INSERT INTO dreaming_passes (id, agent_id, mode, status) VALUES (?, ?, ?, ?)");
			prepared.run("native-dreaming-finalize-pass", "native-smoke", "incremental", "running");
			database.close(true);

			const child = spawn(binary, [], {
				env: {
					...process.env,
					SIGNET_DB_OWNER_DB_PATH: dbPath,
					SIGNET_DB_OWNER_PARENT_PID: String(process.pid),
					SIGNET_TELEMETRY_OPTOUT: "1",
				},
				stdio: ["pipe", "pipe", "pipe"],
			});
			let output = "";
			let stderr = "";
			let processError: Error | null = null;
			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				output += chunk;
			});
			child.stderr.setEncoding("utf8");
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});
			child.once("error", (error) => {
				processError = error;
			});
			const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
				child.once("close", (code, signal) => resolve({ code, signal }));
			});
			children.set(child, closed);

			await waitForJsonEvent(outputText, stderrText, child, processErrorText, (event) => event.type === "ready");

			const submit = (id: string, lane: "read" | "write" | "maintenance", request: unknown): void => {
				const now = Date.now();
				child.stdin.write(
					`${JSON.stringify({
						type: "submit",
						job: {
							id,
							operation: `smoke.${id}`,
							lane,
							workloadClass: lane === "write" ? "foreground" : undefined,
							enqueuedAt: now,
							deadlineAt: now + SMOKE_TIMEOUT_MS,
							estimatedWorkUnits: 500,
							cancellation: "pending",
							request,
						},
					})}\n`,
				);
			};

			submit("native-dreaming-initialize", "maintenance", { kind: "initialize", agentsDir: directory });
			const initialized = await waitForJsonEvent(
				outputText,
				stderrText,
				child,
				processErrorText,
				(event) => event.type === "result" && event.jobId === "native-dreaming-initialize",
			);
			expect(initialized).toMatchObject({ outcome: "completed", result: { initialized: true } });

			submit("native-dreaming-finalize", "write", {
				kind: "dreaming_pass_finalize",
				input: {
					passId: "native-dreaming-finalize-pass",
					mode: "incremental",
					agentId: "native-smoke",
					scopes: [],
					transcriptManifestEntries: [],
					tokensConsumed: 0,
					inputTokens: null,
					outputTokens: null,
					cacheReadTokens: null,
					cacheCreationTokens: null,
					totalCost: null,
					applied: 0,
					failed: 0,
					summary: "native smoke",
					rejectedEvidence: [],
					memoryHeadCommitInput: null,
					hasBacklogByScope: [],
					nextWatermarkByScope: [],
				} satisfies DbOwnerDreamingPassFinalize,
			});
			const finalized = await waitForJsonEvent(
				outputText,
				stderrText,
				child,
				processErrorText,
				(event) => event.type === "result" && event.jobId === "native-dreaming-finalize",
			);
			expect(finalized).toMatchObject({
				type: "result",
				jobId: "native-dreaming-finalize",
				outcome: "completed",
				result: "native smoke",
			});

			submit("native-dreaming-finalize-readback", "read", {
				kind: "query",
				statement: {
					sql: "SELECT status FROM dreaming_passes WHERE id = ?",
					params: ["native-dreaming-finalize-pass"],
					result: "all",
				},
			});
			const readback = await waitForJsonEvent(
				outputText,
				stderrText,
				child,
				processErrorText,
				(event) => event.type === "result" && event.jobId === "native-dreaming-finalize-readback",
			);
			expect(readback).toMatchObject({
				type: "result",
				jobId: "native-dreaming-finalize-readback",
				outcome: "completed",
				result: [{ status: "completed" }],
			});

			child.stdin.write('{"type":"shutdown"}\n');
			expect(await closed).toEqual({ code: 0, signal: null });

			function outputText(): string {
				return output;
			}

			function stderrText(): string {
				return stderr;
			}

			function processErrorText(): Error | null {
				return processError;
			}
		},
		60_000,
	);
});
