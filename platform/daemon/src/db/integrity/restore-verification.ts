import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { probeDaemonHealth, spawnHidden as spawn, waitForDaemonReadiness } from "@signet/core";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { isAbsolute, join, relative, sep } from "node:path";

export interface RestoreExpectation {
	readonly files: readonly string[];
	readonly transcripts: readonly { path: string; roles: readonly string[]; provenance: readonly string[] }[];
	readonly sources: readonly { id: string; generation: string | number }[];
	readonly recall: { current: boolean; scope: string };
	readonly dreaming: { frontier: string; consumed: readonly string[] };
	readonly ontology: { history: number; evidenceLinks: number };
	readonly harness: { identity: string; skills: readonly string[] };
}

export interface RestoreVerificationInput {
	readonly root: string;
	readonly expected: RestoreExpectation;
	readonly database: { snapshotConsistent: boolean };
	readonly daemon: { ready: boolean };
	readonly observed?: Partial<Pick<RestoreExpectation, "sources" | "recall" | "dreaming" | "ontology" | "harness">>;
}

export interface RestoreFailure {
	readonly component: string;
	readonly reason: string;
}
export interface RestoreReceipt {
	readonly schema: "signet.restore.v1";
	readonly ok: boolean;
	readonly components: readonly string[];
	readonly failures: readonly RestoreFailure[];
	readonly fileDigests: Readonly<Record<string, string>>;
	readonly protection: "available" | "unavailable" | "unverified";
}
export interface RestoreVerificationResult {
	readonly ok: boolean;
	readonly failures: readonly RestoreFailure[];
	readonly receipt: RestoreReceipt;
}

