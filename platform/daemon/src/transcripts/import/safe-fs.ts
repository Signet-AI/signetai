import { openRelativeDescriptor } from "@signet/core-binding";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import type { ptr } from "bun:ffi";
import type { RetainedDirectory } from "../../dreaming/head/publication-filesystem";

const requireFfi: (id: string) => typeof import("bun:ffi") = createRequire(import.meta.url);

const DESCRIPTOR_ROOT =
	process.platform === "linux" ? "/proc/self/fd" : process.platform === "darwin" ? "/dev/fd" : undefined;
const DIRECTORY_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const DARWIN_DIRECTORY_BUFFER_BYTES = 64 * 1024;
const DARWIN_DIRENT_HEADER_BYTES = 8;
const DARWIN_AT_REMOVEDIR = 0x80;
const CREATED_FILE_MODE = 0o600;

type DarwinFileSystem = {
	readonly symbols: {
		readonly __error: () => ReturnType<typeof ptr>;
		readonly close: (fd: number) => number;
		readonly getdirentries: (
			fd: number,
			buffer: ReturnType<typeof ptr>,
			length: number,
			base: ReturnType<typeof ptr>,
		) => number;
		readonly unlinkat: (dirfd: number, path: ReturnType<typeof ptr>, flags: number) => number;
		readonly renameat: (
			fromfd: number,
			from: ReturnType<typeof ptr>,
			tofd: number,
			to: ReturnType<typeof ptr>,
		) => number;
	};
};

let darwinFileSystem: DarwinFileSystem | null | undefined;

function loadDarwinFileSystem(): DarwinFileSystem | null {
	if (process.platform !== "darwin") return null;
	if (darwinFileSystem !== undefined) return darwinFileSystem;
	try {
		darwinFileSystem = requireFfi("bun:ffi").dlopen("/usr/lib/libSystem.B.dylib", {
			__error: { args: [], returns: "ptr" },
			close: { args: ["i32"], returns: "i32" },
			getdirentries: { args: ["i32", "ptr", "i32", "ptr"], returns: "i32" },
			unlinkat: { args: ["i32", "cstring", "i32"], returns: "i32" },
			renameat: { args: ["i32", "cstring", "i32", "cstring"], returns: "i32" },
		}) as unknown as DarwinFileSystem;
	} catch {
		darwinFileSystem = null;
	}
	return darwinFileSystem;
}

function darwinError(
	operation: string,
	api: DarwinFileSystem,
	errno = requireFfi("bun:ffi").read.i32(api.symbols.__error(), 0),
): NodeJS.ErrnoException {
	const code = Object.entries(osConstants.errno).find(([, value]) => value === errno)?.[0] ?? "EIO";
	return Object.assign(new Error(`${operation} failed: ${code}`), { code, errno });
}

function openAt(dirfd: number, path: string, flags: number, mode = CREATED_FILE_MODE): number {
	const api = loadDarwinFileSystem();
	if (!api) throw new Error("Darwin descriptor filesystem unavailable");
	const fd = openRelativeDescriptor(dirfd, path, flags, mode);
	if (fd < 0) throw darwinError("openat", api, -fd);
	return fd;
}

async function duplicateDarwinDescriptor(fd: number, flags: number): Promise<FileHandle> {
	const api = loadDarwinFileSystem();
	if (!api) throw new Error("Darwin descriptor filesystem unavailable");
	try {
		return await open(descriptorPath(fd), flags & (fsConstants.O_WRONLY | fsConstants.O_RDWR | fsConstants.O_NONBLOCK));
	} finally {
		api.symbols.close(fd);
	}
}

async function openContainedChild(parent: FileHandle, name: string, flags: number, mode?: number): Promise<FileHandle> {
	if (process.platform !== "darwin") return open(descriptorPath(parent.fd, name), flags, mode);
	return duplicateDarwinDescriptor(openAt(parent.fd, name, flags, mode), flags);
}

