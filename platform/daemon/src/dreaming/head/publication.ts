import type { HeadPublicationPlan } from "@signet/core-binding";
import { coreCall } from "@signet/core-binding";
import { redactCredentials } from "@signet/core";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { constants as osConstants } from "node:os";
import type { WriteDb } from "../../db/owner/accessor";

const requireFfi: (id: string) => typeof import("bun:ffi") = createRequire(import.meta.url);
const directory = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;
const readable = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const newFile = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_CREAT | constants.O_EXCL;
const projectionName = "MEMORY.md";
const byteBudget = 262144;
const cstr = (name: string) => Buffer.from(`${name}\0`);

function loadFilesystem() {
	const { dlopen, ptr, read } = requireFfi("bun:ffi");
	const mac = process.platform === "darwin";
	const library = dlopen(mac ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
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
	return {
		open(parent: number, name: string, flags: number): number | null {
			const fd = library.symbols.openat(parent, ptr(cstr(name)), flags, 0o600);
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
		replace(parent: number, temporary: string): void {
			if (library.symbols.renameat(parent, ptr(cstr(temporary)), parent, ptr(cstr(projectionName))) < 0)
				fail("rename", errno());
		},
		remove(parent: number, temporary: string): void {
			if (library.symbols.unlinkat(parent, ptr(cstr(temporary)), 0) < 0) {
				const code = errno();
				if (code !== osConstants.errno.ENOENT) fail("unlink", code);
			}
		},
	};
}

let filesystem: ReturnType<typeof loadFilesystem> | undefined;

function stamp(fd: number): string {
	const data = fstatSync(fd, { bigint: true });
	return `${data.dev}:${data.ino}:${data.ctimeNs}:${data.size}`;
}

export function writeProjection(db: WriteDb, root: string, { agentId, revision, content }: HeadPublicationPlan): void {
	if (!["linux", "darwin"].includes(process.platform) || !constants.O_NOFOLLOW || !constants.O_DIRECTORY)
		throw new Error("No-follow MEMORY.md publication is unavailable on this platform");
	const fs = (filesystem ??= loadFilesystem());
	const held = [openSync(root, directory)];
	const names = agentId === "default" ? [] : ["agents", agentId];
	try {
		let dir = held[0];
		for (const name of names) {
			let child = fs.open(dir, name, directory);
			if (child === null) {
				if (!content) return;
				fs.mkdir(dir, name);
				child = fs.open(dir, name, directory);
				if (child === null) throw new Error("MEMORY.md directory disappeared");
			}
			held.push(child);
			fsyncSync(dir);
			dir = child;
		}
		const verifyPath = () => {
			for (const [index, name] of names.entries()) {
				const current = fs.open(held[index], name, directory);
				if (current === null) throw new Error("MEMORY.md directory disappeared");
				try {
					if (stamp(current) !== stamp(held[index + 1])) throw new Error("MEMORY.md directory changed");
				} finally {
					closeSync(current);
				}
			}
		};
		const projection = `<!-- signet-generated-memory agent=${agentId} revision=${revision}; inspect only, use Signet for current context -->\n\n${redactCredentials(content)}\n`;
		let before: string | null = null;
		const old = fs.open(dir, projectionName, readable);
		if (old !== null) {
			try {
				const info = fstatSync(old);
				if (!info.isFile() || info.size > byteBudget) throw new Error("Cannot establish ownership of MEMORY.md");
				before = stamp(old);
				const bytes = Buffer.alloc(info.size + 1);
				let offset = 0;
				while (offset < bytes.length) {
					const read = readSync(old, bytes, offset, bytes.length - offset, offset);
					if (!read) break;
					offset += read;
				}
				if (offset !== info.size || before !== stamp(old)) throw new Error("MEMORY.md changed during inspection");
				const existing = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset));
				if (
					coreCall<string>(db, "head.isOwnerProjection", { agentId, content: existing, retirement: true }) !== "owned"
				)
					throw new Error("User-authored MEMORY.md preserved; remove or move it to allow generated projection");
				if (existing === projection) {
					fsyncSync(old);
					fsyncSync(dir);
					verifyPath();
					return;
				}
			} finally {
				closeSync(old);
			}
		}
		if (!content && before === null) return;
		const temporary = `${projectionName}.head-${randomUUID()}.tmp`;
		const fd = fs.open(dir, temporary, newFile);
		if (fd === null) throw new Error("MEMORY.md temporary path disappeared");
		try {
			writeFileSync(fd, projection, "utf8");
			fsyncSync(fd);
			verifyPath();
			const current = fs.open(dir, projectionName, readable);
			try {
				if ((current === null ? null : stamp(current)) !== before)
					throw new Error("MEMORY.md changed during publication");
			} finally {
				if (current !== null) closeSync(current);
			}
			fs.replace(dir, temporary);
			fsyncSync(dir);
			verifyPath();
		} finally {
			closeSync(fd);
			fs.remove(dir, temporary);
		}
	} finally {
		for (const fd of held.reverse()) closeSync(fd);
	}
}
