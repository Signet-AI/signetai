import { randomInt } from "node:crypto";
import { createServer } from "node:net";

const belowEphemeralRange = { min: 20_000, max: 32_768 };

async function available(port: number): Promise<boolean> {
	return new Promise((accept) => {
		const server = createServer();
		server.once("error", () => accept(false));
		server.listen(port, "127.0.0.1", () => server.close(() => accept(true)));
	});
}

export async function reservePort(): Promise<number> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const port = randomInt(belowEphemeralRange.min, belowEphemeralRange.max);
		if (await available(port)) return port;
	}
	throw new Error("No free port below the ephemeral range");
}
