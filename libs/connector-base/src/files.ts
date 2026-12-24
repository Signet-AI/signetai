import { randomBytes } from "node:crypto";
import {
	type Stats,
	chmodSync,
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	ftruncateSync,
	lstatSync,
	openSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { attempt } from "@signet/core/attempt";
import { readManagedTrimmedEnv } from "./config";

export function resolveSignetApiKey(): string | undefined {
	return readManagedTrimmedEnv("SIGNET_API_KEY") ?? readManagedTrimmedEnv("SIGNET_TOKEN");
}

function containsSignetApiKey(content: string | Uint8Array): boolean {
	const key = resolveSignetApiKey();
	if (key === undefined) return false;
	if (!/^[A-Za-z0-9._~+/=-]+$/.test(key)) return true;
	return Buffer.from(content).includes(key);
}

export function keepSignetApiKeyFilePrivate(path: string): void {
	const stat = statSync(path, { throwIfNoEntry: false });
	if (!stat) return;
	const mode = stat.mode & 0o777;
	if ((mode & 0o077) === 0 || !containsSignetApiKey(readFileSync(path, "utf-8"))) return;
	chmodSync(path, mode & 0o700);
}

export function writeConfigText(path: string, content: string | Uint8Array): void {
	if (!containsSignetApiKey(content)) {
		writeFileSync(path, content);
		return;
	}
	const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT, 0o600);
	try {
		const mode = fstatSync(fd).mode & 0o777;
		if ((mode & 0o077) !== 0) fchmodSync(fd, mode & 0o700);
		const bytes = Buffer.from(content);
		let offset = 0;
		while (offset < bytes.length) {
			const written = writeSync(fd, bytes, offset, bytes.length - offset, offset);
			if (written <= 0) throw new Error(`Write made no progress: ${path}`);
			offset += written;
		}
		ftruncateSync(fd, bytes.length);
	} finally {
		closeSync(fd);
	}
}

export function lstat(path: string): Stats | undefined {
	return lstatSync(path, { throwIfNoEntry: false });
}

export function canonical(path: string, hops = 40): string {
	const found = attempt(() => realpathSync(path));
	if (found !== undefined) return found;
	if (hops === 0) throw new Error(`Too many links at ${path}`);
	const parent = dirname(path);
	if (parent === path) return path;
	const here = join(canonical(parent, hops), basename(path));
	const target = attempt(() => readlinkSync(here));
	return target === undefined ? here : canonical(resolve(dirname(here), target), hops - 1);
}

export function atomicWriteText(file: string, content: string | Uint8Array, mode?: number): void {
	const path = canonical(file);
	const tmp = join(dirname(path), `.${randomBytes(6).toString("hex")}.tmp`);
	const existing = mode === undefined ? statSync(path, { throwIfNoEntry: false }) : undefined;
	let writeMode = mode ?? (existing ? existing.mode & 0o777 : undefined);
	if (containsSignetApiKey(content)) writeMode = (writeMode ?? 0o600) & 0o700;
	try {
		writeFileSync(tmp, content, { mode: writeMode });
		if (writeMode !== undefined) chmodSync(tmp, writeMode);
		renameSync(tmp, path);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}

export function atomicWriteJson(path: string, data: unknown, indent: number | string = 2): void {
	atomicWriteText(path, `${JSON.stringify(data, null, indent)}\n`);
}
