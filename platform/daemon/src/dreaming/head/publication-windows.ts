import { createRequire } from "node:module";
import { toNamespacedPath } from "node:path";
import type { ProjectionFilesystem, ProjectionOpen, RetainedDirectory } from "./publication-filesystem";

const requireFfi: (id: string) => typeof import("bun:ffi") = createRequire(import.meta.url);
const shareAll = 7;
const shareDirectoryWithoutDelete = 3;
const readAttributes = 0x80;
const genericRead = 0x80000000;
const genericWrite = 0x40000000;
const deleteAccess = 0x10000;
const synchronize = 0x100000;
const directoryFile = 1;
const writeThrough = 2;
const synchronousIo = 0x20;
const nonDirectoryFile = 0x40;
const openReparsePoint = 0x200000;
const backupSemantics = 0x02000000;
const openReparsePointWin32 = 0x00200000;
const attributeDirectory = 0x10;
const attributeReparsePoint = 0x400;
const fileOpen = 1;
const fileCreate = 2;
const nameNotFound = 0xc0000034;
const nameCollision = 0xc0000035;
const fileBasicInfo = 0;
const fileStandardInfo = 1;
const fileIdInfo = 18;
const fileRenameInformation = 10;
const fileDispositionInformation = 13;

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");

const fileDispositionInformationEx = 64;
const fileNamesInformation = 12;
const noMoreFiles = 0x80000006;
const noSuchFile = 0xc000000f;
const listDirectory = 1;
const deletePosix = 3;

let filesystem: ReturnType<typeof createWindowsProjectionFilesystem> | undefined;
export const windowsProjectionFilesystem = () => (filesystem ??= createWindowsProjectionFilesystem());

