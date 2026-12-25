import { beforeAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditRustDatabaseOwnership } from "./audit-database-ownership.ts";
import { checkLedger, checkRelocations, metadataSchema } from "./core-guardrails.ts";

beforeAll(async () => {
	const { inspectConnections } = await import("./audit-core-transactions.ts");
	inspectConnections([]);
}, 120_000);

function cargoFixture(owner: string, dependency: string, features: readonly string[] = []) {
	return metadataSchema.parse({
		packages: [
			{ id: owner, name: owner, manifest_path: `/fixture/platform/core/crates/${owner}/Cargo.toml` },
			{ id: dependency, name: dependency, manifest_path: `${dependency}/Cargo.toml` },
		],
		workspace_members: [owner],
		resolve: {
			nodes: [
				{ id: owner, dependencies: [dependency], features: [] },
				{ id: dependency, dependencies: [], features },
			],
		},
	});
}

test("frozen core base is the mainline anchor", async () => {
	const { frozenCoreBase } = await import("./core-guardrails.ts");
	expect(frozenCoreBase).toBe("54d5c526b");
});

test("parent write ledger rejects added sites and growth", async () => {
	const { auditParentWrites } = await import("./audit-parent-writes.ts");
	const old = [{ path: "platform/daemon/src/a.ts", call: "db.withWriteTx", step: "2.3" }];
	const source = [{ path: "platform/daemon/src/a.ts", content: "db.withWriteTx(() => {});" }];
	expect(auditParentWrites(source, old, old)).toEqual([]);
	expect(
		auditParentWrites([{ ...source[0], content: `${source[0]?.content}\ndb.withWriteTx(() => {});` }], old, old).length,
	).toBeGreaterThan(0);
	expect(auditParentWrites(source, [...old, ...old], old).length).toBeGreaterThan(0);
});

test("SQLite dependency ownership rejects a foreign workspace crate", () => {
	expect(auditRustDatabaseOwnership(cargoFixture("signet-core-sqlite", "rusqlite"))).toEqual([]);
	expect(auditRustDatabaseOwnership(cargoFixture("signet-core-napi", "rusqlite"))).toEqual([
		"signet-core-napi must reach SQLite only through signet-core-sqlite",
	]);
	expect(auditRustDatabaseOwnership(cargoFixture("signet-core", "rusqlite"))).toEqual([
		"signet-core depends on SQLite outside signet-core-sqlite",
	]);
});

test("Rust SQLite ownership follows transitive dependencies and rejects forged owners", () => {
	const data = cargoFixture("signet-core-napi", "rusqlite");
	data.packages.push({
		id: "storage",
		name: "signet-core-sqlite",
		manifest_path: "/fixture/platform/core/crates/signet-core-sqlite/Cargo.toml",
	});
	data.resolve.nodes[0]?.dependencies.splice(0, 1, "storage");
	data.resolve.nodes.push({ id: "storage", dependencies: ["rusqlite"], features: [] });
	expect(auditRustDatabaseOwnership(data)).toEqual([]);
	const foreign = cargoFixture("outside", "rusqlite");
	foreign.resolve.nodes[0]?.dependencies.splice(0, 1, "bridge");
	foreign.packages.push({ id: "bridge", name: "bridge", manifest_path: "bridge/Cargo.toml" });
	foreign.resolve.nodes.push({ id: "bridge", dependencies: ["rusqlite"], features: [] });
	expect(auditRustDatabaseOwnership(foreign)).toEqual(["outside depends on SQLite outside signet-core-sqlite"]);
	const forged = cargoFixture("signet-core-sqlite", "rusqlite");
	const owner = forged.packages[0];
	if (owner === undefined) throw new Error("Missing fixture owner");
	owner.manifest_path = "/elsewhere/Cargo.toml";
	expect(auditRustDatabaseOwnership(forged)).toEqual([
		"signet-core-sqlite depends on SQLite outside signet-core-sqlite",
	]);
});

