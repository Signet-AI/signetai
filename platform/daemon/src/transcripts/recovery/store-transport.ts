import { z } from "zod";
import { DbOwnerLineBuffer } from "../../db/owner/line-buffer";
import type { Readable, Writable } from "node:stream";
import type { TranscriptRecoveryStore } from "./transcript-recovery-worker";

export const RECOVERY_STORE_FRAME_BYTES = 2 * 1024 * 1024;
const path = z.string().max(8192);
const candidate = z
	.object({
		harness: z.enum(["claude-code", "codex"]),
		rootPath: path,
		path,
		size: z.number().nonnegative().finite(),
		mtimeMs: z.number().finite(),
	})
	.strict();
const metadata = z
	.object({ sessionKey: z.string().max(8192), project: path.nullable(), capturedAt: z.string().max(100) })
	.strict();
const mark = {
	candidate,
	fingerprint: z.string().max(256),
	sessionId: z.string().max(8192),
	scannedAt: z.string().max(100),
};
const command = z.discriminatedUnion("method", [
	z.object({ method: z.literal("frontiers") }).strict(),
	z.object({ method: z.literal("fingerprints"), candidates: z.array(candidate).max(32) }).strict(),
	z.object({ method: z.literal("save-frontier"), candidate, cursorPath: path.nullable() }).strict(),
	z
		.object({ method: z.literal("clear-frontiers"), roots: z.object({ claudeCode: path, codex: path }).strict() })
		.strict(),
	z.object({ method: z.literal("mark-invalid"), ...mark }).strict(),
	z.object({ method: z.literal("mark-enqueued"), ...mark }).strict(),
	z.object({ method: z.literal("capture-receipt"), path }).strict(),
	z.object({ method: z.literal("enqueue"), candidate, metadata, sessionId: z.string().max(8192) }).strict(),
]);
const id = z.number().int().nonnegative().max(2147483647);
const request = z.object({ type: z.literal("recovery-store"), id, command }).strict();
const response = z.discriminatedUnion("ok", [
	z.object({ type: z.literal("recovery-store-result"), id, ok: z.literal(true), value: z.unknown() }).strict(),
	z
		.object({ type: z.literal("recovery-store-result"), id, ok: z.literal(false), error: z.string().max(2000) })
		.strict(),
]);
const receipt = z
	.object({ source_size_bytes: z.number().nullable(), source_mtime_ms: z.number().nullable() })
	.strict()
	.nullable();
type Command = z.infer<typeof command>;

export function isRecoveryStoreRequest(line: string): boolean {
	return line.startsWith('{"type":"recovery-store",');
}

async function execute(store: TranscriptRecoveryStore, input: Command): Promise<unknown> {
	switch (input.method) {
		case "frontiers":
			return Array.from(await store.loadFrontiers());
		case "fingerprints":
			return Array.from(await store.loadFingerprints(input.candidates));
		case "save-frontier":
			return await store.saveFrontier(input.candidate, input.cursorPath);
		case "clear-frontiers":
			return await store.clearFrontiers(input.roots);
		case "mark-invalid":
			return await store.markInvalid(input.candidate, input.fingerprint, input.sessionId, input.scannedAt);
		case "mark-enqueued":
			return await store.markEnqueued(input.candidate, input.fingerprint, input.sessionId, input.scannedAt);
		case "capture-receipt":
			return await store.captureReceipt(input.path);
		case "enqueue":
			return await store.enqueue(input.candidate, input.metadata, input.sessionId);
	}
}

export async function handleRecoveryStoreRequest(store: TranscriptRecoveryStore, line: string): Promise<string> {
	const input = request.parse(JSON.parse(line));
	try {
		const value = await execute(store, input.command);
		return JSON.stringify({ type: "recovery-store-result", id: input.id, ok: true, value: value ?? null });
	} catch (error) {
		return JSON.stringify({
			type: "recovery-store-result",
			id: input.id,
			ok: false,
			error: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
		});
	}
}