function* readDarwinDirectory(fd: number, api: DarwinFileSystem): Generator<string> {
	const { ptr, read, toArrayBuffer } = requireFfi("bun:ffi");
	const buffer = new Uint8Array(DARWIN_DIRECTORY_BUFFER_BYTES);
	const base = new BigInt64Array(1);
	const bufferPointer = ptr(buffer);
	const basePointer = ptr(base);
	const decoder = new TextDecoder();
	for (;;) {
		const bytes = api.symbols.getdirentries(fd, bufferPointer, buffer.byteLength, basePointer);
		if (bytes < 0) throw darwinError("getdirentries", api);
		if (bytes === 0) return;
		for (let offset = 0; offset < bytes; ) {
			if (offset + DARWIN_DIRENT_HEADER_BYTES > bytes) throw new Error("invalid macOS directory entry");
			const recordLength = read.u16(bufferPointer, offset + 4);
			const nameLength = read.u8(bufferPointer, offset + 7);
			if (
				recordLength < DARWIN_DIRENT_HEADER_BYTES ||
				offset + recordLength > bytes ||
				nameLength > recordLength - DARWIN_DIRENT_HEADER_BYTES
			)
				throw new Error("invalid macOS directory entry");
			if (nameLength > 0) {
				const name = decoder.decode(
					new Uint8Array(toArrayBuffer(bufferPointer, offset + DARWIN_DIRENT_HEADER_BYTES, nameLength)),
				);
				if (name !== "." && name !== "..") yield name;
			}
			offset += recordLength;
		}
	}
}

export class UnsafeManagedTranscriptPathError extends Error {
	readonly code = "unsafe_managed_transcript_path";

	constructor(message: string) {
		super(message);
		this.name = "UNSAFE_MANAGED_TRANSCRIPT_PATH";
	}
}

function descriptorPath(fd: number, child?: string): string {
	if (DESCRIPTOR_ROOT === undefined) throw new Error("Legacy transcript migration requires Linux or macOS");
	return child === undefined ? `${DESCRIPTOR_ROOT}/${fd}` : `${DESCRIPTOR_ROOT}/${fd}/${child}`;
}

function requireDescriptorFilesystem(): void {
	if (DESCRIPTOR_ROOT === undefined) throw new Error("Legacy transcript migration requires Linux or macOS");
}

function normalizePathError(error: unknown): unknown {
	const code = (error as NodeJS.ErrnoException).code;
	if (code === "ELOOP" || code === "ENOTDIR")
		return new UnsafeManagedTranscriptPathError("managed path contains a symlink or non-directory component");
	return error;
}

function containedParts(root: string, candidate: string, allowRoot = false): string[] {
	const rootResolved = resolve(root);
	const candidateResolved = resolve(candidate);
	const relativePath = relative(rootResolved, candidateResolved);
	if (
		(!allowRoot && !relativePath) ||
		relativePath.startsWith("..") ||
		relativePath.includes(`..${sep}`) ||
		relativePath.includes(`${sep}..`) ||
		(relativePath.length > 0 && relativePath.startsWith(sep))
	)
		throw new UnsafeManagedTranscriptPathError("managed path escapes workspace");
	return relativePath ? relativePath.split(sep).filter(Boolean) : [];
}

async function closeQuietly(handle: FileHandle): Promise<void> {
	try {
		await handle.close();
	} catch {}
}