test("exception ledgers allow removal but reject new exemptions", () => {
	const frozen = new Set(["old.ts"]);
	expect(checkLedger({}, frozen)).toEqual([]);
	expect(checkLedger({ "old.ts": "2.1" }, frozen)).toEqual([]);
	expect(checkLedger({ "new.ts": "2.1" }, frozen)).toEqual(["Exception ledger grew: new.ts"]);
});

test("connection ledger accepts only a listed relocation, once", () => {
	const frozen = new Set(["a.rs::moved", "a.rs::kept"]);
	const relocations = { "b.rs::moved": "a.rs::moved" };
	expect(checkLedger({ "b.rs::moved": "2.2", "a.rs::kept": "2.2" }, frozen)).toEqual([
		"Exception ledger grew: b.rs::moved",
	]);
	expect(checkLedger({ "b.rs::moved": "2.2", "a.rs::kept": "2.2" }, frozen, relocations)).toEqual([]);
	expect(checkLedger({ "a.rs::moved": "2.2", "b.rs::moved": "2.2", "a.rs::kept": "2.2" }, frozen, relocations)).toEqual(
		["Exception ledger grew: b.rs::moved"],
	);
	expect(
		checkLedger({ "b.rs::moved": "2.2", "c.rs::moved": "2.2" }, frozen, {
			...relocations,
			"c.rs::moved": "a.rs::moved",
		}),
	).toEqual(["Exception ledger grew: c.rs::moved"]);
	expect(checkLedger({ "b.rs::other": "2.2" }, frozen, relocations)).toEqual(["Exception ledger grew: b.rs::other"]);
});

test("a vanished frozen symbol does not license a new exemption elsewhere", () => {
	const origin = "platform/core/crates/signet-core/src/compartments.rs::assignments";
	const frozen = new Set([origin]);
	const current = { "platform/core/crates/signet-core/src/new_domain.rs::assignments": "2.2" } as const;
	expect(checkLedger(current, frozen)).toEqual([
		"Exception ledger grew: platform/core/crates/signet-core/src/new_domain.rs::assignments",
	]);
	expect(
		checkLedger(current, frozen, {
			"platform/core/crates/signet-core/src/isolation_admission.rs::assignments": origin,
		}),
	).toEqual(["Exception ledger grew: platform/core/crates/signet-core/src/new_domain.rs::assignments"]);
});

test("a relocation must carry the frozen signature to its new path", () => {
	const frozen = new Set(["a.rs::moved"]);
	const relocations = { "b.rs::moved": "a.rs::moved" };
	const original = "pub fn moved(\n    conn: &mut dyn Connection,\n) -> Result<Vec<String>> {\n    body()\n}\n";
	const sources = (files: Readonly<Record<string, string>>) => (path: string) => files[path];
	expect(
		checkRelocations(
			relocations,
			frozen,
			sources({ "a.rs": original }),
			sources({ "b.rs": "fn helper() {}\npub fn moved(conn: &mut dyn Connection) -> Result<Vec<String>> { other() }" }),
		),
	).toEqual([]);
	expect(
		checkRelocations(
			relocations,
			frozen,
			sources({ "a.rs": original }),
			sources({ "b.rs": "pub fn moved(conn: &mut dyn Connection, extra: u8) -> Result<Vec<String>> {}" }),
		),
	).toEqual(["Relocation does not preserve the signature: a.rs::moved -> b.rs::moved"]);
	expect(checkRelocations(relocations, frozen, sources({ "a.rs": original }), sources({}))).toEqual([
		"Relocation does not preserve the signature: a.rs::moved -> b.rs::moved",
	]);
	expect(checkRelocations(relocations, new Set(["a.rs::moved", "b.rs::moved"]), sources({}), sources({}))).toEqual([
		"Stale relocation: a.rs::moved -> b.rs::moved",
	]);
	expect(checkRelocations(relocations, new Set(), sources({}), sources({}))).toEqual([
		"Stale relocation: a.rs::moved -> b.rs::moved",
	]);
});

