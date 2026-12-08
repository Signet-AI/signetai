import { expect, test } from "bun:test";
import { listenPortLabel } from "./network";

test("shows the port the daemon reports it listens on", () => {
	expect(listenPortLabel(3871)).toBe("3871");
});

test("never shows the default port when the daemon did not report one", () => {
	for (const port of [undefined, null, "3850", 0]) expect(listenPortLabel(port)).toBe("Unavailable");
});