async function assertFinalComponentIsNotSymlink(path: string): Promise<void> {
	try {
		const info = await lstat(path);
		if (info.isSymbolicLink()) throw new UnsafeManagedTranscriptPathError("managed path contains a symlink");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}
async function openContainedDirectory(canonicalRoot: string, parts: readonly string[]): Promise<FileHandle> {
	requireDescriptorFilesystem();
	let current: FileHandle;
	try {
		current = await open(canonicalRoot, DIRECTORY_FLAGS);
	} catch (error) {
		throw normalizePathError(error);
	}
	try {
		for (const component of parts) {
			const next = await openContainedChild(current, component, DIRECTORY_FLAGS);
			await closeQuietly(current);
			current = next;
		}
		return current;
	} catch (error) {
		await closeQuietly(current);
		throw normalizePathError(error);
	}
}
export async function openContainedTranscriptFile(
	root: string,
	candidate: string,
	flags: number,
	mode?: number,
	beforeOpen?: () => Promise<void>,
): Promise<FileHandle> {
	const parts = containedParts(root, candidate);
	const name = parts.pop();
	if (name === undefined) throw new UnsafeManagedTranscriptPathError("managed file path is empty");
	const parent = await openContainedDirectory(await realpath(root), parts);
	try {
		await beforeOpen?.();
		return await openContainedChild(parent, name, flags | NOFOLLOW, mode);
	} catch (error) {
		throw normalizePathError(error);
	} finally {
		await closeQuietly(parent);
	}
}
export async function replaceContainedTranscriptFile(root: string, from: string, to: string): Promise<void> {
	const fromParts = containedParts(root, from);
	const toParts = containedParts(root, to);
	const fromName = fromParts.pop();
	const toName = toParts.pop();
	if (!fromName || !toName) throw new UnsafeManagedTranscriptPathError("managed file path is empty");
	const workspace = await realpath(root);
	const source = await openContainedDirectory(workspace, fromParts);
	try {
		const target = await openContainedDirectory(workspace, toParts);
		try {
			if (process.platform === "darwin") {
				const api = loadDarwinFileSystem();
				if (!api) throw new Error("Darwin descriptor filesystem unavailable");
				const { ptr } = requireFfi("bun:ffi");
				if (
					api.symbols.renameat(
						source.fd,
						ptr(Buffer.from(`${fromName}\0`)),
						target.fd,
						ptr(Buffer.from(`${toName}\0`)),
					) < 0
				)
					throw darwinError("renameat", api);
			}
			if (process.platform !== "darwin")
				await rename(descriptorPath(source.fd, fromName), descriptorPath(target.fd, toName));
			await target.sync();
		} finally {
			await target.close();
		}
	} finally {
		await source.close();
	}
}

type RemovalOptions = { readonly force?: boolean; readonly directory?: boolean; readonly sync?: boolean };

async function removeContainedChild(parent: FileHandle, name: string, options: RemovalOptions): Promise<void> {
	try {
		if (process.platform === "darwin") {
			const api = loadDarwinFileSystem();
			if (!api) throw new Error("Darwin descriptor filesystem unavailable");
			const { ptr } = requireFfi("bun:ffi");
			const flags = options.directory ? DARWIN_AT_REMOVEDIR : 0;
			if (api.symbols.unlinkat(parent.fd, ptr(Buffer.from(`${name}\0`)), flags) < 0) {
				const error = darwinError("unlinkat", api);
				if (!(options.force && error.code === "ENOENT")) throw error;
			}
		} else {
			const target = descriptorPath(parent.fd, name);
			await assertFinalComponentIsNotSymlink(target);
			if (options.directory)
				await rmdir(target).catch((error: unknown) => {
					if (!(options.force && error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
				});
			else
				await unlink(target).catch((error: unknown) => {
					if (!(options.force && error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
				});
		}
	} catch (error) {
		throw normalizePathError(error);
	}
}

export async function removeContainedTranscriptPath(
	root: string,
	candidate: string,
	options: RemovalOptions = {},
): Promise<void> {
	const parts = containedParts(root, candidate);
	const name = parts.pop();
	if (name === undefined) throw new UnsafeManagedTranscriptPathError("managed path is empty");
	const parent = await openContainedDirectory(await realpath(root), parts);
	try {
		await removeContainedChild(parent, name, options);
		if (options.sync) await parent.sync();
	} finally {
		await closeQuietly(parent);
	}
}

export type RemoveBatchedTranscript = (path: string, validate: (file: FileHandle) => Promise<void>) => Promise<void>;

interface PendingRemovalParent {
	readonly opened: Promise<{ readonly handle: FileHandle; readonly identity: string } | null>;
	users: number;
	retained: boolean;
}

export async function withTranscriptRemovalBatch<T>(
	root: string,
	run: (remove: RemoveBatchedTranscript) => Promise<T>,
): Promise<T> {
	const parents = new Map<string, FileHandle>();
	const opening = new Map<string, PendingRemovalParent>();
	let canonical: Promise<string> | undefined;
	const missing = (error: unknown) => {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw normalizePathError(error);
	};
	const openParent = async (parts: readonly string[]) => {
		const handle = await openContainedDirectory(await (canonical ??= realpath(root)), parts).catch(missing);
		if (!handle) return null;
		try {
			const info = await handle.stat({ bigint: true });
			return { handle, identity: `${info.dev}:${info.ino}` };
		} catch (error) {
			await closeQuietly(handle);
			throw error;
		}
	};
	const flush = async () => {
		const results = await Promise.allSettled(
			[...parents.values()].map(async (parent) => {
				try {
					await parent.sync();
				} finally {
					await parent.close();
				}
			}),
		);
		parents.clear();
		for (const result of results) if (result.status === "rejected") throw result.reason;
	};
	try {
		return await run(async (candidate, validate) => {
			const parts = containedParts(root, candidate);
			const name = parts.pop();
			if (name === undefined) throw new UnsafeManagedTranscriptPathError("managed path is empty");
			const key = parts.join(sep);
			let pending = opening.get(key);
			if (!pending) {
				const opened = openParent(parts).finally(() => opening.delete(key));
				pending = { opened, users: 0, retained: false };
				opening.set(key, pending);
			}
			pending.users++;
			const directory = await pending.opened;
			if (!directory) return;
			const { handle: parent, identity } = directory;
			try {
				const file = await openContainedChild(
					parent,
					name,
					fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | NOFOLLOW,
				).catch(missing);
				if (file === null) return;
				try {
					await validate(file);
				} finally {
					await file.close();
				}
				const grouped = parents.has(identity) || parents.size < 32;
				if (grouped && !parents.has(identity)) {
					parents.set(identity, parent);
					pending.retained = true;
				}
				await removeContainedChild(parent, name, { force: true });
				if (!grouped) await parent.sync();
			} finally {
				if (--pending.users === 0 && !pending.retained) await closeQuietly(parent);
			}
		});
	} finally {
		await flush();
	}
}
const retainedStamp = (info: BigIntStats) => `${info.dev}:${info.ino}:${info.ctimeNs}:${info.size}`;

export async function withRetainedDirectory<T>(
	root: string,
	candidate: string,
	run: (directory: RetainedDirectory) => Promise<T>,
): Promise<T> {
	const parts = containedParts(root, candidate, true);
	const parent = await openContainedDirectory(root, parts);
	const checked = (name: string) => {
		if (!name || [".", ".."].includes(name) || /[\\/\0]/.test(name))
			throw new UnsafeManagedTranscriptPathError("expected a single contained filename");
		return name;
	};
	try {
		return await run({
			async *entries() {
				const api = loadDarwinFileSystem();
				if (process.platform === "darwin") {
					if (!api) throw new Error("Darwin descriptor filesystem unavailable");
					yield* readDarwinDirectory(parent.fd, api);
				} else {
					const entries = await opendir(descriptorPath(parent.fd));
					for await (const entry of entries) yield entry.name;
				}
			},
			async open(name) {
				const file = await openContainedChild(
					parent,
					checked(name),
					fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | NOFOLLOW,
				).catch((error: unknown) => {
					if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
					throw error;
				});
				if (file === null) return null;
				return {
					async info() {
						const info = await file.stat({ bigint: true });
						return { stamp: retainedStamp(info), size: Number(info.size), regular: info.isFile() };
					},
					async read(bytes, offset) {
						return (await file.read(bytes, offset, bytes.length - offset, offset)).bytesRead;
					},
					close: () => file.close(),
				};
			},
			async unlink(name, expected, beforeUnlink) {
				checked(name);
				const current = await openContainedDirectory(root, parts);
				try {
					const [original, resolved] = await Promise.all([
						parent.stat({ bigint: true }),
						current.stat({ bigint: true }),
					]);
					if (original.dev !== resolved.dev || original.ino !== resolved.ino)
						throw new UnsafeManagedTranscriptPathError("managed directory changed during inspection");
				} finally {
					await current.close();
				}
				const file = await openContainedChild(parent, name, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | NOFOLLOW);
				try {
					const actual = await file.stat({ bigint: true });
					if (!actual.isFile() || retainedStamp(actual) !== expected)
						throw new UnsafeManagedTranscriptPathError("managed file changed during inspection");
					beforeUnlink();
					const api = loadDarwinFileSystem();
					if (process.platform === "darwin") {
						if (!api) throw new Error("Darwin descriptor filesystem unavailable");
						const { ptr } = requireFfi("bun:ffi");
						if (api.symbols.unlinkat(parent.fd, ptr(Buffer.from(`${name}\0`)), 0) < 0)
							throw darwinError("unlinkat", api);
					} else {
						await unlink(descriptorPath(parent.fd, name));
					}
				} finally {
					await file.close();
				}
			},
			sync: () => parent.sync(),
		});
	} finally {
		await parent.close();
	}
}

export async function* iterateContainedTranscriptDirectory(root: string, candidate: string): AsyncGenerator<string> {
	const directory = await openContainedDirectory(await realpath(root), containedParts(root, candidate, true));
	try {
		if (process.platform === "darwin") {
			const api = loadDarwinFileSystem();
			if (!api) throw new Error("Darwin descriptor filesystem unavailable");
			yield* readDarwinDirectory(directory.fd, api);
		} else {
			const entries = await opendir(descriptorPath(directory.fd));
			for await (const entry of entries) yield entry.name;
		}
	} finally {
		await closeQuietly(directory);
	}
}
export function resolveManagedTranscriptPath(root: string, managedPath: string): string {
	const rootResolved = resolve(root);
	const candidate = resolve(rootResolved, managedPath);
	const relativePath = relative(rootResolved, candidate);
	const managedPrefix = `${join("imports", "transcripts")}${sep}`;
	if (
		!relativePath ||
		relativePath.startsWith("..") ||
		relativePath.includes(`..${sep}`) ||
		relativePath.includes(`${sep}..`) ||
		!relativePath.startsWith(managedPrefix)
	)
		throw new UnsafeManagedTranscriptPathError("managed staged path escapes workspace");
	return candidate;
}
