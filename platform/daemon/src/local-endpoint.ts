import { AsyncLocalStorage } from "node:async_hooks";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { userInfo } from "node:os";
import { dirname } from "node:path";
import { closeSignetHttpServer, createSignetHttpServer, type SignetHttpServerOptions } from "./http-server";
import { loadPeerUidResolver, type PeerUidResolver, socketDescriptor } from "./local-peer";

export interface LocalTransportIdentity {
	readonly uid: number;
	readonly username: string;
}
const authority = new AsyncLocalStorage<LocalTransportIdentity>();
export function localTransportIdentity(): LocalTransportIdentity | undefined {
	return authority.getStore();
}
export type LocalEndpointStatus =
	| { readonly status: "available"; readonly path: string }
	| { readonly status: "unavailable"; readonly reason: string };
let status: LocalEndpointStatus = { status: "unavailable", reason: "not bound" };
export function localEndpointStatus(): LocalEndpointStatus {
	return status;
}

async function stale(path: string): Promise<void> {
	let before: Awaited<ReturnType<typeof lstat>>;
	try {
		before = await lstat(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
		throw error;
	}
	if (!before.isSocket() || before.uid !== process.getuid?.()) throw new Error("Unsafe local socket ownership or type");
	await new Promise<void>((resolve, reject) => {
		const probe = createConnection(path);
		probe.setTimeout(1000, () => {
			probe.destroy();
			reject(new Error("Local socket probe timed out"));
		});
		probe.once("connect", () => {
			probe.destroy();
			reject(new Error("Local socket is already listening"));
		});
		probe.once("error", (error) => {
			probe.destroy();
			if ("code" in error && error.code === "ECONNREFUSED") resolve();
			else reject(error);
		});
	});
	const after = await lstat(path);
	if (before.ino !== after.ino || before.dev !== after.dev || !after.isSocket() || after.uid !== process.getuid?.())
		throw new Error("Local socket changed during stale check");
	await unlink(path);
}

const PROXY_HEADER = /^(?:forwarded|x-forwarded-.+|x-real-ip|tailscale-.+)$/i;
function refusal(reason: string, error: string): Response {
	return Response.json({ error, reason }, { status: 403 });
}
function proxied(request: Request): boolean {
	for (const name of request.headers.keys()) if (PROXY_HEADER.test(name)) return true;
	return false;
}
function refusePeer(socket: Socket): void {
	const body = JSON.stringify({ error: "Local socket peer is not the daemon user", reason: "local_peer_refused" });
	socket.end(
		`HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
	);
}
export interface LocalEndpointOptions {
	readonly peerUid?: PeerUidResolver;
}

export async function bindLocalEndpoint(
	path: string,
	fetch: SignetHttpServerOptions["fetch"],
	options: LocalEndpointOptions = {},
) {
	if (process.platform === "win32" || !process.getuid) {
		status = { status: "unavailable", reason: "Current-user-only Windows pipe DACL is not supported" };
		throw new Error(status.reason);
	}
	if (Buffer.byteLength(path) >= (process.platform === "darwin" ? 104 : 108))
		throw new Error("Local socket path exceeds sun_path limit");
	const directory = dirname(path);
	const parent = await lstat(dirname(directory));
	if (
		!parent.isDirectory() ||
		parent.isSymbolicLink() ||
		(parent.uid !== process.getuid() && !(parent.uid === 0 && (parent.mode & 0o1000) !== 0)) ||
		((parent.mode & 0o022) !== 0 && !(parent.uid === 0 && (parent.mode & 0o1000) !== 0))
	)
		throw new Error("Unsafe local socket parent directory");
	try {
		await mkdir(directory, { mode: 0o700 });
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
	}
	const dir = await lstat(directory);
	if (!dir.isDirectory() || dir.isSymbolicLink() || dir.uid !== process.getuid() || (dir.mode & 0o777) !== 0o700)
		throw new Error("Unsafe local socket directory");
	const resolver = options.peerUid ?? (await loadPeerUidResolver());
	if (typeof resolver === "string") {
		status = { status: "unavailable", reason: resolver };
		throw new Error(resolver);
	}
	await stale(path);
	const identity = { uid: process.getuid(), username: userInfo().username };
	const http = createSignetHttpServer({
		fetch: (request, env) =>
			proxied(request)
				? refusal("proxied_local_socket", "Proxied requests are refused on the local socket")
				: authority.run(identity, () => fetch(request, env)),
	});
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		const fd = socketDescriptor(socket);
		if (fd === null || resolver(fd) !== identity.uid) {
			refusePeer(socket);
			return;
		}
		http.emit("connection", socket);
	});
	const closeServer = async () => {
		const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
		try {
			await closeSignetHttpServer(http);
		} finally {
			for (const socket of sockets) socket.destroy();
			await stopped;
		}
	};
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, () => {
				server.removeListener("error", reject);
				resolve();
			});
		});
		await chmod(path, 0o600);
	} catch (error) {
		await closeServer();
		throw error;
	}
	const socket = await lstat(path);
	status = { status: "available", path };
	return {
		path,
		async close() {
			status = { status: "unavailable", reason: "stopped" };
			await closeServer();
			try {
				const current = await lstat(path);
				if (
					current.ino === socket.ino &&
					current.dev === socket.dev &&
					current.isSocket() &&
					current.uid === identity.uid
				)
					await unlink(path);
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			}
		},
	};
}
export function unavailableLocalEndpoint(reason: string): void {
	status = { status: "unavailable", reason };
}