test("core language guard rejects new TS and JS outside the binding", async () => {
	const { auditCoreLanguages } = await import("./audit-core-languages.ts");
	expect(
		auditCoreLanguages(["platform/core/binding/index.ts", "platform/core/src/old.ts"], {
			"platform/core/src/old.ts": "2.2",
		}),
	).toEqual([]);
	expect(auditCoreLanguages(["platform/core/new.js"], {})).toEqual(["Non-Rust core file: platform/core/new.js"]);
});

test("network guard rejects HTTP, TLS, sockets and enabled Tokio networking", async () => {
	const { auditCoreNetwork } = await import("./audit-core-network.ts");
	for (const name of ["reqwest", "rustls", "socket2", "mio", "curl"]) {
		expect(auditCoreNetwork(cargoFixture("signet-core", name))).toEqual([
			`signet-core depends on network crate ${name}`,
		]);
	}
	expect(auditCoreNetwork(cargoFixture("signet-core-sqlite", "tokio", ["net"]))).toEqual([
		"signet-core-sqlite depends on network crate tokio",
	]);
	expect(auditCoreNetwork(cargoFixture("signet-core", "tokio", ["sync"]))).toEqual([]);
});

test("Rust test guard rejects attributes and test modules without matching strings", async () => {
	const { auditRustTests } = await import("./audit-rust-tests.ts");
	for (const source of [
		"#[test] fn sample() {}",
		"#[cfg(test)] mod sample {}",
		"mod tests {}",
		"# [ cfg ( test ) ] mod sample {}",
	])
		expect(auditRustTests("platform/core/src/lib.rs", source)).toEqual([
			"platform/core/src/lib.rs: 1 Rust test markers exceed 0",
		]);
	expect(auditRustTests("platform/core/src/lib.rs", "pub fn production() {}")).toEqual([]);
	expect(auditRustTests("platform/native/src/old.rs", "#[test] fn a() {} #[test] fn b() {}", 1)).toEqual([
		"platform/native/src/old.rs: 2 Rust test markers exceed 1",
	]);
	const { rustTestExceptions } = await import("./audit-rust-tests.ts");
	expect([...rustTestExceptions].map(([path, { markers }]) => [path, markers])).toEqual([
		["platform/core/crates/signet-core-sqlite/tests/vector_shard_plan.rs", 1],
	]);
});

test("Rust bar rejects missing unsafe prohibition and local overrides", async () => {
	const { auditRustBar } = await import("./audit-core-rust-bar.ts");
	expect(auditRustBar("signet-core", "#![forbid(unsafe_code)]", "[lints]\nworkspace = true")).toEqual([]);
	expect(auditRustBar("new-core", "pub fn call() {}", "[lints]\nworkspace = true")).toEqual([
		"new-core lacks #![forbid(unsafe_code)]",
	]);
	expect(auditRustBar("new-core", "#![forbid(unsafe_code)]", '[lints.rust]\nunsafe_code = "allow"')).toEqual([
		"new-core must inherit workspace lints without an unsafe override",
	]);
	expect(auditRustBar("signet-core-ffi", "", "")).toEqual([]);
});

