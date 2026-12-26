import "../../../tests/support/connector-safety.js";
import { expect, test } from "bun:test";
import { Command } from "commander";
import { registerBrowseCommand } from "./browse.js";

test("browse help promises a page capture, not an agent run", () => {
	const program = new Command();
	registerBrowseCommand(program);
	const browse = program.commands.find((command) => command.name() === "browse");
	const printed: string[] = [];
	browse?.configureOutput({ writeOut: (text) => printed.push(text) });
	browse?.outputHelp();

	expect(browse?.registeredArguments[0]?.description).toContain("capture");
	expect(printed.join("")).not.toContain("agent");
});