function createWindowsProjectionFilesystem(): ProjectionFilesystem & {
	withRetainedDirectory<T>(
		root: string,
		parts: readonly string[],
		run: (dir: RetainedDirectory) => Promise<T>,
	): Promise<T>;
} {
	const { dlopen, ptr } = requireFfi("bun:ffi");
	const win = dlopen("kernel32.dll", {
		CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "i64" },
		CloseHandle: { args: ["u64"], returns: "i32" },
		GetLastError: { args: [], returns: "u32" },
		GetFileInformationByHandleEx: { args: ["u64", "i32", "ptr", "u32"], returns: "i32" },
		ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
		WriteFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
		FlushFileBuffers: { args: ["u64"], returns: "i32" },
	}).symbols;
	const nt = dlopen("ntdll.dll", {
		NtCreateFile: {
			args: ["ptr", "u32", "ptr", "ptr", "ptr", "u32", "u32", "u32", "u32", "ptr", "u32"],
			returns: "i32",
		},
		NtSetInformationFile: { args: ["u64", "ptr", "ptr", "u32", "u32"], returns: "i32" },
		NtQueryDirectoryFile: {
			args: ["u64", "ptr", "ptr", "ptr", "ptr", "ptr", "u32", "i32", "u8", "ptr", "u8"],
			returns: "i32",
		},
	}).symbols;
	const fail = (op: string, code = win.GetLastError()): never => {
		throw new Error(`MEMORY.md ${op} failed (0x${code.toString(16)})`);
	};
	const query = (handle: number, info: number, size: number): Buffer => {
		const out = Buffer.alloc(size);
		if (!win.GetFileInformationByHandleEx(BigInt(handle), info, ptr(out), out.length)) fail("inspect");
		return out;
	};
	const check = (handle: number, directory: boolean): number => {
		try {
			const flags = query(handle, fileBasicInfo, 40).readUInt32LE(32);
			if ((flags & attributeReparsePoint) !== 0 || ((flags & attributeDirectory) !== 0) !== directory)
				throw new Error("Cannot publish MEMORY.md through a reparse point or unexpected file type");
			return handle;
		} catch (error) {
			win.CloseHandle(BigInt(handle));
			throw error;
		}
	};
	const child = (
		parent: number,
		name: string,
		mode: ProjectionOpen | "inspect" | "retire",
		createDirectory = false,
	): number | null => {
		if (!name || name === "." || name === ".." || /[\\/\0:]/.test(name))
			throw new Error("Expected a single contained MEMORY.md path component");
		const pathname = wide(name);
		const unicode = Buffer.alloc(16);
		unicode.writeUInt16LE(pathname.length - 2, 0);
		unicode.writeUInt16LE(pathname.length, 2);
		unicode.writeBigUInt64LE(BigInt(ptr(pathname)), 8);
		const attributes = Buffer.alloc(48);
		attributes.writeUInt32LE(attributes.length, 0);
		attributes.writeBigUInt64LE(BigInt(parent), 8);
		attributes.writeBigUInt64LE(BigInt(ptr(unicode)), 16);
		attributes.writeUInt32LE(0x40, 24);
		const out = Buffer.alloc(8);
		const status = Buffer.alloc(16);
		const directory = mode === "directory";
		const create = mode === "create" || createDirectory;
		const access = directory
			? listDirectory | readAttributes
			: genericRead + (mode === "read" || create ? genericWrite : 0) + (mode === "retire" || create ? deleteAccess : 0);
		const options = directory ? directoryFile : nonDirectoryFile | (create ? writeThrough : 0);
		const code =
			nt.NtCreateFile(
				ptr(out),
				(access | synchronize) >>> 0,
				ptr(attributes),
				ptr(status),
				null,
				0,
				directory ? shareDirectoryWithoutDelete : mode === "retire" ? 1 : shareAll,
				create ? fileCreate : fileOpen,
				options | synchronousIo | openReparsePoint,
				null,
				0,
			) >>> 0;
		if ((!create && code === nameNotFound) || (createDirectory && code === nameCollision)) return null;
		if (code !== 0) fail("open", code);
		return check(Number(out.readBigUInt64LE()), directory);
	};
	const set = (handle: number, info: number, buffer: Buffer) => {
		const status = Buffer.alloc(16);
		const code = nt.NtSetInformationFile(BigInt(handle), ptr(status), ptr(buffer), buffer.length, info) >>> 0;
		if (code !== 0) fail("update", code);
	};
	const syncFile = (handle: number) => {
		if (!win.FlushFileBuffers(BigInt(handle))) fail("flush file");
	};
	return {
		root(path) {
			const handle = win.CreateFileW(
				ptr(wide(toNamespacedPath(path))),
				listDirectory | readAttributes,
				shareDirectoryWithoutDelete,
				null,
				3,
				backupSemantics | openReparsePointWin32,
				null,
			);
			if (handle === -1n) fail("open workspace");
			return check(Number(handle), true);
		},
		open: child,
		mkdir(parent, name) {
			const handle = child(parent, name, "directory", true);
			if (handle !== null) win.CloseHandle(BigInt(handle));
		},
		info(handle) {
			const basic = query(handle, fileBasicInfo, 40);
			const size = Number(query(handle, fileStandardInfo, 24).readBigInt64LE(8));
			const id = query(handle, fileIdInfo, 24).toString("hex");
			return {
				stamp: `${id}:${basic.readBigInt64LE(24)}:${size}`,
				size,
				regular: (basic.readUInt32LE(32) & attributeDirectory) === 0,
			};
		},
		read(handle, bytes, offset) {
			const count = Buffer.alloc(4);
			if (!win.ReadFile(BigInt(handle), ptr(bytes.subarray(offset)), bytes.length - offset, ptr(count), null))
				fail("read");
			return count.readUInt32LE();
		},
		write(handle, bytes) {
			const written = Buffer.alloc(4);
			if (
				!win.WriteFile(BigInt(handle), ptr(bytes), bytes.length, ptr(written), null) ||
				written.readUInt32LE() !== bytes.length
			)
				fail("write");
		},
		syncFile,
		flushRenamedFileWithoutDirectorySync: syncFile,
		replace(parent, handle, _temporary, name) {
			const pathname = Buffer.from(name, "utf16le");
			const rename = Buffer.alloc(20 + pathname.length);
			rename[0] = 1;
			rename.writeBigUInt64LE(BigInt(parent), 8);
			rename.writeUInt32LE(pathname.length, 16);
			pathname.copy(rename, 20);
			set(handle, fileRenameInformation, rename);
		},
		discard(_parent, handle) {
			set(handle, fileDispositionInformation, Buffer.from([1]));
		},
		async withRetainedDirectory(root, parts, run) {
			const held = [this.root(root)];
			try {
				let parent = held[0];
				for (const part of parts) {
					const next = child(parent, part, "directory");
					if (next === null) throw Object.assign(new Error("MEMORY.md parent is absent"), { code: "ENOENT" });
					held.push(next);
					parent = next;
				}
				const fs = this;
				return await run({
					async *entries() {
						const data = Buffer.alloc(16 * 1024);
						const status = Buffer.alloc(16);
						for (;;) {
							const code =
								nt.NtQueryDirectoryFile(
									BigInt(parent),
									null,
									null,
									null,
									ptr(status),
									ptr(data),
									data.length,
									fileNamesInformation,
									0,
									null,
									0,
								) >>> 0;
							if (code === noMoreFiles || code === noSuchFile) return;
							if (code !== 0) fail("list directory", code);
							const used = Number(status.readBigUInt64LE(8));
							if (used < 12 || used > data.length) throw new Error("Invalid MEMORY.md directory data");
							for (let cursor = 0; ; ) {
								const next = data.readUInt32LE(cursor);
								const length = data.readUInt32LE(cursor + 8);
								const end = cursor + 12 + length;
								if ((length & 1) !== 0 || end > used || (next && (cursor + next < end || cursor + next + 12 > used)))
									throw new Error("Invalid MEMORY.md directory entry");
								const name = data.toString("utf16le", cursor + 12, end);
								if (name !== "." && name !== "..") yield name;
								if (!next) break;
								cursor += next;
							}
						}
					},
					async open(name) {
						const handle = child(parent, name, "inspect");
						if (handle === null) return null;
						return {
							info: async () => fs.info(handle),
							read: async (bytes, offset) => fs.read(handle, bytes, offset),
							close: async () => fs.close(handle),
						};
					},
					async unlink(name, expected, beforeUnlink) {
						const handle = child(parent, name, "retire");
						if (handle === null) throw new Error("MEMORY.md disappeared during retirement");
						try {
							if (fs.info(handle).stamp !== expected) throw new Error("MEMORY.md changed during retirement");
							beforeUnlink();
							const flags = Buffer.alloc(4);
							flags.writeUInt32LE(deletePosix);
							set(handle, fileDispositionInformationEx, flags);
						} finally {
							fs.close(handle);
						}
					},
					async sync() {},
				});
			} finally {
				for (const handle of held.reverse()) this.close(handle);
			}
		},
		close(handle) {
			if (!win.CloseHandle(BigInt(handle))) fail("close");
		},
	};
}
