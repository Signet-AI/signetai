import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import { ensureRuntimeDirectory } from "../../workspace/runtime-dir";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const flights = new Map<string, Promise<string>>();

export function oauthDeviceIdPath(agentsDir: string): string {
	return join(resolveWorkspaceLayout(agentsDir).runtime, "oauth-device-id");
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function readDeviceId(path: string): Promise<string | null> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (isMissing(error)) return null;
		throw error;
	}
	const id = raw.trim();
	if (!UUID_PATTERN.test(id)) throw new Error(`OAuth device id at ${path} is not a lowercase UUID`);
	return id;
}

async function createDeviceId(path: string): Promise<string> {
	const existing = await readDeviceId(path);
	if (existing) return existing;
	const id = randomUUID();
	await ensureRuntimeDirectory(dirname(path));
	const temp = `${path}.tmp-${process.pid}-${id}`;
	await writeFile(temp, `${id}\n`, { mode: 0o600, flag: "wx" });
	await rename(temp, path);
	return id;
}

export function resolveOAuthDeviceId(agentsDir: string): Promise<string> {
	const path = oauthDeviceIdPath(agentsDir);
	const existing = flights.get(path);
	if (existing) return existing;
	const flight = createDeviceId(path).finally(() => flights.delete(path));
	flights.set(path, flight);
	return flight;
}
