import { expect, test } from "bun:test";
import { auditRustDatabaseOwnership } from "./audit-database-ownership.ts";
import { checkLedger, metadataSchema } from "./core-guardrails.ts";

function cargoFixture(owner: string, dependency: string, features: readonly string[] = []) {
	return metadataSchema.parse({
		packages: [
			{ id: owner, name: owner, manifest_path: `${owner}/Cargo.toml` },
			{ id: dependency, name: dependency, manifest_path: `${dependency}/Cargo.toml` },
		],
		workspace_members: [owner],
		resolve: { nodes: [
			{ id: owner, dependencies: [dependency], features: [] },
			{ id: dependency, dependencies: [], features },
		] },
	});
}

test("SQLite dependency ownership rejects a foreign workspace crate", () => {
	expect(auditRustDatabaseOwnership(cargoFixture("signet-core-sqlite", "rusqlite"))).toEqual([]);
	expect(auditRustDatabaseOwnership(cargoFixture("signet-core", "rusqlite"))).toEqual([
		"signet-core depends on SQLite outside signet-core-sqlite",
	]);
});

test("exception ledgers allow removal but reject new exemptions", () => {
	const frozen = new Set(["old.ts"]);
	expect(checkLedger({}, frozen)).toEqual([]);
	expect(checkLedger({ "old.ts": "2.1" }, frozen)).toEqual([]);
	expect(checkLedger({ "new.ts": "2.1" }, frozen)).toEqual(["Exception ledger grew: new.ts"]);
});

test("core language guard rejects new TS and JS outside the binding", async () => {
	const { auditCoreLanguages } = await import("./audit-core-languages.ts");
	expect(auditCoreLanguages(["platform/core/binding/index.ts", "platform/core/src/old.ts"], { "platform/core/src/old.ts": "2.2" })).toEqual([]);
	expect(auditCoreLanguages(["platform/core/new.js"], {})).toEqual(["Non-Rust core file: platform/core/new.js"]);
});

test("network guard rejects HTTP, TLS, sockets and enabled Tokio networking", async () => {
	const { auditCoreNetwork } = await import("./audit-core-network.ts");
	for (const name of ["reqwest", "rustls", "socket2", "mio", "curl"]) {
		expect(auditCoreNetwork(cargoFixture("signet-core", name))).toEqual([`signet-core depends on network crate ${name}`]);
	}
	expect(auditCoreNetwork(cargoFixture("signet-core-sqlite", "tokio", ["net"]))).toEqual(["signet-core-sqlite depends on network crate tokio"]);
	expect(auditCoreNetwork(cargoFixture("signet-core", "tokio", ["sync"]))).toEqual([]);
});

test("Rust test guard rejects attributes and test modules without matching strings", async () => {
	const { auditRustTests } = await import("./audit-rust-tests.ts");
	for (const source of ["#[test] fn sample() {}", "#[cfg(test)] mod sample {}", "mod tests {}", "# [ cfg ( test ) ] mod sample {}"])
		expect(auditRustTests("platform/core/src/lib.rs", source)).toEqual(["platform/core/src/lib.rs: 1 Rust test markers exceed 0"]);
	expect(auditRustTests("platform/core/src/lib.rs", "pub fn production() {}" )).toEqual([]);
	expect(auditRustTests("platform/native/src/old.rs", "#[test] fn a() {} #[test] fn b() {}", 1)).toEqual(["platform/native/src/old.rs: 2 Rust test markers exceed 1"]);
});

test("Rust bar rejects missing unsafe prohibition and local overrides", async () => {
	const { auditRustBar } = await import("./audit-core-rust-bar.ts");
	expect(auditRustBar("signet-core", "#![forbid(unsafe_code)]", "[lints]\nworkspace = true")).toEqual([]);
	expect(auditRustBar("new-core", "pub fn call() {}", "[lints]\nworkspace = true")).toEqual(["new-core lacks #![forbid(unsafe_code)]"]);
	expect(auditRustBar("new-core", "#![forbid(unsafe_code)]", '[lints.rust]\nunsafe_code = "allow"')).toEqual(["new-core must inherit workspace lints without an unsafe override"]);
	expect(auditRustBar("signet-core-ffi", "", "")).toEqual([]);
});
