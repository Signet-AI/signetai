import { chmod, mkdir, stat } from "node:fs/promises";
import { PRIVATE_DIRECTORY_MODE } from "@signet/core";

export async function ensureRuntimeDirectory(path: string): Promise<void> {
	await mkdir(path, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
	if (process.platform === "win32") return;
	const mode = (await stat(path)).mode & 0o777;
	if ((mode & ~PRIVATE_DIRECTORY_MODE) !== 0) await chmod(path, mode & PRIVATE_DIRECTORY_MODE);
}
