import { expect, test } from "bun:test";
import { join } from "node:path";

test("native agent purge erases the paired inventory and preserves its peers", async () => {
	const child = Bun.spawn([process.execPath, join(import.meta.dir, "production-purge-all.ts")], {
		stdout: "pipe",
		stderr: "pipe",
		signal: AbortSignal.timeout(25_000),
	});
	const [status, output, error] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (status !== 0) throw new Error(`Agent purge probe exited ${status}\n${output}\n${error}`);
	expect(output).toContain('"pairedInventory":123,"checkedPeer":123');
}, 30_000);
