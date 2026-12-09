import { open, type CoreHandle } from "./index.ts";
import type { OfflineStoreRequest } from "./generated/index.ts";

export class MemoryStore<
	Memory extends object = Record<string, unknown>,
	MemoryHistory extends object = Record<string, unknown>,
	MemoryJob extends object = Record<string, unknown>,
> {
	private db: CoreHandle | null = null;
	private readonly dbPath: string;
	private readonly options: { readonly networkFilesystem: boolean; readonly readonly?: boolean };
	constructor(dbPath: string, options: { readonly networkFilesystem: boolean; readonly readonly?: boolean }) {
		this.dbPath = dbPath;
		this.options = options;
	}
	async init(): Promise<void> {
		this.db = open(this.dbPath, { ...this.options, now: new Date().toISOString() });
	}
	private call<T>(operation: string, input: unknown = {}): T {
		if (this.db === null) throw new Error("Database not initialized — call init() first");
		const value: unknown = JSON.parse(JSON.stringify(input));
		const request: OfflineStoreRequest = {
			requestId: crypto.randomUUID(),
			id: crypto.randomUUID(),
			now: new Date().toISOString(),
			input: value,
		};
		return this.db.call<T>(`offline_store.${operation}`, request, request.requestId);
	}
	addMemory(
		memory: Omit<Memory, "id" | "createdAt" | "updatedAt" | "version">,
		identity: { readonly agentId: string; readonly authorUserId: string | null },
	): string {
		return this.call("addMemory", { memory, identity });
	}
	getMemories(type?: string): Memory[] {
		return this.call("getMemories", { type });
	}
	getMemoryById(id: string): Memory | null {
		return this.call("getMemoryById", { id });
	}
	addHistoryEvent(event: Omit<MemoryHistory, "id" | "createdAt">): string {
		return this.call("addHistoryEvent", event);
	}
	getHistory(memoryId: string): MemoryHistory[] {
		return this.call("getHistory", { memoryId });
	}
	enqueueJob(job: Omit<MemoryJob, "id" | "createdAt" | "updatedAt" | "attempts">): string {
		return this.call("enqueueJob", job);
	}
	leaseJob(jobType: string): MemoryJob | null {
		return this.call("leaseJob", { jobType });
	}
	completeJob(id: string, result?: string): void {
		this.call("completeJob", { id, result });
	}
	failJob(id: string, error: string): void {
		this.call("failJob", { id, error });
	}
	requeueDead(): number {
		return this.call("requeueDead");
	}
	close(): void {
		this.db?.close();
		this.db = null;
	}
}