test("operations cannot expose a raw connection or alias it", async () => {
	const { auditCoreTransactions } = await import("./audit-core-transactions.ts");
	const path = "platform/core/crates/signet-core/src/operation.rs";
	const executor = "platform/core/crates/signet-core/src/executor.rs";
	expect(auditCoreTransactions(executor, "pub struct Tx { pub conn: Box<dyn Connection> }", {})).toEqual([
		`${executor}: Connection aliases or fields bypass the Tx boundary`,
	]);
	expect(auditCoreTransactions(executor, "pub fn raw(tx: &mut Tx<'_>) -> &mut dyn Connection { todo!() }", {})).toEqual(
		[`${executor}::raw exposes Connection instead of the executor Tx`],
	);
	expect(auditCoreTransactions(path, "pub fn apply(value: [u8; {0}], conn: &mut dyn Connection) {}", {})).toEqual([
		`${path}::apply exposes Connection instead of the executor Tx`,
	]);
	expect(auditCoreTransactions(path, "pub struct Operation { conn: Box<dyn Connection> }", {})).toEqual([
		`${path}: Connection aliases or fields bypass the Tx boundary`,
	]);
	expect(auditCoreTransactions(path, "pub fn apply(tx: &mut Tx<'_>) -> Result<()> { Ok(()) }", {})).toEqual([]);
	expect(auditCoreTransactions(path, "pub fn apply(conn: &mut dyn Connection) -> Result<()> { Ok(()) }", {})).toEqual([
		`${path}::apply exposes Connection instead of the executor Tx`,
	]);
	expect(auditCoreTransactions(path, "use crate::Connection as Db; pub fn apply(db: &mut dyn Db) {}", {})).toEqual([
		`${path}: Connection aliases or fields bypass the Tx boundary`,
	]);
	expect(auditCoreTransactions(path, "type Db = Box<dyn Connection>;", {})).toEqual([
		`${path}: Connection aliases or fields bypass the Tx boundary`,
	]);
});

test("generated mutating requests require a nonoptional request id", async () => {
	const { auditRequestIds, auditSchemaRequestIds, checkGeneratedFiles } = await import("./check-core-types.ts");
	const read = 'export type QueueRequest = { op: "queue.next_runnable", now: number }';
	expect(auditRequestIds(read)).toEqual([]);
	for (const field of ["", "requestId?: string,", "requestId: string | null,", "requestId: number,"])
		expect(auditRequestIds(`export type WriteRequest = { op: "memory.write", ${field} now: number }`)).toEqual([
			"memory.write: mutating request requires requestId: string",
		]);
	expect(auditRequestIds('export type WriteRequest = { op: "memory.write", requestId: string }')).toEqual([]);
	expect(checkGeneratedFiles("old", "new", "index.ts")).toEqual(["Generated core type drift: index.ts"]);
	expect(checkGeneratedFiles("same", "same", "index.ts")).toEqual([]);
	expect(
		auditSchemaRequestIds({
			schemas: {
				WriteRequest: {
					properties: {
						op: { const: "memory.write" },
						requestId: { type: "string" },
						projection: { type: ["string", "null"] },
						input: true,
						disabled: false,
					},
					required: ["op", "requestId"],
				},
			},
		}),
	).toEqual([]);
	expect(
		auditSchemaRequestIds({
			schemas: {
				WriteRequest: {
					properties: {
						op: { const: "memory.write" },
						requestId: { type: "string" },
						projection: { type: ["string", "null"] },
						input: true,
						disabled: false,
					},
					required: ["op"],
				},
			},
		}),
	).toEqual(["memory.write: mutating schema requires requestId: string"]);
	for (const requestId of [true, false])
		expect(
			auditSchemaRequestIds({
				schemas: {
					WriteRequest: {
						properties: { op: { const: "memory.write" }, requestId, input: true },
						required: ["op", "requestId"],
					},
				},
			}),
		).toEqual(["memory.write: mutating schema requires requestId: string"]);
});

