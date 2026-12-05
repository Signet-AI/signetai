import { expect, test } from "bun:test";
import { suggestUsername, usernameProblem } from "./username";

test("a username suggestion from an OS account or name always passes the sign-in rule", () => {
	expect(suggestUsername("Nicholai")).toBe("nicholai");
	expect(suggestUsername("Nicholai Vogel")).toBe("nicholai-vogel");
	expect(suggestUsername("j.doe_admin")).toBe("j.doe-admin");
	expect(suggestUsername("Zoë")).toBe("zoe");
	expect(suggestUsername("--")).toBe("admin");
	expect(suggestUsername(undefined)).toBe("admin");
	for (const raw of ["Nicholai Vogel", "j.doe_admin", "Zoë", "a".repeat(200)])
		expect(usernameProblem(suggestUsername(raw))).toBeNull();
});

test("username problems name the exact rule that failed", () => {
	expect(usernameProblem("")).toBe("Enter a username.");
	expect(usernameProblem("Nicholai")).toBe("Use lowercase letters only.");
	expect(usernameProblem("first last")).toBe("Usernames can't contain spaces.");
	expect(usernameProblem("admin_1")).toContain("lowercase letters, numbers, dots or dashes");
	expect(usernameProblem("nicholai.exe")).toBeNull();
});
