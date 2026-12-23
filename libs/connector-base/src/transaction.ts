import { AsyncLocalStorage } from "node:async_hooks";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	rmdirSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { dirname } from "node:path";
import { atomicWriteText, followLink } from "./files";
import { denied } from "./workspace-links";

interface Undo {
	readonly path: string;
	readonly bytes: Buffer | null;
	readonly mode: number;
	readonly link: string | null;
	readonly existed: boolean;
}

const flow = new AsyncLocalStorage<Map<string, Undo>>();

function stat(path: string): ReturnType<typeof lstatSync> | undefined {
	return lstatSync(path, { throwIfNoEntry: false });
}

function snapshot(path: string): Undo {
	const current = stat(path);
	return {
		path,
		bytes: current?.isFile() ? readFileSync(path) : null,
		mode: Number(current?.mode ?? 0) & 0o777,
		link: current?.isSymbolicLink() ? readlinkSync(path) : null,
		existed: current !== undefined,
	};
}

function save(undo: Map<string, Undo>, path: string): void {
	if (undo.has(path)) return;
	const parent = dirname(path);
	if (parent !== path && stat(parent) === undefined) save(undo, parent);
	const item = snapshot(path);
	undo.set(path, item);
	if (item.link !== null) save(undo, followLink(path));
}

export function capture(path: string): void {
	const undo = flow.getStore();
	if (undo) save(undo, path);
}

export async function preserving<T>(paths: readonly string[], run: () => Promise<T>): Promise<T> {
	const before = paths.flatMap((path) => {
		try {
			return [snapshot(path)];
		} catch (error) {
			if (denied(error)) return [];
			throw error;
		}
	});
	try {
		return await run();
	} finally {
		for (const item of before) if (stat(item.path) === undefined) restore(item);
	}
}

function clear(path: string): void {
	const current = stat(path);
	if (!current) return;
	if (!current.isDirectory()) unlinkSync(path);
	else if (readdirSync(path).length === 0) rmdirSync(path);
}

function restore(item: Undo): void {
	if (!item.existed) {
		clear(item.path);
		return;
	}
	const current = stat(item.path);
	if (item.link !== null) {
		if (current?.isSymbolicLink() && readlinkSync(item.path) === item.link) return;
		rmSync(item.path, { force: true });
		symlinkSync(item.link, item.path, process.platform === "win32" ? "junction" : "dir");
		return;
	}
	if (item.bytes === null) {
		if (current === undefined) mkdirSync(item.path);
		return;
	}
	if (current?.isSymbolicLink()) unlinkSync(item.path);
	if (!current?.isFile() || !readFileSync(item.path).equals(item.bytes)) {
		mkdirSync(dirname(item.path), { recursive: true });
		atomicWriteText(item.path, item.bytes, item.mode);
	} else if ((Number(current.mode) & 0o777) !== item.mode) chmodSync(item.path, item.mode);
}

function rollback(undo: ReadonlyMap<string, Undo>): unknown[] {
	const failures: unknown[] = [];
	for (const item of [...undo.values()].reverse()) {
		try {
			restore(item);
		} catch (error) {
			failures.push(error);
		}
	}
	return failures;
}

export function inTransaction(): boolean {
	return flow.getStore() !== undefined;
}

export async function transaction<T>(track: readonly string[], run: () => Promise<T>): Promise<T> {
	if (inTransaction()) return run();
	const undo = new Map<string, Undo>();
	return flow.run(undo, async () => {
		for (const path of track) capture(path);
		try {
			return await run();
		} catch (error) {
			const failures = rollback(undo);
			if (failures.length === 0) throw error;
			throw new AggregateError(
				[error, ...failures],
				`${error instanceof Error ? error.message : String(error)}; some files could not be put back: ${failures.map(String).join("; ")}`,
			);
		}
	});
}
