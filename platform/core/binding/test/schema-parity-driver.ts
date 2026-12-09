import type { CatalogDb } from "./schema-catalog";
import type { WorkloadStep } from "./reference-workload";

export interface ParityConnection extends CatalogDb {
	close(): void;
}
interface Options {
	readonly networkFilesystem: boolean;
	readonly targetVersion?: number;
	readonly repair?: boolean;
}
interface Binding {
	migrate(path: string, options: Options): unknown;
	openConnection(path: string, options: Options): ParityConnection;
	open(
		path: string,
		options: Options,
	): {
		connection(): ParityConnection;
		call<T>(op: string, payload: unknown, requestId?: string): T;
		close(): void;
	};
}

export interface ParityDriver {
	readonly name: string;
	migrate(path: string): void;
	openRaw(path: string): ParityConnection;
	workload(path: string, steps: readonly WorkloadStep[]): void;
}

const OPTIONS = { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z", targetVersion: 196 } as const;

export async function loadDriver(): Promise<ParityDriver> {
	if (process.env.SIGNET_SCHEMA_PARITY_ADAPTER === "typescript") {
		const referenceModule = "./typescript-reference-adapter";
		const reference: {
			migrate(path: string, options: Options): void;
			openReference(path: string): ParityConnection;
			applyReferenceStep(db: CatalogDb, step: WorkloadStep): void;
		} = await import(referenceModule);
		return {
			name: "TypeScript reference mechanics (not Rust parity)",
			migrate: (path) => reference.migrate(path, OPTIONS),
			openRaw: reference.openReference,
			workload: (path, steps) => {
				const db = reference.openReference(path);
				try {
					for (const step of steps) reference.applyReferenceStep(db, step);
				} finally {
					db.close();
				}
			},
		};
	}
	if (process.env.SIGNET_SCHEMA_PARITY_ADAPTER) throw new Error("Unsupported schema parity adapter");
	const packageName = "@signet/core-binding";
	const binding: Binding = await import(packageName);
	return {
		name: "Rust core binding",
		migrate: (path) => {
			binding.migrate(path, OPTIONS);
		},
		openRaw: (path) =>
			binding.openConnection(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z", repair: true }),
		workload: (path, steps) => {
			const handle = binding.open(path, OPTIONS);
			try {
				for (const [index, step] of steps.entries()) {
					if (step.op === "exec") {
						handle.connection().exec(step.sql);
						continue;
					}
					if (step.op === "compartments.repairFtsAdmission" || step.op === "compartments.repairVectorAdmission") {
						let ready = false;
						for (let batch = 0; batch < 64; batch++) {
							const result = handle.call<{ readonly phase: string }>(
								step.op,
								step,
								`schema-workload-${index}-${batch}`,
							);
							if (result.phase === "ready") {
								ready = true;
								break;
							}
							if (result.phase === "busy" || result.phase === "unavailable")
								throw new Error(`${step.op}: ${result.phase}`);
						}
						if (!ready) throw new Error(`${step.op}: exceeded 64 batches`);
					} else {
						handle.call(step.op, step, `schema-workload-${index}`);
					}
				}
			} finally {
				handle.close();
			}
		},
	};
}
