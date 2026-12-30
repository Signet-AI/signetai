import { setTimeout as sleep } from "node:timers/promises";
import type { SignetSourceEntry } from "@signet/core";
import { logger } from "../../runtime/logging/logger";

export type SourceIndexJobStatus = "queued" | "running" | "complete" | "paused" | "error";

export interface SourceIndexJob {
	readonly id: string;
	readonly sourceId: string;
	readonly status: SourceIndexJobStatus;
	readonly queuedAt: string;
	readonly startedAt?: string;
	readonly finishedAt?: string;
	readonly lastRunAt?: string;
	readonly scanned?: number;
	readonly total?: number;
	readonly indexed?: number;
	readonly currentPath?: string;
	readonly statusMessage?: string;
	readonly partial?: boolean;
	readonly pauseReason?: string;
	readonly resumeFrontier?: string | null;
	readonly error?: string;
}

export interface SourceIndexProgressEvent {
	readonly scanned: number;
	readonly total: number;
	readonly indexed: number;
	readonly currentPath: string;
	readonly statusMessage?: string;
}

export type SourceRunResult =
	| { readonly status: "complete"; readonly indexed: number }
	| {
			readonly status: "paused";
			readonly pauseReason: string;
			readonly resumeFrontier: string | null;
			readonly scanned: number;
			readonly indexed: number;
	  }
	| { readonly status: "error"; readonly error: string; readonly indexed?: number }
	| { readonly status: "cancelled" };

export interface SourceRunOutcome {
	readonly result: SourceRunResult;
	readonly report?: () => Promise<void>;
}

export interface SourceRun {
	readonly signal: AbortSignal;
	readonly progress: (event: SourceIndexProgressEvent) => void;
	readonly job: () => SourceIndexJob;
}

export interface SourceRunRequest {
	readonly source: SignetSourceEntry;
	readonly agentId: string;
	readonly background: boolean;
	readonly execute: (run: SourceRun) => Promise<SourceRunOutcome>;
}

export interface SourceRunHold {
	readonly settled: Promise<void>;
	readonly drained: (timeoutMs: number) => Promise<boolean>;
	readonly release: () => void;
}

export interface SourceRunHistory {
	readonly settledAt: number;
	readonly failures: number;
}

interface AdmittedRun {
	readonly request: SourceRunRequest;
	readonly settings: string;
	readonly controller: AbortController;
	job: SourceIndexJob;
	visible: boolean;
	finished: boolean;
}

interface SourceSlot {
	job?: SourceIndexJob;
	live?: AdmittedRun;
	next?: AdmittedRun;
	settled: Promise<void>;
	holds: number;
	released: Promise<void>;
	history?: SourceRunHistory;
}

export type SourceRunDelay = (ms: number, signal: AbortSignal) => Promise<void>;

export class SourceRuns {
	private readonly slots = new Map<string, SourceSlot>();
	private readonly shutdown = new AbortController();
	private sequence = 0;

	constructor(private readonly delay: SourceRunDelay = unreferencedDelay) {}

	admit(request: SourceRunRequest): SourceIndexJob | undefined {
		if (this.stopping) return undefined;
		const slot = this.slot(request.agentId, request.source.id);
		if (slot.holds > 0) return undefined;
		const settings = settingsOf(request.source);
		const current = slot.next ?? slot.live;
		if (current?.settings === settings && !current.finished && !current.controller.signal.aborted) {
			if (!request.background) show(slot, current);
			return current.job;
		}
		const run: AdmittedRun = {
			request,
			settings,
			controller: new AbortController(),
			job: {
				id: `source-index:${request.source.id}:${Date.now()}-${++this.sequence}`,
				sourceId: request.source.id,
				status: "queued",
				queuedAt: new Date().toISOString(),
			},
			visible: false,
			finished: false,
		};
		if (!request.background || slot.job === undefined || current?.visible) show(slot, run);
		if (slot.live) {
			slot.live.controller.abort();
			slot.next = run;
		} else
			slot.settled = drive(slot, run, () => this.stopping).then(() => this.prune(request.agentId, request.source.id));
		return run.job;
	}

	hold(agentId: string, sourceId: string): SourceRunHold {
		const slot = this.slot(agentId, sourceId);
		slot.holds++;
		cancel(slot);
		const settled = slot.settled;
		let released = false;
		const holding = Promise.withResolvers<void>();
		slot.released = Promise.all([slot.released, holding.promise]).then(() => undefined);
		return {
			settled,
			drained: (timeoutMs) => settledWithin(settled, timeoutMs),
			release: () => {
				if (released) return;
				released = true;
				slot.holds--;
				holding.resolve();
				this.prune(agentId, sourceId);
			},
		};
	}

	forget(agentId: string, sourceId: string): void {
		const slot = this.slots.get(slotKey(agentId, sourceId));
		if (!slot) return;
		slot.job = undefined;
		slot.history = undefined;
		this.prune(agentId, sourceId);
	}

	job(agentId: string, sourceId: string): SourceIndexJob | undefined {
		return this.slots.get(slotKey(agentId, sourceId))?.job;
	}

