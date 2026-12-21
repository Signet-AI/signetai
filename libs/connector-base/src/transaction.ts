import {
	lstatSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	rmdirSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { atomicWriteText } from "./files";
import { denied } from "./workspace-links";

interface Undo {
	readonly path: string;
	readonly bytes: Buffer | null;
	readonly link: string | null;
	readonly existed: boolean;
}

const active = new Map<string, Undo[]>();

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

export function capture(ledgerFile: string, path: string): void {
	const undo = active.get(ledgerFile);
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
		if (item.bytes !== null) atomicWriteText(item.path, item.bytes);
	}
}

export async function transaction<T>(ledgerFile: string, track: readonly string[], run: () => Promise<T>): Promise<T> {
	if (active.has(ledgerFile)) return run();
	const undo: Undo[] = [];
	active.set(ledgerFile, undo);
	capture(ledgerFile, ledgerFile);
	for (const path of track) capture(ledgerFile, path);
	try {
		return await run();
	} catch (error) {
		active.delete(ledgerFile);
		rollback(undo);
		throw error;
	} finally {
		active.delete(ledgerFile);
	}
}
