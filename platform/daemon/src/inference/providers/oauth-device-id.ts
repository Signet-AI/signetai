import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import { PrivateFileError, privateDirectory, privateRemove, readPrivate } from "@signet/core/private-state";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_DEVICE_ID_BYTES = 128;
const flights = new Map<string, Promise<string>>();

export function oauthDeviceIdPath(agentsDir: string): string {
	return join(resolveWorkspaceLayout(agentsDir).runtime, "oauth-device-id");
}

function hasCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

async function readDeviceId(path: string): Promise<string | null> {
	let raw: string | null;
	try {
		raw = await readPrivate(path, MAX_DEVICE_ID_BYTES);
	} catch (error) {
		if (error instanceof PrivateFileError) {
			throw new Error(`OAuth device id at ${path} is unsafe: ${error.message}`, { cause: error });
		}
		throw error;
	}
	if (raw === null) return null;
	const id = raw.trim();
	if (!UUID_PATTERN.test(id)) throw new Error(`OAuth device id at ${path} is not a lowercase UUID`);
	return id;
}

async function writeCandidate(path: string, id: string): Promise<void> {
	const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
	const handle = await open(path, flags, 0o600);
	try {
		if (process.platform !== "win32") await handle.chmod(0o600);
		await handle.writeFile(`${id}\n`, "utf8");
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function createDeviceId(path: string): Promise<string> {
	const existing = await readDeviceId(path);
	if (existing) return existing;
	await privateDirectory(dirname(path));
	const id = randomUUID();
	const candidate = `${path}.${id}.tmp`;
	try {
		await writeCandidate(candidate, id);
		await link(candidate, path);
	} catch (error) {
		if (!hasCode(error, "EEXIST")) throw error;
	} finally {
		await privateRemove(candidate, { force: true });
	}
	const winner = await readDeviceId(path);
	if (!winner) throw new Error(`OAuth device id at ${path} disappeared while it was being created`);
	return winner;
}

export function resolveOAuthDeviceId(agentsDir: string): Promise<string> {
	const path = oauthDeviceIdPath(agentsDir);
	const existing = flights.get(path);
	if (existing) return existing;
	const flight = createDeviceId(path).finally(() => flights.delete(path));
	flights.set(path, flight);
	return flight;
}
