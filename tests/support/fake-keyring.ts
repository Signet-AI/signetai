import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface FakeKeyring {
	readonly env: Readonly<Record<"PATH" | "DBUS_SESSION_BUS_ADDRESS" | "SIGNET_KEYRING_NATIVE_MODULE_PATH", string>>;
	accounts(): Readonly<Record<string, string>>;
	lock(scope: "read" | "write"): void;
	unlock(): void;
}

export function createFakeKeyring(directory: string): FakeKeyring {
	const accounts = join(directory, "accounts");
	const locks = ["read", "write"].map((scope) => join(directory, `${scope}.locked`));
	mkdirSync(accounts, { recursive: true });
	writeFileSync(
		join(directory, "busctl"),
		"#!/bin/sh\nprintf 'org.freedesktop.DBus -\\norg.freedesktop.secrets (activatable)\\n'\n",
		{ mode: 0o700 },
	);
	const module = join(directory, "keyring.cjs");
	writeFileSync(
		module,
		`const fs = require("node:fs");
const { join } = require("node:path");
module.exports.AsyncEntry = class {
	constructor(service, account) { this.path = join(${JSON.stringify(accounts)}, account); }
	guard(scope) { if (fs.existsSync(join(${JSON.stringify(directory)}, scope + ".locked"))) throw new Error("the collection is locked"); }
	async getPassword() { this.guard("read"); return fs.existsSync(this.path) ? fs.readFileSync(this.path, "utf8") : null; }
	async setPassword(value) { this.guard("write"); fs.writeFileSync(this.path, value); }
};
`,
	);
	return {
		env: {
			PATH: `${directory}${delimiter}${process.env.PATH ?? ""}`,
			DBUS_SESSION_BUS_ADDRESS: "unix:path=/signet-test-keyring",
			SIGNET_KEYRING_NATIVE_MODULE_PATH: module,
		},
		accounts: () =>
			Object.fromEntries(readdirSync(accounts).map((name) => [name, readFileSync(join(accounts, name), "utf8")])),
		lock: (scope) => writeFileSync(join(directory, `${scope}.locked`), ""),
		unlock: () => {
			for (const path of locks) if (existsSync(path)) rmSync(path);
		},
	};
}
