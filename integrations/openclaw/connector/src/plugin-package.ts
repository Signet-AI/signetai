import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	getGlobalInstallCommand,
	resolveGlobalPackagePath,
	resolvePrimaryPackageManager,
	resolveWorkspaceLayout,
	spawnHidden,
} from "@signet/core";

export const OPENCLAW_PLUGIN_PACKAGE = "@signetai/signet-memory-openclaw";
const RETRY_DELAY_MS = 10 * 60_000;
const INSTALL_TIMEOUT_MS = 120_000;

export interface PluginPackageOptions {
	readonly silent?: boolean;
	readonly signal?: AbortSignal;
}

function runtimeFile(basePath: string, name: string): string {
	return join(resolveWorkspaceLayout(basePath).runtime, name);
}

function readTrimmed(path: string): string | null {
	try {
		return readFileSync(path, "utf-8").trim() || null;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
}

function writeState(path: string, value: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${value}\n`);
}

function hasRuntime(path: string): boolean {
	return existsSync(join(path, "dist", "index.js"));
}

function runInstall(command: string, args: readonly string[], options: PluginPackageOptions): Promise<boolean> {
	return new Promise((resolve) => {
		const child = spawnHidden(command, [...args], {
			stdio: options.silent ? "ignore" : "inherit",
			timeout: INSTALL_TIMEOUT_MS,
			signal: options.signal,
			cwd: tmpdir(),
			env: process.env,
		});
		child.once("error", () => resolve(false));
		child.once("close", (code) => resolve(code === 0));
	});
}

export async function ensureOpenClawPluginPackage(
	basePath: string,
	version: string,
	options: PluginPackageOptions = {},
): Promise<string | undefined> {
	const synced = runtimeFile(basePath, "openclaw-plugin-version");
	const retry = runtimeFile(basePath, "openclaw-plugin-retry-at");
	const log = (message: string): void => {
		if (!options.silent) console.log(message);
	};
	const manager = resolvePrimaryPackageManager({ agentsDir: basePath, env: process.env });
	if (readTrimmed(synced) === version) {
		const cached = resolveGlobalPackagePath(manager.family, OPENCLAW_PLUGIN_PACKAGE);
		if (cached && hasRuntime(cached)) {
			rmSync(retry, { force: true });
			return cached;
		}
		log(`  Warning: cached ${OPENCLAW_PLUGIN_PACKAGE}@${version} is unusable; retrying install.`);
	}
	const last = Number.parseInt(readTrimmed(retry) ?? "", 10);
	if (options.silent && Number.isInteger(last) && Date.now() - last < RETRY_DELAY_MS) return undefined;
	const install = getGlobalInstallCommand(manager.family, `${OPENCLAW_PLUGIN_PACKAGE}@${version}`);
	const installed = await runInstall(install.command, install.args, options);
	options.signal?.throwIfAborted();
	const path = installed ? resolveGlobalPackagePath(manager.family, OPENCLAW_PLUGIN_PACKAGE) : undefined;
	if (!path || !hasRuntime(path)) {
		writeState(retry, String(Date.now()));
		log(`  Warning: failed to install a usable ${OPENCLAW_PLUGIN_PACKAGE}@${version}`);
		return undefined;
	}
	writeState(synced, version);
	rmSync(retry, { force: true });
	log(`  ✓ OpenClaw plugin refreshed (${OPENCLAW_PLUGIN_PACKAGE}@${version})`);
	return path;
}
