import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	ftruncateSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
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
	let mode: number;
	try {
		mode = statSync(path).mode & 0o777;
	} catch {
		return;
	}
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

export function atomicWriteText(path: string, content: string | Uint8Array, mode?: number): void {
	const tmp = join(dirname(path), `.${randomBytes(6).toString("hex")}.tmp`);
	let writeMode = mode;
	if (writeMode === undefined) {
		try {
			writeMode = statSync(path).mode & 0o777;
		} catch {}
	}
	if (containsSignetApiKey(content)) writeMode = (writeMode ?? 0o600) & 0o700;
	try {
		writeFileSync(tmp, content, { mode: writeMode });
		renameSync(tmp, path);
	} catch (err) {
		try {
			unlinkSync(tmp);
		} catch {}
		throw err;
	}
}

export function atomicWriteJson(path: string, data: unknown, indent: number | string = 2): void {
	atomicWriteText(path, `${JSON.stringify(data, null, indent)}\n`);
}
