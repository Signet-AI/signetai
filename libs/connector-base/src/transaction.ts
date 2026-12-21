import {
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
import { AsyncLocalStorage } from "node:async_hooks";
import { dirname } from "node:path";
import { atomicWriteText } from "./files";
import { denied } from "./workspace-links";

interface Undo {
	readonly path: string;
	readonly bytes: Buffer | null;
	readonly link: string | null;
	readonly existed: boolean;
}

const flow = new AsyncLocalStorage<Undo[]>();

function stat(path: string): ReturnType<typeof lstatSync> | undefined {
	return lstatSync(path, { throwIfNoEntry: false });
}

function snapshot(path: string): Undo {
	const current = stat(path);
	return {
		path,
		bytes: current?.isFile() ? readFileSync(path) : null,
		link: current?.isSymbolicLink() ? readlinkSync(path) : null,
		existed: current !== undefined,
	};
}

export function capture(path: string): void {
	const undo = flow.getStore();
	if (!undo || undo.some((item) => item.path === path)) return;
	undo.push(snapshot(path));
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
		rollback(before.filter((item) => item.existed !== (stat(item.path) !== undefined)));
	}
}

function clear(path: string): void {
	const current = stat(path);
	if (!current) return;
	if (current.isDirectory()) {
		if (readdirSync(path).length === 0) rmdirSync(path);
		return;
	}
	unlinkSync(path);
}

function rollback(undo: readonly Undo[]): void {
	for (const item of [...undo].reverse()) {
		if (!item.existed) {
			clear(item.path);
			continue;
		}
		if (item.link !== null) {
			if (stat(item.path)?.isSymbolicLink() && readlinkSync(item.path) === item.link) continue;
			rmSync(item.path, { force: true });
			symlinkSync(item.link, item.path, process.platform === "win32" ? "junction" : "dir");
			continue;
		}
		if (item.bytes !== null) {
			mkdirSync(dirname(item.path), { recursive: true });
			atomicWriteText(item.path, item.bytes);
		} else if (stat(item.path) === undefined) mkdirSync(item.path);
	}
}

export function inTransaction(): boolean {
	return flow.getStore() !== undefined;
}

export async function transaction<T>(track: readonly string[], run: () => Promise<T>): Promise<T> {
	if (inTransaction()) return run();
	const undo: Undo[] = [];
	return flow.run(undo, async () => {
		for (const path of track) capture(path);
		try {
			return await run();
		} catch (error) {
			rollback(undo);
			throw error;
		}
	});
}