export function createRemoteRecoveryStore(
	input: Readable,
	output: Writable,
): {
	readonly store: TranscriptRecoveryStore;
	close(): void;
} {
	let sequence = 0;
	let closed = false;
	let pending:
		| {
				readonly id: number;
				readonly resolve: (value: unknown) => void;
				readonly reject: (error: Error) => void;
				readonly timer: ReturnType<typeof setTimeout>;
		  }
		| undefined;
	const frames = new DbOwnerLineBuffer(RECOVERY_STORE_FRAME_BYTES, undefined, RECOVERY_STORE_FRAME_BYTES);
	const fail = (error: Error): void => {
		closed = true;
		if (pending !== undefined) {
			clearTimeout(pending.timer);
			pending.reject(error);
			pending = undefined;
		}
	};
	const receive = (chunk: string): void => {
		try {
			for (const line of frames.read(chunk)) {
				const reply = response.parse(JSON.parse(line));
				if (pending === undefined || reply.id !== pending.id) throw new Error("Unexpected recovery store response");
				const waiting = pending;
				pending = undefined;
				clearTimeout(waiting.timer);
				if (reply.ok) waiting.resolve(reply.value);
				else waiting.reject(new Error(reply.error));
			}
		} catch (error) {
			fail(error instanceof Error ? error : new Error(String(error)));
		}
	};
	const ended = (): void => fail(new Error("Recovery store parent disconnected"));
	input.setEncoding("utf8");
	input.on("data", receive);
	input.on("end", ended);
	input.on("error", fail);
	output.on("error", fail);
	const call = (command: Command): Promise<unknown> => {
		if (closed) return Promise.reject(new Error("Recovery store is closed"));
		if (pending !== undefined) return Promise.reject(new Error("Recovery store request is already active"));
		const current = ++sequence;
		const line = `${JSON.stringify({ type: "recovery-store", id: current, command })}\n`;
		if (Buffer.byteLength(line) > RECOVERY_STORE_FRAME_BYTES)
			return Promise.reject(new Error("Recovery store request exceeds its byte limit"));
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => fail(new Error("Recovery store request deadline exceeded")), 15_000);
			pending = { id: current, resolve, reject, timer };
			output.write(line, (error) => {
				if (error) fail(error);
			});
		});
	};
	return {
		store: {
			loadFrontiers: async () =>
				new Map(
					z
						.array(z.tuple([z.string(), z.string().nullable()]))
						.max(50000)
						.parse(await call({ method: "frontiers" })),
				),
			loadFingerprints: async (candidates) => {
				const result = new Map<string, string>();
				for (let start = 0; start < candidates.length; start += 32) {
					const rows = z
						.array(z.tuple([z.string(), z.string()]))
						.max(32)
						.parse(await call({ method: "fingerprints", candidates: candidates.slice(start, start + 32) }));
					for (const [path, fingerprint] of rows) result.set(path, fingerprint);
				}
				return result;
			},
			saveFrontier: async (candidate, cursorPath) => {
				await call({ method: "save-frontier", candidate, cursorPath });
			},
			clearFrontiers: async (roots) => {
				await call({ method: "clear-frontiers", roots });
			},
			markInvalid: async (candidate, fingerprint, sessionId, scannedAt) => {
				await call({ method: "mark-invalid", candidate, fingerprint, sessionId, scannedAt });
			},
			markEnqueued: async (candidate, fingerprint, sessionId, scannedAt) => {
				await call({ method: "mark-enqueued", candidate, fingerprint, sessionId, scannedAt });
			},
			captureReceipt: async (path) => receipt.parse(await call({ method: "capture-receipt", path })) ?? undefined,
			enqueue: async (candidate, metadata, sessionId) =>
				z
					.string()
					.nullable()
					.parse(await call({ method: "enqueue", candidate, metadata, sessionId })),
		},
		close() {
			input.off("data", receive);
			input.off("end", ended);
			input.off("error", fail);
			output.off("error", fail);
			fail(new Error("Recovery store is closed"));
			frames.reset();
		},
	};
}
