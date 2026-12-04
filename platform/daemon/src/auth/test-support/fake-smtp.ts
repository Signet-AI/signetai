import { createServer, type Server, type Socket } from "node:net";

export interface ReceivedEmail {
	readonly from: string;
	readonly to: readonly string[];
	readonly raw: string;
	readonly text: string;
	readonly user: string | null;
}

export interface FakeSmtpOptions {
	readonly user?: string;
	readonly pass?: string;
	readonly silent?: boolean;
	readonly authFailureEcho?: boolean;
	readonly host?: string;
}

export interface FakeSmtpServer {
	readonly port: number;
	readonly received: ReceivedEmail[];
	readonly logins: readonly { readonly user: string; readonly pass: string }[];
	readonly connections: number;
	readonly sessions: number;
	failNext(count: number, code: 451 | 550): void;
	failAfterData(count: number): void;
	holdAfterData(): { readonly reached: Promise<void>; release(): void };
	waitFor(count: number, timeoutMs?: number): Promise<readonly ReceivedEmail[]>;
	close(): Promise<void>;
}

export function decodeQuotedPrintable(value: string): string {
	return Buffer.from(
		value
			.replace(/=\r?\n/g, "")
			.replace(/=([0-9A-F]{2})/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
		"latin1",
	).toString("utf8");
}

function textPart(raw: string): string {
	const boundary = /boundary="?([^";\r\n]+)"?/.exec(raw)?.[1];
	const parts = boundary ? raw.split(`--${boundary}`) : [raw];
	const plain = parts.find((part) => /Content-Type: text\/plain/i.test(part)) ?? raw;
	const split = plain.indexOf("\r\n\r\n");
	const body = split >= 0 ? plain.slice(split + 4) : plain;
	if (/Content-Transfer-Encoding: base64/i.test(plain))
		return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
	return decodeQuotedPrintable(body);
}

export async function startFakeSmtp(options: FakeSmtpOptions = {}): Promise<FakeSmtpServer> {
	const received: ReceivedEmail[] = [];
	const logins: { user: string; pass: string }[] = [];
	const sockets = new Set<Socket>();
	let failures: { count: number; code: 451 | 550 } = { count: 0, code: 451 };
	let dataFailures = 0;
	let hold: { readonly reach: () => void; readonly released: Promise<void> } | null = null;
	let connections = 0;
	let sessions = 0;
	const server: Server = createServer((socket) => {
		connections++;
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => sockets.delete(socket));
		if (options.silent) return;
		let buffer = "";
		let data: string[] | null = null;
		let from = "";
		let to: string[] = [];
		let user: string | null = null;
		let login: "user" | "pass" | null = null;
		let loginUser = "";
		const write = (line: string) => socket.write(`${line}\r\n`);
		const authenticate = (name: string, pass: string) => {
			logins.push({ user: name, pass });
			if (options.user === undefined || (name === options.user && pass === options.pass)) {
				user = name;
				write("235 2.7.0 Authentication successful");
			} else write(`535 5.7.8 Authentication failed${options.authFailureEcho ? ` for ${name}:${pass}` : ""}`);
		};
		write("220 fake.test ESMTP ready");
		socket.on("data", (chunk) => {
			buffer += chunk.toString("latin1");
			for (;;) {
				if (data) {
					const end = buffer.indexOf("\r\n.\r\n");
					if (end < 0) return;
					data.push(buffer.slice(0, end));
					buffer = buffer.slice(end + 5);
					const raw = data.join("").replace(/^\.\./gm, ".");
					received.push({ from, to, raw, text: textPart(raw), user });
					data = null;
					if (hold) {
						const held = hold;
						hold = null;
						held.reach();
						void held.released.then(() => write("250 2.0.0 queued"));
						return;
					}
					if (dataFailures > 0) {
						dataFailures--;
						write("451 4.4.2 Connection dropped after data");
						continue;
					}
					write("250 2.0.0 queued");
					continue;
				}
				const index = buffer.indexOf("\r\n");
				if (index < 0) return;
				const line = buffer.slice(0, index);
				buffer = buffer.slice(index + 2);
				if (login === "user") {
					loginUser = Buffer.from(line, "base64").toString("utf8");
					login = "pass";
					write("334 UGFzc3dvcmQ6");
					continue;
				}
				if (login === "pass") {
					login = null;
					authenticate(loginUser, Buffer.from(line, "base64").toString("utf8"));
					continue;
				}
				const command = line.slice(0, 4).toUpperCase();
				if (command === "EHLO" || command === "HELO") {
					sessions++;
					write("250-fake.test");
					write("250-AUTH PLAIN LOGIN");
					write("250 8BITMIME");
				} else if (command === "AUTH") {
					const [, mechanism, initial] = line.split(" ");
					if (mechanism?.toUpperCase() === "PLAIN" && initial) {
						const [, name = "", pass = ""] = Buffer.from(initial, "base64").toString("utf8").split("\0");
						authenticate(name, pass);
					} else if (mechanism?.toUpperCase() === "LOGIN") {
						login = "user";
						write("334 VXNlcm5hbWU6");
					} else write("504 5.5.4 Unsupported");
				} else if (command === "MAIL") {
					if (failures.count > 0) {
						failures = { ...failures, count: failures.count - 1 };
						write(failures.code === 451 ? "451 4.3.0 Try again later" : "550 5.7.1 Sender rejected");
						continue;
					}
					from = /<([^>]*)>/.exec(line)?.[1] ?? "";
					to = [];
					write("250 2.1.0 OK");
				} else if (command === "RCPT") {
					to.push(/<([^>]*)>/.exec(line)?.[1] ?? "");
					write("250 2.1.5 OK");
				} else if (command === "DATA") {
					data = [];
					write("354 End data with <CR><LF>.<CR><LF>");
				} else if (command === "QUIT") {
					write("221 2.0.0 Bye");
					socket.end();
				} else if (command === "RSET" || command === "NOOP") write("250 2.0.0 OK");
				else write("502 5.5.2 Command not recognized");
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, options.host ?? "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Fake SMTP server did not bind");
	return {
		port: address.port,
		received,
		logins,
		get connections() {
			return connections;
		},
		get sessions() {
			return sessions;
		},
		failNext(count, code) {
			failures = { count, code };
		},
		failAfterData(count) {
			dataFailures = count;
		},
		holdAfterData() {
			let reach = () => {};
			let release = () => {};
			const reached = new Promise<void>((resolve) => {
				reach = resolve;
			});
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			hold = { reach, released };
			return { reached, release };
		},
		async waitFor(count, timeoutMs = 10_000) {
			const deadline = Date.now() + timeoutMs;
			while (received.length < count) {
				if (Date.now() > deadline) throw new Error(`Expected ${count} emails, received ${received.length}`);
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			return received;
		},
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
