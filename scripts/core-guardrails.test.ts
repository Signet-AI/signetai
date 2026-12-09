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

test("operations cannot expose a raw connection or alias it", async () => {
	const { auditCoreTransactions } = await import("./audit-core-transactions.ts");
	const path = "platform/core/crates/signet-core/src/operation.rs";
	expect(auditCoreTransactions(path, "pub fn apply(tx: &mut Tx<'_>) -> Result<()> { Ok(()) }", {})).toEqual([]);
	expect(auditCoreTransactions(path, "pub fn apply(conn: &mut dyn Connection) -> Result<()> { Ok(()) }", {})).toEqual([`${path}::apply exposes Connection instead of the executor Tx`]);
	expect(auditCoreTransactions(path, "use crate::Connection as Db; pub fn apply(db: &mut dyn Db) {}", {})).toEqual([`${path}: Connection aliases bypass the Tx boundary`]);
	expect(auditCoreTransactions(path, "type Db = Box<dyn Connection>;", {})).toEqual([`${path}: Connection aliases bypass the Tx boundary`]);
});

test("generated mutating requests require a nonoptional request id", async () => {
	const { auditRequestIds, checkGeneratedFiles } = await import("./check-core-types.ts");
	const read = 'export type QueueRequest = { op: "queue.next_runnable", now: number }';
	expect(auditRequestIds(read)).toEqual([]);
	for (const field of ["", "requestId?: string,", "requestId: string | null,", "requestId: number,"])
		expect(auditRequestIds(`export type WriteRequest = { op: "memory.write", ${field} now: number }`)).toEqual(["memory.write: mutating request requires requestId: string"]);
	expect(auditRequestIds('export type WriteRequest = { op: "memory.write", requestId: string }')).toEqual([]);
	expect(checkGeneratedFiles("old", "new", "index.ts")).toEqual(["Generated core type drift: index.ts"]);
	expect(checkGeneratedFiles("same", "same", "index.ts")).toEqual([]);
});

test("required CI rejects a missing Rust gate and a skipped dependency", async () => {
	const { auditCoreCi } = await import("./check-core-ci.ts");
	const { auditRequiredJobs, requiredJobs } = await import("./check-required-jobs.ts");
	const names = ["pr-baseline", "core-rust", "core-asan", "core-ordering"];
	const sources = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await Bun.file(new URL(`../.github/workflows/${name}.yml`, import.meta.url)).text()])));
	expect(auditCoreCi(sources)).toEqual([]);
	expect(auditCoreCi({ ...sources, "core-rust": (sources["core-rust"] ?? "").replace("bun scripts/check-core-header.ts", "echo removed") })).toContain("core-rust omits gate bun scripts/check-core-header.ts");
	const successful = Object.fromEntries(requiredJobs.map((name) => [name, { result: "success" }]));
	expect(auditRequiredJobs(successful)).toEqual([]);
	for (const result of ["skipped", "failure", "cancelled"])
		expect(auditRequiredJobs({ ...successful, "core-asan": { result } })).toEqual(["Required job did not succeed: core-asan"]);
});
