import { existsSync, readSync, writeSync } from "node:fs";

const pauseFile = process.argv[2];
if (pauseFile === undefined) throw new Error("usage: slow-reader.ts <pause file>");
const buffer = Buffer.alloc(16_384);
for (;;) {
	while (existsSync(pauseFile)) Bun.sleepSync(10);
	let read: number;
	try {
		read = readSync(0, buffer);
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "EAGAIN") {
			Bun.sleepSync(5);
			continue;
		}
		throw error;
	}
	if (read === 0) break;
	let written = 0;
	while (written < read) written += writeSync(1, buffer.subarray(written, read));
}
