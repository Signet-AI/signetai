import { randomInt } from "node:crypto";
import { createServer } from "node:net";

const serverPorts = { min: 20_000, max: 30_000 };
const closedPorts = { min: 30_000, max: 32_768 };
const reserved = new Set<number>();

async function available(port: number): Promise<boolean> {
	return new Promise((accept) => {
		const server = createServer();
		server.once("error", () => accept(false));
		server.listen(port, "127.0.0.1", () => server.close(() => accept(true)));
	});
}

async function reserveIn(range: { readonly min: number; readonly max: number }): Promise<number> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const port = randomInt(range.min, range.max);
		if (reserved.has(port)) continue;
		reserved.add(port);
		if (await available(port)) return port;
	}
	throw new Error("No free port below the ephemeral range");
}

export const reservePort = (): Promise<number> => reserveIn(serverPorts);

export const reserveClosedPort = (): Promise<number> => reserveIn(closedPorts);
