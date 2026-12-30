import type { HeadPublicationPlan } from "@signet/core-binding";
import { coreCall } from "@signet/core-binding";
import { redactCredentials } from "@signet/core";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	fsyncSync,
	openSync,
	readSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { constants as osConstants, type as kernel } from "node:os";
import type { WriteDb } from "../../db/owner/accessor";

import type { ProjectionFilesystem, ProjectionOpen } from "./publication-filesystem";
import { windowsProjectionFilesystem } from "./publication-windows";

const requireFfi: (id: string) => typeof import("bun:ffi") = createRequire(import.meta.url);
const directory = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;
const readable = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const newFile = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_CREAT | constants.O_EXCL;
const projectionName = "MEMORY.md";
const byteBudget = 262144;
const cstr = (name: string) => Buffer.from(`${name}\0`);

function unixProjectionFilesystem(): ProjectionFilesystem {
	const { dlopen, ptr, read } = requireFfi("bun:ffi");
	const mac = kernel() === "Darwin";
	const libc = mac
		? "/usr/lib/libSystem.B.dylib"
		: existsSync("/etc/alpine-release")
			? `/lib/ld-musl-${process.arch === "arm64" ? "aarch64" : "x86_64"}.so.1`
			: "libc.so.6";
	const library = dlopen(libc, {
		[mac ? "__error" : "__errno_location"]: { args: [], returns: "ptr" },
		openat: { args: ["i32", "cstring", "i32", "u32"], returns: "i32" },
		mkdirat: { args: ["i32", "cstring", "u32"], returns: "i32" },
		renameat: { args: ["i32", "cstring", "i32", "cstring"], returns: "i32" },
		unlinkat: { args: ["i32", "cstring", "i32"], returns: "i32" },
	});
	const errorPointer = library.symbols[mac ? "__error" : "__errno_location"];
	const errno = () => {
		const pointer = errorPointer();
		if (pointer === null) throw new Error("MEMORY.md filesystem error is unavailable");
		return read.i32(pointer, 0);
	};
	const fail = (operation: string, code: number): never => {
		throw new Error(
			`MEMORY.md ${operation} failed (${Object.entries(osConstants.errno).find(([, value]) => value === code)?.[0] ?? code})`,
		);
	};
	const flags: Record<ProjectionOpen, number> = { directory, read: readable, create: newFile };
	return {
		root: (path) => openSync(path, directory),
		open(parent, name, mode) {
			const fd = library.symbols.openat(parent, ptr(cstr(name)), flags[mode], 0o600);
			if (fd >= 0) return fd;
			const code = errno();
			return code === osConstants.errno.ENOENT ? null : fail("open", code);
		},
		mkdir(parent: number, name: string): void {
			if (library.symbols.mkdirat(parent, ptr(cstr(name)), 0o700) < 0) {
				const code = errno();
				if (code !== osConstants.errno.EEXIST) fail("mkdir", code);
			}
		},
		replace(parent, _fd, temporary, name) {
			if (library.symbols.renameat(parent, ptr(cstr(temporary)), parent, ptr(cstr(name))) < 0) fail("rename", errno());
		},
		discard(parent, _fd, temporary) {
			if (library.symbols.unlinkat(parent, ptr(cstr(temporary)), 0) < 0) {
				const code = errno();
				if (code !== osConstants.errno.ENOENT) fail("unlink", code);
			}
		},
		info(fd) {
			const data = fstatSync(fd, { bigint: true });
			return {
				stamp: `${data.dev}:${data.ino}:${data.ctimeNs}:${data.size}`,
				size: Number(data.size),
				regular: data.isFile(),
			};
		},
		read: (fd, bytes, offset) => readSync(fd, bytes, offset, bytes.length - offset, offset),
		write: (fd, bytes) => writeFileSync(fd, bytes),
		syncFile: fsyncSync,
		syncDirectory: fsyncSync,
		close: closeSync,
	};
}

let filesystem: ProjectionFilesystem | undefined;

export function writeProjection(db: WriteDb, root: string, { agentId, revision, content }: HeadPublicationPlan): void {
	const fs = (filesystem ??= kernel() === "Windows_NT" ? windowsProjectionFilesystem() : unixProjectionFilesystem());
	const held = [fs.root(realpathSync(root))];
	const names = agentId === "default" ? [] : ["agents", agentId];
	try {
		let dir = held[0];
		for (const name of names) {
			let child = fs.open(dir, name, "directory");
			if (child === null) {
				if (!content) return;
				fs.mkdir(dir, name);
				child = fs.open(dir, name, "directory");
				if (child === null) throw new Error("MEMORY.md directory disappeared");
			}
			held.push(child);
			fs.syncDirectory?.(dir);
			dir = child;
		}
		const verifyPath = () => {
			for (const [index, name] of names.entries()) {
				const current = fs.open(held[index], name, "directory");
				if (current === null) throw new Error("MEMORY.md directory disappeared");
				try {
					if (fs.info(current).stamp !== fs.info(held[index + 1]).stamp) throw new Error("MEMORY.md directory changed");
				} finally {
					fs.close(current);
				}
			}
		};
		const projection = `<!-- signet-generated-memory agent=${agentId} revision=${revision}; inspect only, use Signet for current context -->\n\n${redactCredentials(content)}\n`;
		let before: string | null = null;
		const old = fs.open(dir, projectionName, "read");
		if (old !== null) {
			try {
				const info = fs.info(old);
				if (!info.regular || info.size > byteBudget) throw new Error("Cannot establish ownership of MEMORY.md");
				before = info.stamp;
				const bytes = Buffer.alloc(info.size + 1);
				let offset = 0;
				while (offset < bytes.length) {
					const read = fs.read(old, bytes, offset);
					if (!read) break;
					offset += read;
				}
				if (offset !== info.size || before !== fs.info(old).stamp)
					throw new Error("MEMORY.md changed during inspection");
				const existing = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset));
				if (!coreCall<boolean>(db, "head.isOwnerProjection", { agentId, content: existing }))
					throw new Error("User-authored MEMORY.md preserved; remove or move it to allow generated projection");
				if (existing === projection) {
					fs.syncFile(old);
					fs.syncDirectory?.(dir);
					verifyPath();
					return;
				}
			} finally {
				fs.close(old);
			}
		}
		if (!content && before === null) return;
		const temporary = `${projectionName}.head-${randomUUID()}.tmp`;
		const fd = fs.open(dir, temporary, "create");
		if (fd === null) throw new Error("MEMORY.md temporary path disappeared");
		let renamed = false;
		try {
			fs.write(fd, Buffer.from(projection));
			fs.syncFile(fd);
			verifyPath();
			const current = fs.open(dir, projectionName, "read");
			try {
				if ((current === null ? null : fs.info(current).stamp) !== before)
					throw new Error("MEMORY.md changed during publication");
			} finally {
				if (current !== null) fs.close(current);
			}
			fs.replace(dir, fd, temporary, projectionName);
			renamed = true;
			fs.flushRenamedFileWithoutDirectorySync?.(fd);
			fs.syncDirectory?.(dir);
			verifyPath();
		} finally {
			try {
				if (!renamed) fs.discard(dir, fd, temporary);
			} finally {
				fs.close(fd);
			}
		}
	} finally {
		for (const fd of held.reverse()) fs.close(fd);
	}
}
