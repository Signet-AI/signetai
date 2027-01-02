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

async function resolvePath(path: string): Promise<string> {
	return (await attemptAsync(() => realpath(path))) ?? path;
}

export async function writeWorkspaceFile(file: string, text: string): Promise<void> {
	if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) throw new IdentityError(413, "config_too_large");
	const info = await lstat(file).catch((error: unknown) => {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	});
	if (info?.isSymbolicLink()) throw new IdentityError(409, "config_symlink");
	await atomicPrivateWrite(join(await resolvePath(dirname(file)), basename(file)), text);
}

export async function publishRuntimeConfig(agentsDir: string, text: string, followSymlink = false): Promise<void> {
	requireValidConfig(agentsDir, text);
	await (followSymlink ? atomicFileWrite : writeWorkspaceFile)(join(agentsDir, AGENT_CONFIG_FILE), text);
	reloadRuntimeConfig(agentsDir);
}

export async function withConfigLock<T>(agentsDir: string, run: () => Promise<T>): Promise<T> {
	const lock = join(await resolvePath(agentsDir), ".pipeline-config.lock");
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

async function readRosterWithout(agentsDir: string, names: readonly string[]) {
	if (resolveAgentConfigFile(agentsDir) === null) return null;
	const { text } = await readRuntimeConfigFile(agentsDir);
	const document = parseDocument(text);
	if (document.errors.length) throw new IdentityError(400, "invalid_config");
	const roster = document.getIn(["agents", "roster"], true);
	if (!isSeq(roster)) return null;
	const retired = new Set(names);
	const retained = roster.items.filter((entry) => {
		const name = isMap(entry) ? entry.get("name") : undefined;
		return typeof name !== "string" || !retired.has(name);
	});
	return retained.length === roster.items.length ? null : { document, roster, retained };
}

export async function pruneAgentRosterProjection(agentsDir: string, names: readonly string[]): Promise<void> {
	if (names.length === 0) return;
	await withConfigLock(agentsDir, async () => {
		const stale = await readRosterWithout(agentsDir, names);
		if (!stale) return;
		stale.roster.items = stale.retained;
		await publishRuntimeConfig(agentsDir, stale.document.toString(), true);
	});
}

export async function removedAgentRosterWarning(agentsDir: string, name: string): Promise<string | undefined> {
	const problem = await readRosterWithout(agentsDir, [name]).then(
		(stale) => (stale ? "still lists it" : undefined),
		(error: unknown) => `could not be checked (${error instanceof Error ? error.message : String(error)})`,
	);
	if (problem === undefined) return undefined;
	const file = await resolvePath(join(agentsDir, AGENT_CONFIG_FILE));
	return `Agent ${name} is removed, but ${file} ${problem}. Delete ${name} from agents.roster in that file, or let Signet edit the file and restart the daemon.`;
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
