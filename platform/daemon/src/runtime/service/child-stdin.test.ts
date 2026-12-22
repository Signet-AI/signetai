import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { endStdin } from "./child-stdin";

const unread = "x".repeat(4 * 1024 * 1024);

test("a child that exits without reading its input reports only its exit", async () => {
	const child = spawn(process.execPath, ["-e", "process.exit(3)"]);
	const errors: Error[] = [];
	child.on("error", (error) => errors.push(error));
	const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
	endStdin(child, unread);
	expect(await closed).toBe(3);
	expect(errors).toEqual([]);
});

test("any other input failure stops the child and reaches its error handler", async () => {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
	const failed = new Promise<Error>((resolve) => child.on("error", resolve));
	const closed = new Promise<string | null>((resolve) => child.on("close", (_code, signal) => resolve(signal)));
	const failure = Object.assign(new Error("input failed"), { code: "EIO" });
	try {
		endStdin(child, unread);
		child.stdin.destroy(failure);
		expect(await failed).toBe(failure);
		expect(await closed).toBe("SIGTERM");
	} finally {
		child.kill("SIGKILL");
	}
});
