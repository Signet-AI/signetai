import { open, lstat } from "node:fs/promises";
import { join } from "node:path";
import { atomicFileWrite, atomicPrivateWrite, withFileLock } from "@signet/core/private-state";
import { AGENT_CONFIG_FILE, resolveAgentConfigFile } from "@signet/core";
import { parseDocument } from "yaml";
import { IdentityError } from "../auth/organization-store";
import { applyRuntimeConfig } from "./apply";
import { MemoryConfigValidationError, parseCandidateConfig, type RuntimeConfigSnapshot } from "./memory-config";
import { constants } from "node:fs";
const MAX_CONFIG_BYTES = 1_048_576;
export async function readRuntimeConfigFile(agentsDir: string, refuseSymlinks = false) {
	const file = resolveAgentConfigFile(agentsDir);
	if (file === null) throw new IdentityError(404, "config_not_found", "No Signet config file found");
	if (refuseSymlinks && (await lstat(file)).isSymbolicLink()) throw new IdentityError(409, "config_symlink");
	const handle = await open(file, refuseSymlinks ? constants.O_RDONLY | constants.O_NOFOLLOW : "r");
	try {
		const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
		let offset = 0;
		const deadline = Date.now() + 5000;
		while (offset < buffer.length) {
			if (Date.now() >= deadline) throw new IdentityError(503, "config_read_deadline");
			const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		if (offset > MAX_CONFIG_BYTES) throw new IdentityError(413, "config_too_large");
		return { file, text: buffer.subarray(0, offset).toString("utf8") };
	} finally {
		await handle.close();
	}
}

export function requireValidConfig(agentsDir: string, text: string): RuntimeConfigSnapshot {
	try {
		return parseCandidateConfig(agentsDir, text);
	} catch (error) {
		if (!(error instanceof MemoryConfigValidationError)) throw error;
		throw new IdentityError(400, "invalid_config", error.detail);
	}
}

export async function writeWorkspaceFile(file: string, text: string): Promise<void> {
	if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) throw new IdentityError(413, "config_too_large");
	const info = await lstat(file).catch((error: unknown) => {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	});
	if (info?.isSymbolicLink()) throw new IdentityError(409, "config_symlink");
	await atomicPrivateWrite(file, text);
}

export interface PublishOptions {
	readonly followSymlink?: boolean;
	readonly callerSwitchesMode?: boolean;
}

export async function publishRuntimeConfig(
	agentsDir: string,
	text: string,
	options: PublishOptions = {},
): Promise<{ readonly refreshed: Promise<readonly string[]> }> {
	const candidate = requireValidConfig(agentsDir, text);
	await (options.followSymlink ? atomicFileWrite : writeWorkspaceFile)(join(agentsDir, AGENT_CONFIG_FILE), text);
	const applied = applyRuntimeConfig(agentsDir, candidate, options.callerSwitchesMode);
	return { refreshed: applied?.refreshed ?? Promise.resolve([]) };
}

export type AuthSetting = "mode" | "trustedProxies";

function authSetting(document: ReturnType<typeof parseDocument>, key: AuthSetting): unknown {
	const root: unknown = document.toJS();
	const auth: unknown = typeof root === "object" && root !== null ? Reflect.get(root, "auth") : undefined;
	return typeof auth === "object" && auth !== null ? Reflect.get(auth, key) : undefined;
}

export async function readAuthSetting(agentsDir: string, key: AuthSetting): Promise<unknown> {
	const document = parseDocument((await readRuntimeConfigFile(agentsDir, true)).text);
	if (document.errors.length) throw new IdentityError(400, "invalid_config");
	return authSetting(document, key);
}

export async function updateAuthSetting(
	agentsDir: string,
	key: AuthSetting,
	value: unknown,
): Promise<{ readonly changed: boolean; readonly previous: unknown }> {
	return withFileLock(join(agentsDir, ".pipeline-config.lock"), async () => {
		const current = await readRuntimeConfigFile(agentsDir, true);
		const document = parseDocument(current.text);
		if (document.errors.length) throw new IdentityError(400, "invalid_config");
		const path = ["auth", key];
		const previous = authSetting(document, key);
		if (JSON.stringify(previous) === JSON.stringify(value)) return { changed: false, previous };
		if (value === undefined) document.deleteIn(path);
		else document.setIn(path, value);
		const next = document.toString();
		await publishRuntimeConfig(agentsDir, next, { callerSwitchesMode: key === "mode" });
		return { changed: true, previous };
	});
}
