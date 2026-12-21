import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveWorkspaceLayout } from "@signet/core";
import { PrivateFileError, privateDirectory, privateRemove, readPrivate } from "@signet/core/private-state";
import { resolvedPath } from "../../workspace/private-paths";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_PREFIX_PATTERN = /^[0-9a-f-]{0,35}$/;
const MAX_DEVICE_ID_BYTES = 128;
const SETTLE_ATTEMPTS = 40;
const SETTLE_DELAY_MS = 25;
const NO_HARD_LINK_CODES: ReadonlySet<unknown> = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS"]);
const flights = new Map<string, Promise<string>>();

export type LinkFile = (existing: string, created: string) => Promise<void>;

export function oauthDeviceIdPath(agentsDir: string): string {
	return join(resolveWorkspaceLayout(agentsDir).runtime, "oauth-device-id");
}

function errorCode(error: unknown): unknown {
	return error instanceof Error ? Reflect.get(error, "code") : undefined;
}

async function readDeviceIdText(path: string): Promise<string | null> {
	try {
		return await readPrivate(path, MAX_DEVICE_ID_BYTES);
	} catch (error) {
		if (error instanceof PrivateFileError) {
			throw new Error(`OAuth device id at ${path} is unsafe: ${error.message}`, { cause: error });
		}
		throw error;
	}
}

async function readDeviceId(path: string): Promise<string | null> {
	for (let attempt = 1; ; attempt += 1) {
		const raw = await readDeviceIdText(path);
		if (raw === null) return null;
		const id = raw.trim();
		if (UUID_PATTERN.test(id)) return id;
		const settling = UUID_PREFIX_PATTERN.test(raw) && attempt < SETTLE_ATTEMPTS;
		if (!settling) throw new Error(`OAuth device id at ${path} is not a lowercase UUID`);
		await sleep(SETTLE_DELAY_MS);
	}
}

async function writeExclusive(path: string, id: string): Promise<void> {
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

async function writeFinalExclusive(path: string, id: string): Promise<void> {
	try {
		await writeExclusive(path, id);
	} catch (error) {
		if (errorCode(error) !== "EEXIST") throw error;
	}
}

async function publish(path: string, id: string, linkFile: LinkFile): Promise<void> {
	const candidate = `${path}.${id}.tmp`;
	let linkError: unknown;
	try {
		await writeExclusive(candidate, id);
		await linkFile(candidate, path);
	} catch (error) {
		linkError = error;
	} finally {
		await privateRemove(candidate, { force: true });
	}
	if (linkError === undefined || errorCode(linkError) === "EEXIST") return;
	if (!NO_HARD_LINK_CODES.has(errorCode(linkError))) throw linkError;
	await writeFinalExclusive(path, id);
}

export async function createOAuthDeviceIdFile(path: string, linkFile: LinkFile = link): Promise<string> {
	const existing = await readDeviceId(path);
	if (existing) return existing;
	await privateDirectory(dirname(path));
	await publish(path, randomUUID(), linkFile);
	const winner = await readDeviceId(path);
	if (!winner) throw new Error(`OAuth device id at ${path} disappeared while it was being created`);
	return winner;
}

export async function resolveOAuthDeviceId(agentsDir: string): Promise<string> {
	const path = oauthDeviceIdPath(await resolvedPath(agentsDir));
	const existing = flights.get(path);
	if (existing) return existing;
	const flight = createOAuthDeviceIdFile(path).finally(() => flights.delete(path));
	flights.set(path, flight);
	return flight;
}