	history(agentId: string, sourceId: string): SourceRunHistory | undefined {
		return this.slots.get(slotKey(agentId, sourceId))?.history;
	}

	get stopping(): boolean {
		return this.shutdown.signal.aborted;
	}

	async wait(ms: number): Promise<boolean> {
		await failureOf(() => this.delay(ms, this.shutdown.signal));
		return !this.stopping;
	}

	async stop(): Promise<void> {
		this.shutdown.abort();
		const slots = [...this.slots.values()];
		for (const slot of slots) cancel(slot);
		await Promise.all(slots.flatMap((slot) => [slot.settled, slot.released]));
	}

	private prune(agentId: string, sourceId: string): void {
		const slot = this.slots.get(slotKey(agentId, sourceId));
		if (slot && slot.holds === 0 && !slot.live && !slot.job && !slot.history)
			this.slots.delete(slotKey(agentId, sourceId));
	}

	private slot(agentId: string, sourceId: string): SourceSlot {
		const key = slotKey(agentId, sourceId);
		const existing = this.slots.get(key);
		if (existing) return existing;
		const created: SourceSlot = { settled: Promise.resolve(), released: Promise.resolve(), holds: 0 };
		this.slots.set(key, created);
		return created;
	}
}

export const sourceRuns = new SourceRuns();

async function unreferencedDelay(ms: number, signal: AbortSignal): Promise<void> {
	await sleep(ms, undefined, { signal, ref: false });
}

async function drive(slot: SourceSlot, first: AdmittedRun, stopping: () => boolean): Promise<void> {
	for (let run: AdmittedRun | undefined = first; run; run = slot.next) {
		slot.next = undefined;
		slot.live = run;
		await Promise.resolve();
		if (!run.controller.signal.aborted) await perform(slot, run, stopping);
		slot.live = undefined;
	}
}

async function perform(slot: SourceSlot, run: AdmittedRun, stopping: () => boolean): Promise<void> {
	const { signal } = run.controller;
	update(slot, run, { status: "running", startedAt: new Date().toISOString() });
	let outcome: SourceRunOutcome | undefined;
	const failure = await failureOf(async () => {
		outcome = await run.request.execute({
			signal,
			job: () => run.job,
			progress: (event) => {
				if (!signal.aborted && !run.finished) update(slot, run, event);
			},
		});
	});
	const result: SourceRunResult = outcome?.result ?? { status: "error", error: failure ?? "Source run had no result" };
	run.finished = true;
	const reported = signal.aborted ? stopping() && run.visible : settle(slot, run, result);
	if (!reported) return;
	const unreported = await failureOf(() => outcome?.report?.());
	if (unreported !== undefined)
		logger.warn("system", `Source run result for ${run.job.sourceId} was not reported`, { error: unreported });
}

function settle(slot: SourceSlot, run: AdmittedRun, result: SourceRunResult): boolean {
	if (result.status === "cancelled") return false;
	const at = new Date().toISOString();
	slot.history = {
		settledAt: Date.now(),
		failures: result.status === "error" ? (slot.history?.failures ?? 0) + 1 : 0,
	};
	if (!run.visible && slot.job && repeats(slot.job, result)) {
		slot.job = { ...slot.job, lastRunAt: at };
		return false;
	}
	show(slot, run);
	update(slot, run, {
		...result,
		...(result.status === "paused" ? { partial: true } : {}),
		finishedAt: at,
		lastRunAt: at,
	});
	return true;
}

function repeats(job: SourceIndexJob, result: SourceRunResult): boolean {
	if (job.status !== result.status) return false;
	if (result.status === "paused" && job.pauseReason !== result.pauseReason) return false;
	if (result.status === "error") return job.error === result.error && !result.indexed;
	return "indexed" in result && result.indexed === 0;
}

function show(slot: SourceSlot, run: AdmittedRun): void {
	run.visible = true;
	slot.job = run.job;
}

function update(slot: SourceSlot, run: AdmittedRun, patch: Partial<SourceIndexJob>): void {
	run.job = { ...run.job, ...patch };
	if (run.visible) slot.job = run.job;
}

function cancel(slot: SourceSlot): void {
	slot.next = undefined;
	slot.live?.controller.abort();
	if (slot.job?.status === "queued" || slot.job?.status === "running") slot.job = undefined;
}

export async function failureOf(operation: () => unknown): Promise<string | undefined> {
	try {
		await operation();
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

async function settledWithin(settled: Promise<void>, timeoutMs: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<boolean>((resolve) => {
		timer = setTimeout(() => resolve(false), timeoutMs);
	});
	try {
		return await Promise.race([settled.then(() => true), expired]);
	} finally {
		clearTimeout(timer);
	}
}

function slotKey(agentId: string, sourceId: string): string {
	return `${agentId}\u0000${sourceId}`;
}

function settingsOf(source: SignetSourceEntry): string {
	return JSON.stringify([source.kind, source.name, source.root, source.excludeGlobs, source.providerSettings]);
}
