import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { createDreamingAgentTools } from "./agent-tools";
import { runDreamingAgentPass, getDreamingToolCalls } from "../passes/dreaming";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { ownerRun, ownerReadOne } from "../../db/owner/sql";
import { DREAMING_CAPABILITY_IDS, getDreamingCapabilityManifest } from "../operations/capabilities";
import { MEMORY_HEAD_MAX_TOKENS } from "../head/head";
import { DEFAULT_DREAMING_POLICIES } from "../passes/policies";
import { DreamingLiveEventHub } from "../passes/live-events";

describe("dreaming-agent-tools", () => {
	let dir = "";
	let previousSignetPath: string | undefined;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-dreaming-agent-tools-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		writeFileSync(join(dir, "agent.yaml"), "name: DreamingAgentToolsTest\n");
		previousSignetPath = process.env.SIGNET_PATH;
		process.env.SIGNET_PATH = dir;
		await initDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
	});

	afterEach(async () => {
		await closeDbAccessor();
		if (previousSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
		else process.env.SIGNET_PATH = previousSignetPath;
		rmSync(dir, { recursive: true, force: true });
	});

	async function seedPass(id: string, agentId: string): Promise<void> {
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		await ownerRun(
			owner,
			"INSERT INTO dreaming_passes(id,agent_id,status,scope_key) VALUES(?,?,'running',?)",
			[id, agentId, agentId],
			{ operation: "test.pass.seed" },
		);
	}

	function insertEntity(id: string, name: string, canonicalName: string, agentId = "owner"): void {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES (?, ?, ?, 'project', ?, 1, 0, '2026-05-06T00:00:00.000Z', '2026-05-06T00:00:00.000Z')`,
			).run(id, name, canonicalName, agentId);
		});
	}

	function insertActiveAttribute(
		entityId: string,
		aspectId: string,
		content: string,
		agentId: string,
		aspectName = "configuration",
		memoryId: string | null = null,
	): void {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO entity_aspects
				 (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, 0.5, datetime('now'), datetime('now'))`,
			).run(aspectId, entityId, agentId, aspectName, aspectName.toLowerCase());
			db.prepare(
				`INSERT INTO entity_attributes
				 (id, aspect_id, agent_id, memory_id, kind, content, normalized_content,
				  confidence, importance, status, group_key, claim_key,
				  version, version_root_id, created_at, updated_at)
				 VALUES (?, ?, ?, ?, 'attribute', ?, ?, 0.8, 0.5, 'active', 'configuration', 'default', 1, ?, datetime('now'), datetime('now'))`,
			).run(
				`${aspectId}-attribute`,
				aspectId,
				agentId,
				memoryId,
				content,
				content.toLowerCase(),
				`${aspectId}-attribute`,
			);
		});
	}

	function insertEpisodicMemory(
		id: string,
		content: string,
		agentId = "owner",
		reviewAfter: string | null = null,
	): void {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories
				 (id, content, source_type, memory_kind, visibility, agent_id, review_after, created_at, updated_at)
				 VALUES (?, ?, 'manual', 'episodic', 'normal', ?, ?, datetime('now'), datetime('now'))`,
			).run(id, content, agentId, reviewAfter);
		});
	}

	function readResult(res: { content: ReadonlyArray<unknown> }): {
		readonly tool: string;
		readonly ok: boolean;
		readonly [key: string]: unknown;
	} {
		const first = res.content[0] as { text?: string } | undefined;
		const text = first && typeof first.text === "string" ? first.text : "";
		return JSON.parse(text);
	}

	function findTool(tools: ReturnType<typeof createDreamingAgentTools>, name: string) {
		const tool = tools.find((t) => t.name === name);
		if (!tool) throw new Error(`tool ${name} not registered`);
		return tool;
	}

	it("derives Pi tools and public metadata from the same capability registry", () => {
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
			mode: "incremental-content",
		});
		expect(tools.map((tool) => tool.name)).toEqual([...DREAMING_CAPABILITY_IDS]);
		expect(tools.some((tool) => tool.name === "curate_memory_head")).toBe(false);
	});

	it("puts only read-only lookups behind codemode when the flag is on", () => {
		const base = { accessor: getDbAccessor(), agentId: "owner", allowedAgentIds: ["owner"], actor: "owner" } as const;
		expect(createDreamingAgentTools(base).every((tool) => tool.exposure === undefined)).toBe(true);
		const exposure = Object.fromEntries(
			createDreamingAgentTools({ ...base, codemode: true }).map((tool) => [tool.name, tool.exposure]),
		);
		for (const lookup of [
			"search_entities",
			"get_entity",
			"list_aspect_claims",
			"validate_proposal",
			"attention_list",
		]) {
			expect(exposure[lookup]).toBe("codemode");
		}
		for (const direct of ["search_evidence", "apply_ontology_ops", "runbook_write"]) {
			expect(exposure[direct]).toBe("model-only");
		}
	});

	it("completes a content pass whose empty head stays empty, but not one that empties a published head", async () => {
		insertEpisodicMemory("head-evidence", "Meeting is Tuesday.");
		const accessor = getDbAccessor();
		const owner = await getDbOwnerForAccessor(accessor);
		const options = { operation: "empty-head-fixture", lane: "read" as const, deadlineMs: 10000 };
		const cfg = {
			tokenThreshold: 100000,
			maxInterval: 3600000,
			maxInputTokens: 32000,
			maxOutputTokens: 16000,
			timeout: 30000,
			backfillOnFirstRun: true,
			policies: DEFAULT_DREAMING_POLICIES,
		};
		let passId = "";
		const runPass = (entries: readonly Record<string, unknown>[]) =>
			runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						passId = input.passId;
						const invoke = async (name: string, args: unknown) =>
							readResult(await findTool(input.tools, name).execute(name, args, undefined, undefined, {} as never));
						await invoke("memory_head_read", { agentId: "owner" });
						expect(
							await invoke("memory_head_commit", {
								agentId: "owner",
								entries,
							}),
						).toMatchObject({ ok: true, code: "STAGED_FOR_FINALIZATION" });
						return { summary: "Nothing durable for MEMORY.md yet." };
					},
				},
				cfg,
				dir,
				"owner",
				["owner"],
				"incremental-content",
			);
		const status = async () =>
			await ownerReadOne(owner, "SELECT status FROM dreaming_passes WHERE id=?", [passId], options);

		await runPass([]);
		expect(await status()).toEqual({ status: "completed" });

		await runPass([
			{
				entryId: "meeting",
				text: "Meeting is Tuesday.",
				support: [{ source_ref: "memory:head-evidence", quote: "Meeting is Tuesday." }],
			},
		]);
		expect(await status()).toEqual({ status: "completed" });

		await expect(runPass([])).rejects.toThrow("INVALID_HEAD");
		expect(await status()).toEqual({ status: "failed" });
	});

	it("rejects an over-budget memory head when it is staged and lets the pass resubmit a shorter one", async () => {
		insertEpisodicMemory("head-evidence", "Meeting is Tuesday.");
		const accessor = getDbAccessor();
		const owner = await getDbOwnerForAccessor(accessor);
		const options = { operation: "head-budget-fixture", lane: "read" as const, deadlineMs: 10000 };
		const cfg = {
			tokenThreshold: 100000,
			maxInterval: 3600000,
			maxInputTokens: 32000,
			maxOutputTokens: 16000,
			timeout: 30000,
			backfillOnFirstRun: true,
			policies: DEFAULT_DREAMING_POLICIES,
		};
		const support = [{ source_ref: "memory:head-evidence", quote: "Meeting is Tuesday." }];
		const runPass = (retry: boolean) =>
			runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						const invoke = async (name: string, args: unknown) =>
							readResult(await findTool(input.tools, name).execute(name, args, undefined, undefined, {} as never));
						expect(await invoke("memory_head_read", { agentId: "owner" })).toMatchObject({
							ok: true,
							head: { maxTokens: MEMORY_HEAD_MAX_TOKENS, committedTokens: 0 },
						});
						const rejected = await invoke("memory_head_commit", {
							agentId: "owner",
							entries: [{ entryId: "meeting", text: "Meeting is Tuesday. ".repeat(300), support }],
						});
						expect(rejected).toMatchObject({ ok: false, code: "INVALID_HEAD", maxTokens: MEMORY_HEAD_MAX_TOKENS });
						expect(rejected.tokens as number).toBeGreaterThan(MEMORY_HEAD_MAX_TOKENS);
						if (retry)
							expect(
								await invoke("memory_head_commit", {
									agentId: "owner",
									entries: [{ entryId: "meeting", text: "Meeting is Tuesday.", support }],
								}),
							).toMatchObject({ ok: true, code: "STAGED_FOR_FINALIZATION" });
						return { summary: "Kept the meeting day." };
					},
				},
				cfg,
				dir,
				"owner",
				["owner"],
				"incremental-content",
			);

		await expect(runPass(false)).rejects.toThrow(`memory_head_commit was rejected (INVALID_HEAD): head is`);
		const completed = await runPass(true);
		expect(
			await ownerReadOne(owner, "SELECT status FROM dreaming_passes WHERE id=?", [completed.passId], options),
		).toEqual({ status: "completed" });
		expect(
			await ownerReadOne(owner, "SELECT content FROM memory_md_heads WHERE agent_id='owner'", [], options),
		).toEqual({ content: "- Meeting is Tuesday." });
	});

	it("binds the memory-head commit to the running pass instead of asking the agent for its id", async () => {
		const manifest = getDreamingCapabilityManifest().find((capability) => capability.id === "memory_head_commit");
		const schema = manifest?.inputSchema as { properties?: Record<string, unknown>; required?: string[] } | undefined;
		expect(schema?.properties).toBeDefined();
		expect(schema?.properties).not.toHaveProperty("passId");
		expect(schema?.required ?? []).not.toContain("passId");

		insertEpisodicMemory("head-evidence", "Meeting is Tuesday.");
		const accessor = getDbAccessor();
		const owner = await getDbOwnerForAccessor(accessor);
		const options = { operation: "head-binding-fixture", lane: "read" as const, deadlineMs: 10000 };
		const cfg = {
			tokenThreshold: 100000,
			maxInterval: 3600000,
			maxInputTokens: 32000,
			maxOutputTokens: 16000,
			timeout: 30000,
			backfillOnFirstRun: true,
			policies: DEFAULT_DREAMING_POLICIES,
		};
		const runPass = (commits: readonly Record<string, unknown>[]) =>
			runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						const invoke = async (name: string, args: unknown) =>
							readResult(await findTool(input.tools, name).execute(name, args, undefined, undefined, {} as never));
						await invoke("memory_head_read", { agentId: "owner" });
						for (const extra of commits)
							await invoke("memory_head_commit", {
								agentId: "owner",
								entries: [],
								...extra,
							});
						return { summary: "Nothing durable for MEMORY.md yet." };
					},
				},
				cfg,
				dir,
				"owner",
				["owner"],
				"incremental-content",
			);

		const completed = await runPass([{}]);
		expect(
			await ownerReadOne(owner, "SELECT status FROM dreaming_passes WHERE id=?", [completed.passId], options),
		).toEqual({ status: "completed" });
		const staged = (await getDreamingToolCalls(accessor, "owner", completed.passId)).find(
			(call) => call.toolName === "memory_head_commit",
		);
		expect(staged?.output).toMatchObject({ ok: true, code: "STAGED_FOR_FINALIZATION" });

		await expect(runPass([{}, {}])).rejects.toThrow("memory_head_commit was rejected (MULTIPLE_COMMIT_ATTEMPTS)");
		await expect(runPass([])).rejects.toThrow("the agent ended without calling memory_head_commit");
	});

	it("does not complete a content pass without a successful memory-head commit", async () => {
		insertEpisodicMemory("head-evidence", "Meeting is Tuesday.");
		const accessor = getDbAccessor();
		const owner = await getDbOwnerForAccessor(accessor);
		const options = { operation: "head-pass-fixture", lane: "write" as const, deadlineMs: 10000 };
		const cfg = {
			tokenThreshold: 100000,
			maxInterval: 3600000,
			maxInputTokens: 32000,
			maxOutputTokens: 16000,
			timeout: 30000,
			backfillOnFirstRun: true,
			policies: DEFAULT_DREAMING_POLICIES,
		};
		let passId = "";
		const runPass = (behavior: "commit" | "stale" | "missing" | "fail-finalization-after-head-commit") =>
			runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						passId = input.passId;
						const invoke = async (name: string, args: unknown) =>
							readResult(await findTool(input.tools, name).execute(name, args, undefined, undefined, {} as never));
						const base = await invoke("memory_head_read", { agentId: "owner" });
						const head = base.head;
						if (typeof head !== "object" || head === null || !("revision" in head) || !("hash" in head))
							throw new Error("Missing head revision/hash");
						if (behavior === "stale")
							await ownerRun(
								owner,
								"UPDATE memories SET content='Meeting is Thursday.' WHERE id='head-evidence'",
								[],
								options,
							);
						if (behavior !== "missing") {
							const publication = await invoke("memory_head_commit", {
								agentId: "owner",
								entries: [
									{
										entryId: "meeting",
										text:
											behavior === "fail-finalization-after-head-commit"
												? "Tuesday is the confirmed meeting day."
												: "Meeting is Tuesday.",
										support: [{ source_ref: "memory:head-evidence", quote: "Meeting is Tuesday." }],
									},
								],
							});
							expect(publication).toMatchObject({ ok: true, code: "STAGED_FOR_FINALIZATION" });
							if (behavior === "fail-finalization-after-head-commit") {
								await ownerRun(
									owner,
									`CREATE TRIGGER fail_content_pass_completion
									 BEFORE UPDATE OF status ON dreaming_passes
									 WHEN NEW.mode='incremental-content' AND NEW.status='completed'
									 BEGIN SELECT RAISE(ABORT, 'injected finalization failure after head commit'); END`,
									[],
									options,
								);
							}
						}
						return { summary: "Reviewed meeting evidence." };
					},
				},
				cfg,
				dir,
				"owner",
				["owner"],
				"incremental-content",
			);
		const completed = await runPass("commit");
		const completedPassId = passId;
		expect(completed.summary).not.toContain("[memory-head commit missing]");
		expect(
			await ownerReadOne(owner, "SELECT status FROM dreaming_passes WHERE id=?", [completedPassId], options),
		).toEqual({
			status: "completed",
		});
		const stableWatermark = await ownerReadOne(
			owner,
			"SELECT last_pass_at AS lastPassAt FROM dreaming_state WHERE agent_id='owner'",
			[],
			options,
		);
		const headBeforeLateFinalizationFailure = await ownerReadOne(
			owner,
			"SELECT revision, content_hash AS contentHash FROM memory_md_heads WHERE agent_id='owner' AND is_current=1",
			[],
			options,
		);
		const lateFinalizationFailure = runPass("fail-finalization-after-head-commit");
		await expect(lateFinalizationFailure).rejects.toThrow("injected finalization failure after head commit");
		await ownerRun(owner, "DROP TRIGGER fail_content_pass_completion", [], options);
		const failedFinalizationPassId = passId;
		expect(
			await ownerReadOne(owner, "SELECT status FROM dreaming_passes WHERE id=?", [failedFinalizationPassId], options),
		).toEqual({ status: "failed" });
		expect(
			await ownerReadOne(
				owner,
				"SELECT revision, content_hash AS contentHash FROM memory_md_heads WHERE agent_id='owner' AND is_current=1",
				[],
				options,
			),
		).toEqual(headBeforeLateFinalizationFailure);
		expect(
			await ownerReadOne(
				owner,
				"SELECT last_pass_at AS lastPassAt FROM dreaming_state WHERE agent_id='owner'",
				[],
				options,
			),
		).toEqual(stableWatermark);
		for (const behavior of ["stale", "missing"] as const) {
			const incomplete = runPass(behavior);
			await expect(incomplete).rejects.toThrow("memory-head commit");
			const failedPassId = passId;
			expect(
				await ownerReadOne(owner, "SELECT status FROM dreaming_passes WHERE id=?", [failedPassId], options),
			).toEqual({
				status: "failed",
			});
			expect(
				(await getDreamingToolCalls(accessor, "owner", failedPassId)).some(
					(call) => call.toolName === "memory_head_commit",
				),
			).toBe(behavior === "stale");
			expect(
				await ownerReadOne(
					owner,
					"SELECT last_pass_at AS lastPassAt FROM dreaming_state WHERE agent_id='owner'",
					[],
					options,
				),
			).toEqual(stableWatermark);
		}
		expect(readFileSync(join(dir, "agents/owner/MEMORY.md"), "utf8")).toContain("Meeting is Tuesday.");
		expect(
			await ownerReadOne(owner, "SELECT revision, is_current FROM memory_md_heads WHERE agent_id='owner'", [], options),
		).toEqual({ revision: 2, is_current: 0 });
	}, 30000);

	it("preserves a retry boundary through the Pi capability after a writer failure (#1414)", async () => {
		for (let index = 0; index < 25; index += 1) {
			insertEpisodicMemory(`m-capability-1414-${index}`, `Capability retry evidence ${index}.`);
		}
		const accessor = getDbAccessor();
		const owner = await getDbOwnerForAccessor(accessor);
		const submit = owner.submit;
		spyOn(owner, "submit").mockImplementation((request, options) => {
			if (options.operation !== "dreaming.operations.write") return submit(request, options);
			const committed = accessor.withReadDb((db) =>
				db
					.prepare(
						"SELECT COUNT(*) AS n FROM entities WHERE agent_id='owner' AND name LIKE 'Capability retry entity %'",
					)
					.get(),
			);
			if (typeof committed === "object" && committed !== null && "n" in committed && committed.n === 20)
				throw new Error("injected capability writer rejection");
			return submit(request, options);
		});
		const tools = createDreamingAgentTools({ accessor, agentId: "owner", allowedAgentIds: ["owner"], actor: "owner" });
		const result = readResult(
			await findTool(tools, "apply_ontology_ops").execute(
				"call",
				{
					agentId: "owner",
					operations: Array.from({ length: 25 }, (_, index) => ({
						operation: "create_entity",
						payload: { name: `Capability retry entity ${index}`, type: "project" },
						evidence: [
							{
								source_ref: `memory:m-capability-1414-${index}`,
								source_kind: "manual",
								source_id: `m-capability-1414-${index}`,
								quote: `Capability retry evidence ${index}.`,
							},
						],
					})),
				},
				undefined,
				undefined,
				{} as never,
			),
		);

		expect(result).toMatchObject({
			ok: false,
			retryable: true,
			retryFrom: 20,
			error: "injected capability writer rejection",
		});
		expect((result.items as Array<{ index: number }>).map((item) => item.index)).toEqual(
			Array.from({ length: 20 }, (_, index) => index),
		);
	});

	it("forwards a non-retryable unknown outcome through the Pi capability", async () => {
		insertEpisodicMemory("m-capability-unknown", "Capability unknown evidence.");
		const accessor = getDbAccessor();
		const owner = await getDbOwnerForAccessor(accessor);
		const submit = owner.submit;
		spyOn(owner, "submit").mockImplementation((request, options) => {
			const handle = submit(request, options);
			if (options.operation !== "dreaming.operations.write" && options.operation !== "dreaming.operations.reconcile")
				return handle;
			return {
				...handle,
				result: handle.result.then(() => {
					throw new Error("injected lost owner reply");
				}),
			};
		});
		const tools = createDreamingAgentTools({ accessor, agentId: "owner", allowedAgentIds: ["owner"], actor: "owner" });
		const result = readResult(
			await findTool(tools, "apply_ontology_ops").execute(
				"call",
				{
					agentId: "owner",
					operations: [
						{
							operation: "create_entity",
							payload: { name: "Capability unknown entity", type: "project" },
							evidence: [{ source_ref: "memory:m-capability-unknown", quote: "Capability unknown evidence." }],
						},
					],
				},
				undefined,
				undefined,
				{} as never,
			),
		);

		expect(result).toMatchObject({ ok: false, retryable: false, outcomeUnknown: [0] });
	});

	it("returns, stores and publishes the same finalized summary when a write outcome stays unknown", async () => {
		insertEpisodicMemory("m-unknown-pass", "The pass reply was lost after the write.");
		const accessor = getDbAccessor();
		const owner = await getDbOwnerForAccessor(accessor);
		const submit = owner.submit;
		const spy = spyOn(owner, "submit").mockImplementation((request, options) => {
			const handle = submit(request, options);
			if (options.operation !== "dreaming.operations.write" && options.operation !== "dreaming.operations.reconcile")
				return handle;
			return {
				...handle,
				result: handle.result.then(() => {
					throw new Error("injected lost owner reply");
				}),
			};
		});
		const hub = new DreamingLiveEventHub();
		let passId = "";
		let result: Awaited<ReturnType<typeof runDreamingAgentPass>>;
		try {
			result = await runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						passId = input.passId;
						const applied = readResult(
							await findTool(input.tools, "apply_ontology_ops").execute(
								"apply_ontology_ops",
								{
									agentId: "owner",
									operations: [
										{
											operation: "create_entity",
											payload: { name: "Lost reply entity", type: "project" },
											evidence: [
												{ source_ref: "memory:m-unknown-pass", quote: "The pass reply was lost after the write." },
											],
										},
									],
								},
								undefined,
								undefined,
								{} as never,
							),
						);
						expect(applied).toMatchObject({ ok: false, retryable: false, outcomeUnknown: [0] });
						return { summary: "Filed one entity." };
					},
				},
				{
					tokenThreshold: 100000,
					maxInterval: 3600000,
					maxInputTokens: 32000,
					maxOutputTokens: 16000,
					timeout: 30000,
					backfillOnFirstRun: true,
					policies: DEFAULT_DREAMING_POLICIES,
				},
				dir,
				"owner",
				["owner"],
				"incremental",
				undefined,
				undefined,
				{ hub },
			);
		} finally {
			spy.mockRestore();
		}

		const stored = await ownerReadOne<{ summary: string }>(
			owner,
			"SELECT summary FROM dreaming_passes WHERE id = ?",
			[passId],
			{ operation: "test.pass-summary", lane: "read", deadlineMs: 10000 },
		);
		expect(result.summary).toContain("1 ontology operation(s) were not confirmed applied");
		expect(stored?.summary).toBe(result.summary);
		const snapshot = hub.getSnapshot(passId);
		expect(snapshot?.summary).toBe(result.summary);
		const replay = hub.subscribe(passId, 0, () => {})?.replay ?? [];
		expect(replay.find((event) => event.type === "pass_completed")?.data).toMatchObject({ summary: result.summary });
	});

	it("isolates reads by agentId: search_entities only returns the caller's entities", async () => {
		insertEntity("e-owner", "Owner Entity", "owner entity", "owner");
		insertEntity("e-other", "Other Entity", "other entity", "intruder");

		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
		});
		const search = findTool(tools, "search_entities");
		const res = readResult(
			await search.execute("call", { agentId: "owner", query: "entity" }, undefined, undefined, {} as never),
		);
		expect(res.ok).toBe(true);
		const items = res.items as Array<{ id: string }>;
		expect(items.map((i) => i.id)).toEqual(["e-owner"]);
		expect(items.some((i) => i.id === "e-other")).toBe(false);
	});

	it("get_entity surfaces pinned status and hydrates aspects on demand", async () => {
		insertEntity("e-atlas", "Atlas", "atlas", "owner");
		insertActiveAttribute("e-atlas", "a-config", "Feature is enabled by default.", "owner");
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
		});

		const plain = readResult(
			await findTool(tools, "get_entity").execute(
				"call",
				{ agentId: "owner", entityId: "e-atlas" },
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(plain).toMatchObject({ ok: true, pinned: false, aspectCount: 1 });
		expect(plain.aspects).toBeUndefined();

		const hydrated = readResult(
			await findTool(tools, "get_entity").execute(
				"call",
				{ agentId: "owner", entityId: "e-atlas", include: ["aspects"] },
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(hydrated.ok).toBe(true);
		expect((hydrated.aspects as Array<{ id: string }>).map((a) => a.id)).toEqual(["a-config"]);
	});

	it("bounds content-pass tool results when evidence and entity provenance are large", async () => {
		const largeContent = `${"context ".repeat(2_000)}Needle in the middle of a large source.`;
		insertEpisodicMemory("mem-large", largeContent);
		insertEntity("e-large", "Large Entity", "large entity", "owner");
		for (let index = 0; index < 60; index += 1) {
			insertActiveAttribute("e-large", `a-large-${index}`, `Large aspect ${index}`, "owner", `aspect-${index}`);
		}
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE entities SET proposal_evidence = ? WHERE id = ? AND agent_id = ?").run(
				JSON.stringify(["evidence ".repeat(20_000)]),
				"e-large",
				"owner",
			);
		});

		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
		});
		const evidence = readResult(
			await findTool(tools, "search_evidence").execute(
				"call",
				{ agentId: "owner", query: "Needle", kind: "memory", limit: 1 },
				undefined,
				undefined,
				{} as never,
			),
		);
		const item = (
			evidence.items as Array<{
				content: string;
				contentLength: number;
				contentTruncated: boolean;
				contentHasPrevious: boolean;
				contentHasNext: boolean;
				sourceRef: string;
			}>
		)[0];
		expect(item).toMatchObject({ sourceRef: "memory:mem-large", contentTruncated: true });
		expect(item.content.length).toBeLessThanOrEqual(2_000);
		expect(largeContent).toContain(item.content);
		expect(item.content).toContain("Needle");
		expect(item.contentLength).toBe(largeContent.length);
		expect(item.contentHasPrevious).toBe(true);
		expect(item.contentHasNext).toBe(false);

		const firstFragment = readResult(
			await findTool(tools, "search_evidence").execute(
				"call",
				{ agentId: "owner", sourceRef: item.sourceRef, offset: 0, chunkSize: 2_000 },
				undefined,
				undefined,
				{} as never,
			),
		);
		const firstFragmentItem = (
			firstFragment.items as Array<{ content: string; contentOffset: number; contentHasNext: boolean }>
		)[0];
		expect(firstFragmentItem.contentOffset).toBe(0);
		expect(firstFragmentItem.content.length).toBeLessThanOrEqual(2_000);
		expect(firstFragmentItem.contentHasNext).toBe(true);
		expect(largeContent).toContain(firstFragmentItem.content);

		const secondFragment = readResult(
			await findTool(tools, "search_evidence").execute(
				"call",
				{
					agentId: "owner",
					sourceRef: item.sourceRef,
					offset: firstFragmentItem.contentOffset + firstFragmentItem.content.length,
					chunkSize: 2_000,
				},
				undefined,
				undefined,
				{} as never,
			),
		);
		const secondFragmentItem = (secondFragment.items as Array<{ contentOffset: number }>)[0];
		expect(secondFragmentItem.contentOffset).toBe(firstFragmentItem.content.length);

		const entity = readResult(
			await findTool(tools, "get_entity").execute(
				"call",
				{ agentId: "owner", entityId: "e-large", include: ["aspects"] },
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(entity.aspects).toHaveLength(50);
		expect(entity.aspectsTruncated).toBe(true);
		expect(
			(entity.entity as { proposalEvidence?: unknown[]; proposalEvidenceCount: number }).proposalEvidence,
		).toBeUndefined();
		expect((entity.entity as { proposalEvidenceCount: number }).proposalEvidenceCount).toBe(1);
		expect(JSON.stringify(entity).length).toBeLessThan(10_000);
	});

	it("search_evidence scan-first ignores the time watermark and lists incomplete evidence (#1430)", async () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare("INSERT INTO dreaming_state (agent_id, last_pass_at) VALUES (?, ?)").run(
				"owner",
				"2026-08-06T12:00:00.000Z",
			);
			for (const [id, content, createdAt] of [
				["mem-old", "Old evidence before the watermark.", "2026-08-06T11:00:00.000Z"],
				["mem-new", "New evidence after the watermark.", "2026-08-06T13:00:00.000Z"],
			] as const) {
				db.prepare(
					`INSERT INTO memories
					 (id, content, source_type, memory_kind, visibility, agent_id, created_at, updated_at)
					 VALUES (?, ?, 'manual', 'episodic', 'normal', 'owner', ?, ?)`,
				).run(id, content, createdAt, createdAt);
			}
		});
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
		});

		const listed = readResult(
			await findTool(tools, "search_evidence").execute("call", { agentId: "owner" }, undefined, undefined, {} as never),
		);
		const refs = (listed.items as Array<{ sourceRef: string }>).map((item) => item.sourceRef);
		expect(refs).toContain("memory:mem-new");
		expect(refs).toContain("memory:mem-old");

		const explicit = readResult(
			await findTool(tools, "search_evidence").execute(
				"call",
				{ agentId: "owner", since: "2026-08-06T10:00:00.000Z" },
				undefined,
				undefined,
				{} as never,
			),
		);
		expect((explicit.items as Array<{ sourceRef: string }>).map((item) => item.sourceRef)).toEqual(
			expect.arrayContaining(["memory:mem-old", "memory:mem-new"]),
		);
	});

	it("search_evidence queries search history older than the time watermark", async () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare("INSERT INTO dreaming_state (agent_id, last_pass_at) VALUES (?, ?)").run(
				"owner",
				"2026-08-06T12:00:00.000Z",
			);
			db.prepare(
				`INSERT INTO memories
				 (id, content, source_type, memory_kind, visibility, agent_id, created_at, updated_at)
				 VALUES ('mem-old', 'Nicholai Vogel founded Biohazard VFX.', 'manual', 'episodic', 'normal', 'owner',
				  '2026-08-06T11:00:00.000Z', '2026-08-06T11:00:00.000Z')`,
			).run();
		});
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
		});

		const found = readResult(
			await findTool(tools, "search_evidence").execute(
				"call",
				{ agentId: "owner", query: "Nicholai Vogel" },
				undefined,
				undefined,
				{} as never,
			),
		);
		expect((found.items as Array<{ sourceRef: string }>).map((item) => item.sourceRef)).toEqual(["memory:mem-old"]);

		const bounded = readResult(
			await findTool(tools, "search_evidence").execute(
				"call",
				{ agentId: "owner", query: "Nicholai Vogel", since: "2026-08-06T11:30:00.000Z" },
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(bounded.items).toEqual([]);
	});

	it("search_evidence matches query terms independently and ranks fuller matches first", async () => {
		getDbAccessor().withWriteTx((db) => {
			for (const [id, content, createdAt] of [
				["mem-full", "Nicholai is a director. Vogel runs Biohazard VFX.", "2026-08-06T09:00:00.000Z"],
				["mem-partial", "Vogel is mentioned here alone.", "2026-08-06T10:00:00.000Z"],
				["mem-miss", "Unrelated note about 100% coverage_ratio.", "2026-08-06T11:00:00.000Z"],
				["mem-cpp", "Rewrote the parser in C++ last week.", "2026-08-06T08:00:00.000Z"],
				["mem-long", `${"filler words ".repeat(400)}Émile met Łukasz at the École.`, "2026-08-06T07:00:00.000Z"],
				["mem-boom", "deploy failed 💥 again", "2026-08-06T06:00:00.000Z"],
				["mem-dotted", `${"İ".repeat(1500)} needle at end`, "2026-08-06T05:00:00.000Z"],
				["mem-ecole-upper", "École Normale", "2026-08-06T04:00:00.000Z"],
				["mem-ecole-lower", "école primaire", "2026-08-06T03:00:00.000Z"],
			] as const) {
				db.prepare(
					`INSERT INTO memories
					 (id, content, source_type, memory_kind, visibility, agent_id, created_at, updated_at)
					 VALUES (?, ?, 'manual', 'episodic', 'normal', 'owner', ?, ?)`,
				).run(id, content, createdAt, createdAt);
			}
		});
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
		});
		const search = async (query: string): Promise<string[]> =>
			(
				readResult(
					await findTool(tools, "search_evidence").execute(
						"call",
						{ agentId: "owner", query },
						undefined,
						undefined,
						{} as never,
					),
				).items as Array<{ sourceRef: string }>
			).map((item) => item.sourceRef);

		expect(await search("who is Nicholai Vogel?")).toEqual(["memory:mem-full", "memory:mem-partial"]);
		expect(await search("NICHOLAI")).toEqual(["memory:mem-full"]);
		expect(await search("100% coverage_ratio")).toEqual(["memory:mem-miss"]);
		expect(await search("rate%note")).toEqual([]);
		expect(await search("?!")).toEqual([]);
		expect(await search("C++")).toEqual(["memory:mem-cpp"]);
		expect(await search("Émile ŁUKASZ")).toEqual(["memory:mem-long"]);
		const excerpt = readResult(
			await findTool(tools, "search_evidence").execute(
				"call",
				{ agentId: "owner", query: "Émile" },
				undefined,
				undefined,
				{} as never,
			),
		).items as Array<{ content: string }>;
		expect(excerpt[0]?.content).toContain("Émile met");
		expect(await search("💥")).toEqual(["memory:mem-boom"]);
		expect((await search("École école")).sort()).toEqual([
			"memory:mem-ecole-lower",
			"memory:mem-ecole-upper",
			"memory:mem-long",
		]);
		const dotted = readResult(
			await findTool(tools, "search_evidence").execute(
				"call",
				{ agentId: "owner", query: "needle" },
				undefined,
				undefined,
				{} as never,
			),
		).items as Array<{ sourceRef: string; content: string }>;
		expect(dotted.find((item) => item.sourceRef === "memory:mem-dotted")?.content).toContain("needle at end");
	});

	it("search_evidence treats a blank query like an omitted one", async () => {
		getDbAccessor().withWriteTx((db) => {
			for (const id of ["mem-open", "mem-done"])
				db.prepare(
					`INSERT INTO memories
					 (id, content, source_type, memory_kind, visibility, agent_id, created_at, updated_at)
					 VALUES (?, 'Queued evidence.', 'manual', 'episodic', 'normal', 'owner',
					  '2026-08-06T09:00:00.000Z', '2026-08-06T09:00:00.000Z')`,
				).run(id);
			db.prepare(
				`INSERT INTO dreaming_evidence_consumption
				 (agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision,
				  delivered_offset, source_length, pass_id, updated_at)
				 VALUES ('owner', 'memory', 'mem-done', '2026-08-06T09:00:00.000Z', '', '2026-08-06T09:00:00.000Z',
				  100, 100, 'pass-1', '2026-08-06T10:00:00.000Z')`,
			).run();
		});
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
		});
		for (const input of [{ agentId: "owner" }, { agentId: "owner", query: "" }, { agentId: "owner", query: "  " }]) {
			const listed = readResult(
				await findTool(tools, "search_evidence").execute("call", input, undefined, undefined, {} as never),
			);
			expect((listed.items as Array<{ sourceRef: string }>).map((item) => item.sourceRef)).toEqual(["memory:mem-open"]);
		}
	});

	it("search_evidence exposes completed on transcripts and settled records", async () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, harness, project, agent_id, created_at, updated_at)
				 VALUES ('run-live', 'intermediate investigation states', 'pi', null, 'owner',
				  '2026-08-07T06:14:00.000Z', '2026-08-07T06:30:00.000Z')`,
			).run();
			db.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, harness, project, agent_id, created_at, updated_at)
				 VALUES ('run-done', 'settled outcome', 'pi', null, 'owner',
				  '2026-08-07T05:00:00.000Z', '2026-08-07T05:20:00.000Z')`,
			).run();
			db.prepare("UPDATE session_transcripts SET completed_at = ? WHERE session_key = 'run-done'").run(
				"2026-08-07T05:20:00.000Z",
			);
			db.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, harness, project, agent_id, created_at, updated_at)
				 VALUES ('run-failed-summary', 'outcome despite summary timeout', 'pi', null, 'owner',
				  '2026-08-07T04:00:00.000Z', '2026-08-07T04:30:00.000Z')`,
			).run();
			db.prepare("UPDATE session_transcripts SET completed_at = ? WHERE session_key = 'run-failed-summary'").run(
				"2026-08-07T04:30:00.000Z",
			);
			db.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, harness, project, agent_id, created_at, updated_at)
				 VALUES ('run-checkpoint', 'mid-session checkpointed states', 'pi', null, 'owner',
				  '2026-08-07T07:00:00.000Z', '2026-08-07T07:10:00.000Z')`,
			).run();
			db.prepare(
				`INSERT INTO summary_jobs
				 (id, session_key, session_id, harness, project, agent_id, transcript,
				  trigger, captured_at, started_at, ended_at, status, created_at)
				 VALUES ('job-done', 'run-done', 'run-done', 'pi', null, 'owner',
				  'settled outcome', 'session_end', '2026-08-07T05:20:00.000Z',
				  '2026-08-07T05:20:00.000Z', '2026-08-07T05:20:00.000Z', 'pending',
				  '2026-08-07T05:20:00.000Z')`,
			).run();
			db.prepare(
				`INSERT INTO summary_jobs
				 (id, session_key, session_id, harness, project, agent_id, transcript,
				  trigger, captured_at, started_at, ended_at, status, created_at)
				 VALUES ('job-failed', 'run-failed-summary', 'run-failed-summary', 'pi', null, 'owner',
				  'outcome despite summary timeout', 'session_end', '2026-08-07T04:30:00.000Z',
				  '2026-08-07T04:30:00.000Z', null, 'failed',
				  '2026-08-07T04:30:00.000Z')`,
			).run();
			db.prepare(
				`INSERT INTO summary_jobs
				 (id, session_key, session_id, harness, project, agent_id, transcript,
				  trigger, captured_at, started_at, ended_at, status, created_at)
				 VALUES ('job-checkpoint', 'run-checkpoint', 'run-checkpoint', 'pi', null, 'owner',
				  'mid-session checkpointed states', 'checkpoint_extract', '2026-08-07T07:10:00.000Z',
				  '2026-08-07T07:10:00.000Z', null, 'completed',
				  '2026-08-07T07:10:00.000Z')`,
			).run();
		});
		insertEpisodicMemory("mem-settled", "settled memory capture");

		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
		});
		const res = readResult(
			await findTool(tools, "search_evidence").execute(
				"call",
				{ agentId: "owner", limit: 10 },
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(res.ok).toBe(true);
		const items = res.items as Array<{ sourceRef: string; completed: boolean }>;
		const byRef = new Map(items.map((item) => [item.sourceRef, item]));
		expect(byRef.get("transcript:run-done")?.completed).toBe(true);
		expect(byRef.has("transcript:run-live")).toBe(false);
		expect(byRef.get("transcript:run-failed-summary")?.completed).toBe(true);
		expect(byRef.has("transcript:run-checkpoint")).toBe(false);
		expect(byRef.get("memory:mem-settled")?.completed).toBe(true);
		const fragment = readResult(
			await findTool(tools, "search_evidence").execute(
				"call",
				{ agentId: "owner", sourceRef: "transcript:run-live", offset: 0, chunkSize: 500 },
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(fragment.ok).toBe(false);
		expect(fragment.error).toContain("still in progress");
	});

	it("validate_proposal runs the label gate, duplicate check, and contradiction guard", async () => {
		insertEntity("e-atlas", "Atlas", "atlas", "owner");
		insertEntity("e-atlas-dup", "Atlas App", "atlas", "owner");
		insertActiveAttribute("e-atlas", "a-config", "Feature is enabled by default.", "owner");
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
		});

		const res = readResult(
			await findTool(tools, "validate_proposal").execute(
				"call",
				{
					agentId: "owner",
					name: "Atlas",
					entityId: "e-atlas",
					aspectId: "a-config",
					value: "Feature is disabled by default.",
				},
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(res.ok).toBe(true);
		expect((res.label as { ok: boolean }).ok).toBe(true);
		expect((res.duplicates as Array<unknown>).length).toBeGreaterThan(0);
		const contradiction = res.contradiction as Array<{ detected: boolean }>;
		expect(contradiction.some((c) => c.detected)).toBe(true);
	});

	it("omitted attention agent never reads outside a multi-agent pass", async () => {
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		for (const agentId of ["owner", "permitted", "foreign"]) {
			await ownerRun(
				owner,
				`INSERT INTO dreaming_attention (id, agent_id, kind, subject_ref, details_json, priority) VALUES (?, ?, 'hygiene', 'entity:test', '{}', 50)`,
				[`attention-${agentId}`, agentId],
				{ operation: "test.attention.seed" },
			);
		}
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner", "permitted"],
			actor: "dreaming",
		});
		const result = readResult(await findTool(tools, "attention_list").execute("attention", {}));
		expect(result.ok).toBe(true);
		expect(result.items).toEqual([expect.objectContaining({ id: "attention-owner" })]);
	});

	it("attention_list returns pending and resolved hygiene records", async () => {
		insertEntity("e-husk", "Legacy Husk", "legacy husk", "owner");
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
		});
		await findTool(tools, "apply_ontology_ops").execute(
			"call",
			{
				agentId: "owner",
				operations: [
					{
						operation: "flag",
						payload: { subjectRef: "entity:e-husk", details: { entityId: "e-husk", reason: "zero_active_attributes" } },
					},
				],
			},
			undefined,
			undefined,
			{} as never,
		);

		const pending = readResult(
			await findTool(tools, "attention_list").execute(
				"call",
				{ kind: "hygiene", status: "pending" },
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(pending.ok).toBe(true);
		const items = pending.items as Array<{ subjectRef: string; kind: string }>;
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ subjectRef: "entity:e-husk", kind: "hygiene" });
	});

	it("attention_list exposes scoped expired and approaching temporal claims", async () => {
		const expiredAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
		const approachingAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
		insertEntity("e-trip", "Trip", "trip", "owner");
		insertEpisodicMemory("mem-expired", "Trip was planned for yesterday.", "owner", expiredAt);
		insertEpisodicMemory("mem-approaching", "Trip is planned for tomorrow.", "owner", approachingAt);
		insertEpisodicMemory("mem-intruder", "Other agent's expired plan.", "intruder", expiredAt);
		insertActiveAttribute("e-trip", "a-trip", "Trip was planned for yesterday.", "owner", "plans", "mem-expired");
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
		});

		const result = readResult(
			await findTool(tools, "attention_list").execute(
				"call",
				{ agentId: "owner", kind: "review_due", status: "pending" },
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(result.ok).toBe(true);
		const items = result.items as Array<{
			agentId: string;
			details: { phase: string; attributeId: string | null };
			subjectRef: string;
		}>;
		expect(items.map((item) => item.details.phase)).toEqual(["expired", "approaching"]);
		expect(items.every((item) => item.agentId === "owner")).toBe(true);
		expect(items[0]).toMatchObject({ subjectRef: "memory:mem-expired", details: { attributeId: "a-trip-attribute" } });
	});

	it("decline_attention resolves a pending flag and is one-use and scoped", async () => {
		await seedPass("pass-1", "owner");
		insertEntity("e-husk", "Legacy Husk", "legacy husk", "owner");
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
			passId: "pass-1",
		});
		const minted = readResult(
			await findTool(tools, "apply_ontology_ops").execute(
				"call",
				{
					agentId: "owner",
					operations: [
						{
							operation: "flag",
							payload: {
								subjectRef: "entity:e-husk",
								details: { entityId: "e-husk", reason: "zero_active_attributes" },
							},
						},
					],
				},
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(minted.ok).toBe(true);
		const mintedItems = minted.items as Array<{ result?: { attentionId?: string } }>;
		const attentionId = mintedItems[0]?.result?.attentionId;
		if (attentionId === undefined) throw new Error("flag op did not surface an attention id");
		const otherScope = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "intruder",
			allowedAgentIds: ["intruder"],
			actor: "intruder",
			passId: "pass-1",
		});
		const crossScope = readResult(
			await findTool(otherScope, "apply_ontology_ops").execute(
				"call",
				{
					agentId: "intruder",
					operations: [{ operation: "decline_attention", payload: { attentionId } }],
				},
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(crossScope).toMatchObject({
			ok: false,
			items: [],
			error: "agent_not_permitted",
		});
		const stillPending = readResult(
			await findTool(tools, "attention_list").execute(
				"call",
				{ kind: "hygiene", status: "pending" },
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(stillPending.items as Array<unknown>).toHaveLength(1);
		const declined = readResult(
			await findTool(tools, "apply_ontology_ops").execute(
				"call",
				{
					agentId: "owner",
					operations: [{ operation: "decline_attention", payload: { attentionId } }],
				},
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(declined.ok).toBe(true);
		expect((declined.items as Array<{ ok: boolean }>)[0]?.ok).toBe(true);
		const twice = readResult(
			await findTool(tools, "apply_ontology_ops").execute(
				"call",
				{
					agentId: "owner",
					operations: [{ operation: "decline_attention", payload: { attentionId } }],
				},
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(twice).toMatchObject({
			ok: false,
			items: [],
			error: "Attention record is not pending in this agent scope",
		});

		const resolved = readResult(
			await findTool(tools, "attention_list").execute(
				"call",
				{ kind: "hygiene", status: "resolved" },
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(resolved.ok).toBe(true);
		expect(resolved.items as Array<unknown>).toHaveLength(1);
	});

	it("flags and archives a junk entity in one apply batch", async () => {
		await seedPass("pass-1", "owner");
		insertEntity("e-husk", "Legacy Husk", "legacy husk", "owner");
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
			passId: "pass-1",
		});
		const apply = readResult(
			await findTool(tools, "apply_ontology_ops").execute(
				"call",
				{
					agentId: "owner",
					operations: [
						{
							operation: "flag",
							payload: {
								subjectRef: "entity:e-husk",
								details: { entityId: "e-husk", reason: "zero_active_attributes" },
							},
						},
						{ operation: "archive_entity", payload: { target: "e-husk" }, provenance: "attention:$0" },
					],
				},
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(apply.ok).toBe(true);
		expect((apply.items as Array<{ ok: boolean }>).every((item) => item.ok)).toBe(true);
		expect(
			getDbAccessor().withReadDb((db) => db.prepare("SELECT status FROM entities WHERE id = ?").get("e-husk")),
		).toEqual({ status: "archived" });
	});

	it("rejects a content write whose quote is not an exact substring of a stored source", async () => {
		insertEpisodicMemory("mem-1", "Acme switched its deployment target to edge runtime in Q2.");
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
		});
		const apply = readResult(
			await findTool(tools, "apply_ontology_ops").execute(
				"call",
				{
					agentId: "owner",
					operations: [
						{
							operation: "create_entity",
							payload: { name: "Acme", type: "project" },
							evidence: [
								{
									source_ref: "memory:mem-1",
									source_kind: "manual",
									source_id: "mem-1",
									quote: "This quote was never shown to the agent.",
								},
							],
						},
					],
				},
				undefined,
				undefined,
				{} as never,
			),
		);
		expect(apply.ok).toBe(false);
		expect(apply.error).toContain("exact quote");
	});

	it("reports each Pi capability input, output, and outcome to the pass trace", async () => {
		insertEntity("e-owner", "Owner Entity", "owner entity", "owner");
		const traces: Array<{ tool: string; input: unknown; output: { ok: boolean }; latencyMs: number }> = [];
		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
			onToolCall(trace) {
				traces.push(trace);
			},
		});
		const search = findTool(tools, "search_entities");
		await search.execute("pi-call-1", { agentId: "owner", query: "owner" }, undefined, undefined, {} as never);

		expect(traces).toHaveLength(1);
		expect(traces[0]).toMatchObject({
			tool: "search_entities",
			input: { agentId: "owner", query: "owner" },
			output: { tool: "search_entities", ok: true },
		});
		expect(traces[0]?.latencyMs).toBeGreaterThanOrEqual(0);
	});

	it("get_entity returns null result for an entity owned by another agent", async () => {
		insertEntity("e-other", "Other Entity", "other entity", "intruder");

		const tools = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "owner",
			allowedAgentIds: ["owner"],
			actor: "owner",
		});
		const getEntity = findTool(tools, "get_entity");
		const res = readResult(
			await getEntity.execute("call", { agentId: "owner", entityId: "e-other" }, undefined, undefined, {} as never),
		);
		expect(res.ok).toBe(false);
		expect(res.error).toBe("Entity not found");
	});
});
