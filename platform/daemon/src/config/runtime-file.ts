import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { atomicFileWrite, atomicPrivateWrite, withFileLock } from "@signet/core/private-state";
import { AGENT_CONFIG_FILE, attemptAsync, resolveAgentConfigFile } from "@signet/core";
import { isMap, isSeq, parseDocument } from "yaml";
import { IdentityError } from "../auth/organization-store";
import { MemoryConfigValidationError, parseCandidateConfig, type ResolvedMemoryConfig } from "./memory-config";
import { applyUpdateConfig, editUpdateConfig, type UpdateConfig } from "../runtime/update/system";
import { reloadRuntimeConfig } from "./runtime-config-store";
import { constants } from "node:fs";
const MAX_CONFIG_BYTES = 1_048_576;
const CONFIG_LOCK_WAIT_MS = 10_000;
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

export function requireValidConfig(agentsDir: string, text: string): ResolvedMemoryConfig {
	try {
		return parseCandidateConfig(agentsDir, text);
	} catch (error) {
		if (!(error instanceof MemoryConfigValidationError)) throw error;
		throw new IdentityError(400, "invalid_config", error.detail);
	}
}

async function resolveDirectory(path: string): Promise<string> {
	return (await attemptAsync(() => realpath(path))) ?? path;
}

export async function writeWorkspaceFile(file: string, text: string): Promise<void> {
	if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) throw new IdentityError(413, "config_too_large");
	const info = await lstat(file).catch((error: unknown) => {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	});
	if (info?.isSymbolicLink()) throw new IdentityError(409, "config_symlink");
	await atomicPrivateWrite(join(await resolveDirectory(dirname(file)), basename(file)), text);
}

export async function publishRuntimeConfig(agentsDir: string, text: string, followSymlink = false): Promise<void> {
	requireValidConfig(agentsDir, text);
	await (followSymlink ? atomicFileWrite : writeWorkspaceFile)(join(agentsDir, AGENT_CONFIG_FILE), text);
	reloadRuntimeConfig(agentsDir);
}

export async function withConfigLock<T>(agentsDir: string, run: () => Promise<T>): Promise<T> {
	const lock = join(await resolveDirectory(agentsDir), ".pipeline-config.lock");
	const signal = AbortSignal.timeout(CONFIG_LOCK_WAIT_MS);
	let acquired = false;
	try {
		return await withFileLock(
			lock,
			() => {
				acquired = true;
				return run();
			},
			signal,
		);
	} catch (error) {
		if (acquired || !signal.aborted) throw error;
		throw new IdentityError(
			503,
			"config_busy",
			"Another change to agent.yaml is still in progress. Nothing was saved; try again in a few seconds.",
		);
	}
}

export async function pruneAgentRosterProjection(agentsDir: string, names: readonly string[]): Promise<void> {
	if (names.length === 0) return;
	const retired = new Set(names);
	await withConfigLock(agentsDir, async () => {
		if (resolveAgentConfigFile(agentsDir) === null) return;
		const { text } = await readRuntimeConfigFile(agentsDir);
		const document = parseDocument(text);
		if (document.errors.length) throw new IdentityError(400, "invalid_config");
		const roster = document.getIn(["agents", "roster"], true);
		if (!isSeq(roster)) return;
		const retained = roster.items.filter((entry) => {
			const name = isMap(entry) ? entry.get("name") : undefined;
			return typeof name !== "string" || !retired.has(name);
		});
		if (retained.length === roster.items.length) return;
		roster.items = retained;
		await publishRuntimeConfig(agentsDir, document.toString(), true);
	});
}

export async function saveUpdateConfig(agentsDir: string, patch: Partial<UpdateConfig>): Promise<void> {
	await withConfigLock(agentsDir, async () => {
		const { text } = await readRuntimeConfigFile(agentsDir);
		requireValidConfig(agentsDir, text);
		const next = editUpdateConfig(text, patch);
		await publishRuntimeConfig(agentsDir, next.text, true);
		applyUpdateConfig(next.config);
	});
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
	return withConfigLock(agentsDir, async () => {
		const current = await readRuntimeConfigFile(agentsDir, true);
		const document = parseDocument(current.text);
		if (document.errors.length) throw new IdentityError(400, "invalid_config");
		const path = ["auth", key];
		const previous = authSetting(document, key);
		if (JSON.stringify(previous) === JSON.stringify(value)) return { changed: false, previous };
		if (value === undefined) document.deleteIn(path);
		else document.setIn(path, value);
		const next = document.toString();
		await publishRuntimeConfig(agentsDir, next);
		return { changed: true, previous };
	});
}