test("required CI rejects a missing Rust gate and a skipped dependency", async () => {
	const { auditCoreCi } = await import("./check-core-ci.ts");
	const { auditRequiredJobs, requiredJobs } = await import("./check-required-jobs.ts");
	const names = ["pr-baseline", "core-rust", "core-asan", "core-ordering"];
	const sources = Object.fromEntries(
		await Promise.all(
			names.map(async (name) => [
				name,
				await Bun.file(new URL(`../.github/workflows/${name}.yml`, import.meta.url)).text(),
			]),
		),
	);
	expect(auditCoreCi(sources)).toEqual([]);
	expect(
		auditCoreCi({
			...sources,
			"core-rust": (sources["core-rust"] ?? "").replace("bun scripts/check-core-header.ts", "echo removed"),
		}),
	).toContain("core-rust omits gate bun scripts/check-core-header.ts");
	for (const gate of [
		"-p signet-core-ffi",
		"SIGNET_CORE_FFI_PATH",
		"platform/core/binding/connection.test.ts",
		"build --release",
		"--shard=${{ matrix.shard }}/${{ strategy.job-total }}",
	]) {
		expect(auditCoreCi({ ...sources, "core-asan": (sources["core-asan"] ?? "").replace(gate, "removed") })).toContain(
			`core-asan omits gate ${gate}`,
		);
	}
	const successful = Object.fromEntries(requiredJobs.map((name) => [name, { result: "success" }]));
	expect(auditRequiredJobs(successful)).toEqual([]);
	for (const result of ["skipped", "failure", "cancelled"])
		expect(auditRequiredJobs({ ...successful, "core-asan": { result } })).toEqual([
			"Required job did not succeed: core-asan",
		]);
});

test("committed ledger reductions cannot be restored on a later branch", () => {
	const directory = mkdtempSync(join(tmpdir(), "core-ledger-"));
	try {
		const scripts = join(directory, "scripts");
		mkdirSync(scripts);
		copyFileSync(join(import.meta.dir, "core-guardrails.ts"), join(scripts, "core-guardrails.ts"));
		symlinkSync(join(import.meta.dir, "../node_modules"), join(directory, "node_modules"), "dir");
		writeFileSync(
			join(scripts, "entry.ts"),
			'import { readLedger, allowedLedgerEntries } from "./core-guardrails.ts"; readLedger("ledger.json"); allowedLedgerEntries("ledger.json", () => { throw new Error("unreachable bootstrap commit"); });',
		);
		const git = (...args: readonly string[]) => {
			const result = Bun.spawnSync({
				cmd: [
					"git",
					"-c",
					"core.hooksPath=/dev/null",
					"-c",
					"user.name=Fixture",
					"-c",
					"user.email=fixture@example.invalid",
					...args,
				],
				cwd: directory,
				stdout: "pipe",
				stderr: "pipe",
			});
			if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
		};
		const commit = () => {
			git("add", "scripts");
			git("commit", "-qm", "fixture");
		};
		const run = () =>
			Bun.spawnSync({
				cmd: [process.execPath, "scripts/entry.ts"],
				cwd: directory,
				env: { ...process.env, BASE_SHA: undefined },
				stdout: "pipe",
				stderr: "pipe",
			});
		git("init", "-q");
		writeFileSync(join(scripts, "ledger.json"), '{"old.ts":"2.1"}');
		commit();
		git("update-ref", "refs/remotes/origin/main", "HEAD");
		expect(run().exitCode).toBe(0);
		writeFileSync(join(scripts, "ledger.json"), "{}");
		commit();
		expect(run().exitCode).toBe(0);
		git("update-ref", "refs/remotes/origin/main", "HEAD");
		writeFileSync(join(scripts, "ledger.json"), '{"old.ts":"2.1"}');
		commit();
		const grown = run();
		expect(grown.exitCode).toBe(1);
		expect(new TextDecoder().decode(grown.stderr)).toContain("Exception ledger grew: old.ts");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("ASan reports fail even when an expected worker crash hides its exit", async () => {
	const { auditAsanReports } = await import("./check-asan-reports.ts");
	expect(auditAsanReports(["unrelated.log"])).toEqual([]);
	expect(auditAsanReports(["signet-core-asan.123"])).toEqual(["AddressSanitizer report: signet-core-asan.123"]);
});
