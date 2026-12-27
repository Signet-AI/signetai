import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	admitImport,
	ImportAdmissionConflictError,
	type ImportLedger,
	type ImportRow,
	managedImportPaths,
} from "./inbox";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "signet-inbox-"));
	roots.push(root);
	return root;
}
function ledger(): ImportLedger & { rows: Map<string, ImportRow> } {
	const rows = new Map<string, ImportRow>();
	return {
		rows,
		upsert: (row) => {
			rows.set(row.key, row);
			return row;
		},
		find: (key) => rows.get(key),
	};
}

describe("durable import inbox admission", () => {
	test("retains exact bytes and is idempotent for upload retries", async () => {
		const root = await fixture();
		const l = ledger();
		const bytes = new Uint8Array([0, 1, 255, 10]);
		const first = await admitImport({ root, fileName: "note.bin", bytes, ledger: l, idempotencyKey: "k1" });
		const second = await admitImport({ root, fileName: "note.bin", bytes, ledger: l, idempotencyKey: "k1" });
		expect(first).toEqual(second);
		expect(first.status).toBe("pending");
		expect(await Bun.file(first.originalPath).arrayBuffer()).toEqual(bytes.buffer);
	});

	test("a partial original left without a ledger row is replaced", async () => {
		const root = await fixture();
		const bytes = new TextEncoder().encode("the complete original");
		const { original, managed } = managedImportPaths(root, "crashed");
		await mkdir(managed, { recursive: true });
		await writeFile(original, bytes.slice(0, 3));

		const row = await admitImport({ root, fileName: "note.txt", bytes, ledger: ledger(), idempotencyKey: "crashed" });

		expect(row.originalPath).toBe(original);
		expect(new Uint8Array(await Bun.file(original).arrayBuffer())).toEqual(bytes);
		expect(await readdir(managed)).toEqual(["original"]);
	});

	test("an original whose key another scope holds is not replaced", async () => {
		const root = await fixture();
		const { original, managed } = managedImportPaths(root, "held");
		await mkdir(managed, { recursive: true });
		await writeFile(original, "held elsewhere");

		const admission = admitImport({
			root,
			fileName: "note.txt",
			bytes: new TextEncoder().encode("other bytes"),
			ledger: { ...ledger(), claimed: async () => true },
			idempotencyKey: "held",
		});

		await expect(admission).rejects.toBeInstanceOf(ImportAdmissionConflictError);
		expect(await Bun.file(original).text()).toBe("held elsewhere");
	});

	test("concurrent conflicting idempotency requests cannot replace the winning original", async () => {
		const root = await fixture();
		const rows = new Map<string, ImportRow>();
		let findCount = 0;
		let firstUpsertStarted: (() => void) | undefined;
		let secondFindStarted: (() => void) | undefined;
		const firstUpsert = new Promise<void>((resolve) => {
			firstUpsertStarted = resolve;
		});
		const secondFind = new Promise<void>((resolve) => {
			secondFindStarted = resolve;
		});
		const l: ImportLedger = {
			find: (key) => {
				findCount += 1;
				if (findCount === 2) secondFindStarted?.();
				return rows.get(key);
			},
			upsert: async (row) => {
				if (rows.size === 0) {
					firstUpsertStarted?.();
					await secondFind;
					rows.set(row.key, row);
					return row;
				}
				const existing = rows.get(row.key);
				if (existing?.sha256 !== row.sha256) throw new Error("conflicting idempotency key");
				return existing ?? row;
			},
		};
		const firstBytes = new TextEncoder().encode("first");
		const secondBytes = new TextEncoder().encode("second");
		const first = admitImport({ root, fileName: "note.txt", bytes: firstBytes, ledger: l, idempotencyKey: "same" });
		await firstUpsert;
		const second = admitImport({ root, fileName: "note.txt", bytes: secondBytes, ledger: l, idempotencyKey: "same" });
		const winner = await first;
		await expect(second).rejects.toBeInstanceOf(ImportAdmissionConflictError);
		expect(new Uint8Array(await Bun.file(winner.originalPath).arrayBuffer())).toEqual(firstBytes);
	});
});
