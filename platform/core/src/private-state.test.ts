import { afterEach, expect, test } from "bun:test";
import { access, constants, lstat, mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { atomicPrivateWrite, readPrivate } from "./private-state";

const created: string[] = [];
afterEach(async () => {
	for (const path of created.splice(0)) await rm(path, { recursive: true, force: true });
});

async function hasRootOwnedLink(path: string): Promise<boolean> {
	let current = resolve(path);
	for (;;) {
		const info = await lstat(current).catch(() => null);
		if (info?.isSymbolicLink() && info.uid === 0) {
			const parent = await stat(dirname(current));
			if (parent.uid === 0 && (parent.mode & 0o022) === 0) return true;
		}
		const parent = dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

async function systemLinkedBase(): Promise<string | null> {
	if (process.platform === "win32" || !process.getuid) return null;
	for (const candidate of [tmpdir(), "/tmp", `/var/run/user/${process.getuid()}`]) {
		const writable = await access(candidate, constants.W_OK).then(
			() => true,
			() => false,
		);
		if (writable && (await hasRootOwnedLink(candidate))) return candidate;
	}
	return null;
}

const linkedBase = await systemLinkedBase();

test.skipIf(linkedBase === null)("private state may live below a root-owned system link", async () => {
	if (linkedBase === null) return;
	const root = await mkdtemp(join(linkedBase, "signet-private-"));
	created.push(root);
	const path = join(root, "config", "signet", "state.json");
	await atomicPrivateWrite(path, "fixture");
	expect(await readPrivate(path)).toBe("fixture");
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a user-owned link in the path is still refused",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "signet-private-"));
		created.push(root);
		await mkdir(join(root, "real"), { mode: 0o700 });
		await symlink(join(root, "real"), join(root, "linked"));
		await expect(atomicPrivateWrite(join(root, "linked", "state.json"), "fixture")).rejects.toThrow(
			"Private state directories cannot contain links",
		);
	},
);
