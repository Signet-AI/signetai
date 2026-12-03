import type { Socket } from "node:net";

export type PeerUidResolver = (fd: number) => number | null;

const LINUX_PEERCRED_ARCHES = new Set(["x64", "arm64", "arm", "ia32", "riscv64", "s390x", "loong64"]);

export function socketDescriptor(socket: Socket): number | null {
	const handle: unknown = Reflect.get(socket, "_handle");
	if (typeof handle !== "object" || handle === null) return null;
	const fd: unknown = Reflect.get(handle, "fd");
	return typeof fd === "number" && Number.isInteger(fd) && fd >= 0 ? fd : null;
}

export async function loadPeerUidResolver(): Promise<PeerUidResolver | string> {
	if (!process.versions.bun) return "Peer credential checks require the Bun runtime";
	const { dlopen, FFIType, ptr } = await import("bun:ffi");
	if (process.platform === "linux") {
		if (!LINUX_PEERCRED_ARCHES.has(process.arch)) return `SO_PEERCRED layout is unverified on ${process.arch}`;
		const libc = dlopen("libc.so.6", {
			getsockopt: {
				args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
				returns: FFIType.i32,
			},
		});
		return (fd) => {
			const credentials = new Uint32Array(3);
			const length = new Uint32Array([credentials.byteLength]);
			if (libc.symbols.getsockopt(fd, 1, 17, ptr(credentials), ptr(length)) !== 0) return null;
			return length[0] === credentials.byteLength ? (credentials[1] ?? null) : null;
		};
	}
	if (process.platform === "darwin") {
		const libc = dlopen("/usr/lib/libSystem.B.dylib", {
			getpeereid: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		});
		return (fd) => {
			const uid = new Uint32Array(1);
			const gid = new Uint32Array(1);
			return libc.symbols.getpeereid(fd, ptr(uid), ptr(gid)) === 0 ? (uid[0] ?? null) : null;
		};
	}
	return `Peer credential checks are unsupported on ${process.platform}`;
}