function failure(component: string, reason: string): RestoreFailure {
	return { component, reason };
}
function sameJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}
function digest(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function safePath(root: string, candidate: string): string | null {
	if (!candidate || isAbsolute(candidate)) return null;
	const resolved = join(root, candidate);
	const rel = relative(root, resolved);
	if (rel === ".." || rel.startsWith(`..${sep}`)) return null;
	try {
		if (lstatSync(resolved).isSymbolicLink()) return null;
		const realRoot = realpathSync(root);
		const realResolved = realpathSync(resolved);
		const realRelative = relative(realRoot, realResolved);
		if (realRelative === ".." || realRelative.startsWith(`..${sep}`)) return null;
	} catch {
		return resolved;
	}
	return resolved;
}

export async function verifyRestore(input: RestoreVerificationInput): Promise<RestoreVerificationResult> {
	const failures: RestoreFailure[] = [];
	const components = [
		"files",
		"database",
		"daemon",
		"sources",
		"transcripts",
		"recall",
		"dreaming",
		"ontology",
		"harness",
	];
	const fileDigests: Record<string, string> = {};
	for (const file of input.expected.files) {
		const path = safePath(input.root, file);
		if (!path) {
			failures.push(failure("files", `unsafe path ${file}`));
			continue;
		}
		if (!existsSync(path)) failures.push(failure("files", `missing ${file}`));
		else {
			try {
				fileDigests[file] = digest(path);
			} catch {
				failures.push(failure("files", `unreadable ${file}`));
			}
		}
	}
	if (!input.database.snapshotConsistent) failures.push(failure("database", "snapshot is inconsistent"));
	if (!input.daemon.ready) failures.push(failure("daemon", "daemon is not ready"));
	if (!input.observed?.sources) failures.push(failure("sources", "source identity was not observed"));
	else if (!sameJson(input.observed.sources, input.expected.sources))
		failures.push(failure("sources", "source id or generation mismatch"));
	for (const transcript of input.expected.transcripts) {
		const path = safePath(input.root, transcript.path);
		if (!path) {
			failures.push(failure("transcripts", `unsafe path ${transcript.path}`));
			continue;
		}
		try {
			const rows = readFileSync(path, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			const roles = rows.map((row) => row.role);
			const provenance = rows.map((row) => row.provenance);
			const timestamps = rows.map((row) => Date.parse(String(row.timestamp)));
			if (
				!sameJson(roles, transcript.roles) ||
				!sameJson(provenance, transcript.provenance) ||
				timestamps.some((value, i) => {
					const previous = timestamps[i - 1];
					return !Number.isFinite(value) || (previous !== undefined && value < previous);
				})
			)
				failures.push(failure("transcripts", `fidelity mismatch in ${transcript.path}`));
		} catch {
			failures.push(failure("transcripts", `unreadable ${transcript.path}`));
		}
	}
	if (!input.observed?.recall) failures.push(failure("recall", "recall was not observed"));
	else if (!sameJson(input.observed.recall, input.expected.recall))
		failures.push(failure("recall", "currentness or scope mismatch"));
	if (!input.observed?.dreaming) failures.push(failure("dreaming", "dreaming frontier was not observed"));
	else if (!sameJson(input.observed.dreaming, input.expected.dreaming))
		failures.push(failure("dreaming", "frontier or consumption mismatch"));
	if (!input.observed?.ontology) failures.push(failure("ontology", "ontology provenance was not observed"));
	else if (!sameJson(input.observed.ontology, input.expected.ontology))
		failures.push(failure("ontology", "history or evidence links mismatch"));
	if (!input.observed?.harness) failures.push(failure("harness", "harness identity was not observed"));
	else if (!sameJson(input.observed.harness, input.expected.harness))
		failures.push(failure("harness", "identity or skills discovery mismatch"));
	const protection = "unverified";
	failures.push(failure("protection", "secret provider continuity is unverified"));
	failures.push(failure("evidence", "independent restore verification is not yet available"));
	const receipt: RestoreReceipt = {
		schema: "signet.restore.v1",
		ok: failures.length === 0,
		components,
		failures,
		fileDigests,
		protection,
	};
	return { ok: receipt.ok, failures, receipt };
}

export interface DisposableRestoreInput {
	readonly snapshotRoot: string;
	readonly expected: RestoreExpectation;
	readonly daemon: { readonly binary: string; readonly args?: readonly string[]; readonly env?: NodeJS.ProcessEnv };
	readonly probe: (
		root: string,
		port: number,
	) => Promise<{
		readonly database: { snapshotConsistent: boolean };
		readonly observed: RestoreVerificationInput["observed"];
	}>;
}

export interface DisposableRestoreResult extends RestoreVerificationResult {
	readonly cleaned: boolean;
	readonly workspace: string;
}

function degradedReason(body: Readonly<Record<string, unknown>>): string | null {
	if (body.status !== "degraded") return null;
	const owner = body.dbOwner;
	const initialization =
		typeof owner === "object" && owner !== null && "initialization" in owner ? owner.initialization : null;
	if (initialization === "not_started" || initialization === "running" || initialization === "migrating") return null;
	const liveness = body.dbOwnerLiveness;
	if (typeof liveness === "object" && liveness !== null && "checkedAtMs" in liveness && liveness.checkedAtMs === null)
		return null;
	const reasons: string[] = [];
	const workspace = body.workspace;
	if (typeof workspace === "object" && workspace !== null && "reasons" in workspace && Array.isArray(workspace.reasons))
		for (const reason of workspace.reasons) if (typeof reason === "string") reasons.push(reason);
	const integrity = body.databaseIntegrity;
	if (
		typeof integrity === "object" &&
		integrity !== null &&
		"state" in integrity &&
		typeof integrity.state === "string"
	)
		if (integrity.state !== "healthy" && integrity.state !== "unknown" && integrity.state !== "repaired")
			reasons.push(`database integrity ${integrity.state}`);
	if (body.db === false) reasons.push("database unavailable");
	return reasons.length > 0 ? reasons.join(", ") : "health status degraded";
}

async function waitForDaemonReady(child: ReturnType<typeof spawn>, port: number, root: string): Promise<void> {
	const origin = `http://127.0.0.1:${port}`;
	const exited = () => child.exitCode !== null || child.signalCode !== null;
	let servingSince: number | null = null;
	const probe = async () => {
		if (exited()) throw new Error("daemon exited before readiness");
		const state = await probeDaemonHealth(origin, { timeoutMs: 1000 });
		if (state.kind === "down") return state;
		const degraded = degradedReason(state.body);
		if (degraded) throw new Error(`restored daemon is degraded: ${degraded}`);
		if (state.kind !== "ready") return state;
		const workspace = state.body.workspace;
		const path = typeof workspace === "object" && workspace !== null && "path" in workspace ? workspace.path : null;
		if (state.body.status === "healthy" && state.body.db === true && path === root) return state;
		servingSince ??= Date.now();
		if (Date.now() - servingSince > 5000) throw new Error("restored daemon serves but is not healthy on its workspace");
		return { ...state, kind: "starting" as const };
	};
	const deadline = Date.now() + 5000;
	while ((await probe()).kind === "down") {
		if (Date.now() >= deadline) throw new Error("daemon did not answer its liveness check on dynamic port");
		await sleep(50);
	}
	const result = await waitForDaemonReadiness({ probe, intervalMs: 50 });
	if (result.kind !== "ready") throw new Error(`daemon did not become ready on dynamic port (${result.kind})`);
}
export async function executeDisposableRestore(input: DisposableRestoreInput): Promise<DisposableRestoreResult> {
	if (
		!isAbsolute(input.snapshotRoot) ||
		!existsSync(input.snapshotRoot) ||
		lstatSync(input.snapshotRoot).isSymbolicLink() ||
		!lstatSync(input.snapshotRoot).isDirectory()
	)
		throw new Error("restore snapshot must be an existing real directory");
	const root = mkdtempSync(join(tmpdir(), "signet-restore-run-"));
	let child: ReturnType<typeof spawn> | undefined;
	let daemonReady = false;
	let cleaned = false;
	let result: RestoreVerificationResult;
	try {
		cpSync(input.snapshotRoot, root, { recursive: true, dereference: false, force: false });
		const server = await new Promise<{ child: ReturnType<typeof spawn>; port: number }>((resolveServer, reject) => {
			const port = 30000 + Math.floor(Math.random() * 20000);
			const proc = spawn(input.daemon.binary, [...(input.daemon.args ?? [])], {
				env: {
					...(input.daemon.env ?? process.env),
					SIGNET_PATH: root,
					SIGNET_WORKSPACE: "",
					SIGNET_PORT: String(port),
					SIGNET_HOST: "127.0.0.1",
					SIGNET_BIND: "127.0.0.1",
					SIGNET_DAEMON_ENTRYPOINT: "1",
					SIGNET_RESTORE_PORT: String(port),
				},
				stdio: "ignore",
			});
			child = proc;
			void waitForDaemonReady(proc, port, root).then(() => resolveServer({ child: proc, port }), reject);
			proc.once("error", (error) => {
				reject(error);
			});
			proc.once("exit", (code, signal) => {
				if (code !== null || signal !== null) {
					reject(new Error(`daemon exited before readiness (${code ?? signal})`));
				}
			});
		});
		child = server.child;
		daemonReady = true;
		const observed = await input.probe(root, server.port);
		result = await verifyRestore({
			root,
			expected: input.expected,
			daemon: { ready: true },
			database: observed.database,
			observed: observed.observed,
		});
	} catch (error) {
		const base = await verifyRestore({
			root,
			expected: input.expected,
			daemon: { ready: daemonReady },
			database: { snapshotConsistent: false },
		});
		const component = !daemonReady
			? "daemon"
			: error instanceof Error &&
					"component" in error &&
					typeof error.component === "string" &&
					["sources", "transcripts", "recall", "dreaming", "ontology", "harness", "database"].includes(error.component)
				? error.component
				: "probe";
		const failures = [
			...base.failures.filter((entry) => entry.component !== component),
			failure(
				component,
				daemonReady
					? "restore probe failed"
					: `daemon startup failed${error instanceof Error ? `: ${error.message}` : ""}`,
			),
		];
		result = { ok: false, failures, receipt: { ...base.receipt, ok: false, failures } };
	} finally {
		if (child) {
			const exited = new Promise<boolean>((resolve) => {
				if (child?.exitCode !== null || child?.signalCode !== null) return resolve(true);
				child?.once("close", () => resolve(true));
			});
			child.kill("SIGTERM");
			let stopped = await Promise.race([exited, sleep(500).then(() => false)]);
			if (!stopped) {
				child.kill("SIGKILL");
				stopped = await Promise.race([exited, sleep(500).then(() => false)]);
			}
			if (!stopped || (child.exitCode === null && child.signalCode === null)) cleaned = false;
		}
		const childStopped = !child || child.exitCode !== null || child.signalCode !== null;
		await rm(root, { recursive: true, force: true });
		if (existsSync(root)) await rm(root, { recursive: true, force: true });
		cleaned = childStopped && !existsSync(root);
	}
	return { ...result, cleaned, workspace: "disposable" };
}

export function restoreReceiptPath(root: string): string {
	return relative(root, join(root, ".signet", "restore-receipt.json"));
}
