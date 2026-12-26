import { expect, test } from "bun:test";
import { Command } from "commander";
import { withLogOptions } from "./shared.js";

test("log options refuse a level the daemon does not write", () => {
	const parse = (level: string) =>
		withLogOptions(new Command())
			.exitOverride()
			.configureOutput({ writeErr: () => {} })
			.parse(["--level", level], { from: "user" })
			.opts().level;

	expect(parse("warn")).toBe("warn");
	expect(() => parse("warning")).toThrow("Allowed choices are debug, info, warn, error");
});
