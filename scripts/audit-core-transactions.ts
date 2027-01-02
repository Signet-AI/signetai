import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
	allowedLedgerEntries,
	checkLedger,
	checkRelocations,
	command,
	finish,
	historicalContent,
	ledgerSchema,
	readLedger,
	relocationSchema,
	root,
	type Ledger,
} from "./core-guardrails.ts";

const inspectionSchema = z.array(
	z.object({ path: z.string(), signatures: z.array(z.string()), escapes: z.array(z.string()) }),
);
type Inspection = z.infer<typeof inspectionSchema>[number];
interface Source {
	readonly path: string;
	readonly content: string;
}

function infrastructure(path: string): boolean {
	return path.includes("/migrations/") || /\/(?:storage|compartment_cache|ordering)\.rs$/.test(path);
}

export function inspectConnections(sources: readonly Source[]): readonly Inspection[] {
	return inspectionSchema.parse(
		JSON.parse(
			command(
				["cargo", "run", "--locked", "--quiet", "-p", "signet-core-types", "--example", "connections"],
				join(root, "platform/core"),
				JSON.stringify(sources),
			),
		),
	);
}

export function auditCoreTransactions(path: string, source: string, ledger: Ledger): readonly string[] {
	if (infrastructure(path)) return [];
	return inspectConnections([{ path, content: source }]).flatMap((inspection) => auditInspection(inspection, ledger));
}

function auditInspection(inspection: Inspection, ledger: Ledger): readonly string[] {
	const executor = inspection.path.endsWith("/executor.rs");
	const escaped = executor
		? inspection.escapes.filter((exposure) => exposure !== "connection field")
		: inspection.escapes;
	return [
		...inspection.signatures
			.filter(
				(name) =>
					!(
						executor &&
						[
							"transaction",
							"run_write",
							"run_authorized_write",
							"run_permitted_write",
							"run_read",
							"on_connection",
						].includes(name)
					),
			)
			.map((name) => `${inspection.path}::${name}`)
			.filter((name) => ledger[name] === undefined)
			.map((name) => `${name} exposes Connection instead of the executor Tx`),
		...escaped.map(() => `${inspection.path}: Connection aliases or fields bypass the Tx boundary`),
	];
}

if (import.meta.main) {
	const prefix = "platform/core/crates/signet-core/src";
	const relocations = relocationSchema.parse(
		JSON.parse(readFileSync(resolve(root, "scripts/core-connection-relocations.json"), "utf8")),
	);
	const ledger = readLedger("core-connection-ledger.json", relocations);
	const frozen = allowedLedgerEntries(
		"core-connection-ledger.json",
		() =>
			new Set(
				Object.keys(
					ledgerSchema.parse(JSON.parse(readFileSync(resolve(root, "scripts/core-connection-seed.json"), "utf8"))),
				),
			),
	);
	const paths = command([
		"git",
		"ls-files",
		"--cached",
		"--others",
		"--exclude-standard",
		`${prefix}/**/*.rs`,
		`${prefix}/*.rs`,
	])
		.trim()
		.split("\n")
		.filter((path) => path.length > 0 && !infrastructure(path));
	const inspections = inspectConnections(
		paths.map((path) => ({ path, content: readFileSync(resolve(root, path), "utf8") })),
	);
	const currentNames = new Set(
		inspections.flatMap((inspection) => inspection.signatures.map((name) => `${inspection.path}::${name}`)),
	);
	finish([
		...checkLedger(ledger, frozen, relocations),
		...checkRelocations(relocations, frozen, historicalContent, (path) => readFileSync(resolve(root, path), "utf8")),
		...Object.keys(ledger)
			.filter((name) => !currentNames.has(name))
			.map((name) => `Stale connection exception: ${name}`),
		...inspections.flatMap((inspection) => auditInspection(inspection, ledger)),
	]);
}
