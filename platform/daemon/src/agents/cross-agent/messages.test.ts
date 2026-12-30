import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeCrossAgentFixture, createAgentMessage } from "./__tests__/cross-agent-fixture";
import {
	acknowledgeAgentMessage,
	buildAgentMessageRow,
	claimAcpMessageDelivery,
	clearAllPresence,
	completeAcpMessageDelivery,
	continueAgentSession,
	isMessageVisibleToAgent,
	listAgentMessagePage,
	listAgentMessages,
	getAgentPresenceForSessionAgent,
	listAgentPresence,
	PERSISTENT_PRESENCE_STALE_MS,
	reconcileAcpDeliveries,
	relayMessageViaAcp,
	removeAgentPresence,
	resetCrossAgentStateForTest,
	subscribeCrossAgentEvents,
	touchAgentPresence,
	updateAgentMessageDelivery,
	upsertAgentPresence,
} from "./messages";

let tempDir = "";
let dbPath = "";

beforeEach(async () => {
	tempDir = mkdtempSync(join(tmpdir(), "signet-cross-agent-"));
	dbPath = join(tempDir, "memory.db");
	await initTestDbAccessor(dbPath, { agentsDir: tempDir });
	resetCrossAgentStateForTest();
});

afterEach(async () => {
	resetCrossAgentStateForTest();
	await closeCrossAgentFixture();
	rmSync(tempDir, { recursive: true, force: true });
});

describe("cross-agent presence", () => {
	it("upserts and lists peer sessions while excluding self", () => {
		upsertAgentPresence({
			sessionKey: "sess-a",
			agentId: "alpha",
			harness: "openclaw",
			project: "/repo",
		});
		upsertAgentPresence({
			sessionKey: "sess-b",
			agentId: "beta",
			harness: "opencode",
			project: "/repo",
		});

		const peers = listAgentPresence({
			agentId: "alpha",
			sessionKey: "sess-a",
			includeSelf: false,
		});

		expect(peers.length).toBe(1);
		expect(peers[0]?.agentId).toBe("beta");
		expect(peers[0]?.sessionKey).toBe("sess-b");
	});

	it("touches and removes session presence", () => {
		upsertAgentPresence({
			sessionKey: "sess-x",
			agentId: "alpha",
			harness: "openclaw",
		});

		const touched = touchAgentPresence("sess-x", "alpha");
		expect(touched).not.toBeNull();
		expect(touched?.agentId).toBe("alpha");

		const removed = removeAgentPresence("sess-x", "alpha");
		expect(removed).toBe(true);
		expect(listAgentPresence().length).toBe(0);
	});

	it("keeps presence for an identical session key separate per agent", () => {
		upsertAgentPresence({ sessionKey: "shared", agentId: "alpha", harness: "codex", project: "a" });
		upsertAgentPresence({ sessionKey: "shared", agentId: "beta", harness: "codex", project: "b" });
		expect(getAgentPresenceForSessionAgent("shared", "alpha")?.project).toBe("a");
		expect(getAgentPresenceForSessionAgent("shared", "beta")?.project).toBe("b");
		expect(removeAgentPresence("shared", "alpha")).toBe(true);
		expect(getAgentPresenceForSessionAgent("shared", "alpha")).toBeNull();
		expect(getAgentPresenceForSessionAgent("shared", "beta")?.key).toBe("session:shared");
	});

	it("keeps ephemeral presence keys distinct when fields include colons", () => {
		upsertAgentPresence({
			agentId: "foo:bar",
			harness: "baz",
			project: "/repo",
		});
		upsertAgentPresence({
			agentId: "foo",
			harness: "bar:baz",
			project: "/repo",
		});

		expect(listAgentPresence().length).toBe(2);
	});
});

describe("cross-agent messages", () => {
	it("pages all agents' direct and broadcast messages without changing the default inbox", async () => {
		await createAgentMessage({ fromAgentId: "alpha", toAgentId: "beta", content: "first" });
		await createAgentMessage({ fromAgentId: "beta", toAgentId: "alpha", content: "second" });
		await createAgentMessage({ fromAgentId: "gamma", broadcast: true, content: "broadcast" });
		expect(
			listAgentMessagePage({
				readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
				agentId: "owner",
				includeBroadcast: false,
			}).total,
		).toBe(0);
		const first = listAgentMessagePage({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "owner",
			allAgents: true,
			limit: 2,
			order: "asc",
		});
		const second = listAgentMessagePage({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "owner",
			allAgents: true,
			limit: 2,
			offset: 2,
			order: "asc",
		});
		expect(first.total).toBe(3);
		expect(first.hasMore).toBe(true);
		expect([...first.items, ...second.items].map((item) => item.content)).toEqual(["first", "second", "broadcast"]);
	});
	it("stores direct messages and lists inbox for recipient", async () => {
		upsertAgentPresence({
			sessionKey: "sess-a",
			agentId: "alpha",
			harness: "openclaw",
		});
		upsertAgentPresence({
			sessionKey: "sess-b",
			agentId: "beta",
			harness: "opencode",
		});

		await createAgentMessage({
			fromAgentId: "alpha",
			fromSessionKey: "sess-a",
			toAgentId: "beta",
			content: "Need help with migration rollout plan.",
			type: "assist_request",
		});

		const inbox = listAgentMessages({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
		});
		expect(inbox.length).toBe(1);
		expect(inbox[0]?.type).toBe("assist_request");
		expect(inbox[0]?.content).toContain("migration rollout");
	});

	it("does not count outbound-only messages as unread when sent items are included", async () => {
		await createAgentMessage({
			fromAgentId: "alpha",
			toAgentId: "beta",
			content: "outbound",
		});
		const outboundPage = listAgentMessagePage({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "alpha",
			includeSent: true,
		});
		expect(outboundPage.items).toHaveLength(1);
		expect(outboundPage.unreadCount).toBe(0);

		await createAgentMessage({
			fromAgentId: "alpha",
			toAgentId: "alpha",
			content: "self-addressed",
		});
		expect(
			listAgentMessagePage({
				readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
				agentId: "alpha",
				includeSent: true,
			}).unreadCount,
		).toBe(1);
	});

	it("includes broadcast messages in recipient inbox", async () => {
		await createAgentMessage({
			fromAgentId: "alpha",
			content: "CI is currently red on main.",
			broadcast: true,
			type: "decision_update",
		});

		const inbox = listAgentMessages({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
		});
		expect(inbox.length).toBe(1);
		expect(inbox[0]?.broadcast).toBe(true);
	});

	it("allows ACP messages without local target identifiers", async () => {
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			content: "Escalating to external ACP helper.",
			deliveryPath: "acp",
			deliveryStatus: "queued",
		});

		expect(message.deliveryPath).toBe("acp");
		expect(message.toAgentId).toBeUndefined();
		expect(message.toSessionKey).toBeUndefined();
	});

	it("still requires target for local delivery", async () => {
		await expect(
			createAgentMessage({
				fromAgentId: "alpha",
				content: "No recipient should fail.",
				deliveryPath: "local",
			}),
		).rejects.toThrow("target required for local delivery");
	});

	it("persists ACP messages before relay and updates their delivery result", async () => {
		const queued = await createAgentMessage({
			fromAgentId: "alpha",
			content: "relay me",
			deliveryPath: "acp",
			deliveryStatus: "queued",
		});
		expect(queued.deliveryStatus).toBe("queued");

		const delivered = updateAgentMessageDelivery(queued.id, {
			status: "delivered",
			receipt: { status: 201, runId: "run-1" },
		});
		expect(delivered.deliveryStatus).toBe("delivered");
		expect(delivered.deliveryReceipt).toEqual({ status: 201, runId: "run-1" });
		expect(
			listAgentMessages({
				readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
				agentId: "alpha",
				includeSent: true,
			})[0]?.deliveryStatus,
		).toBe("delivered");
	});

	it("rejects unresolved local session targets instead of allowing session-key reassignment leaks", async () => {
		await expect(
			createAgentMessage({
				fromAgentId: "alpha",
				toSessionKey: "absent-session",
				content: "private",
			}),
		).rejects.toThrow("target session is not active");
	});

	it("deep-clones delivery receipts to avoid external mutation", async () => {
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			toAgentId: "beta",
			content: "Receipt immutability check.",
			deliveryReceipt: {
				status: 200,
				nested: { ok: true },
			},
		});

		if (message.deliveryReceipt) {
			message.deliveryReceipt.status = 999;
			message.deliveryReceipt.nested = { ok: false };
		}

		const inbox = listAgentMessages({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
		});
		expect(inbox[0]?.deliveryReceipt).toEqual({
			status: 200,
			nested: { ok: true },
		});
	});

	it("emits events for presence and messages", async () => {
		const seen: string[] = [];
		const unsubscribe = subscribeCrossAgentEvents((event) => {
			seen.push(event.type);
		});

		upsertAgentPresence({
			sessionKey: "sess-a",
			agentId: "alpha",
			harness: "openclaw",
		});
		await createAgentMessage({
			fromAgentId: "alpha",
			toAgentId: "beta",
			content: "status?",
		});

		unsubscribe();
		expect(seen).toEqual(["presence", "message"]);
	});

	it("resolves a bare target session key only in the sender's agent unless any agent is allowed", () => {
		upsertAgentPresence({ sessionKey: "k-bare", agentId: "beta", harness: "pi" });
		const bare = { fromAgentId: "alpha", toSessionKey: "k-bare", content: "x" } as const;
		expect(() => buildAgentMessageRow(bare)).toThrow("target session is not active");
		expect(buildAgentMessageRow({ ...bare, sessionTargets: "any" }).to_session_agent_id).toBe("beta");
		upsertAgentPresence({ sessionKey: "k-bare", agentId: "alpha", harness: "pi" });
		expect(buildAgentMessageRow(bare).to_session_agent_id).toBe("alpha");
		expect(() => buildAgentMessageRow({ ...bare, sessionTargets: "any" })).toThrow("target session is not active");
		const explicit = buildAgentMessageRow({ ...bare, toAgentId: "beta" });
		expect({ agent: explicit.to_agent_id, session: explicit.to_session_agent_id }).toEqual({
			agent: null,
			session: "beta",
		});
		expect(() => buildAgentMessageRow({ ...bare, toAgentId: "gamma" })).toThrow("target session is not active");
	});

	it("keeps session-targeted routing stable if session key is later reused", async () => {
		upsertAgentPresence({
			sessionKey: "sess-reused",
			agentId: "beta",
			harness: "openclaw",
		});
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			toSessionKey: "sess-reused",
			content: "This message should stay with beta.",
		});

		removeAgentPresence("sess-reused", "beta");
		upsertAgentPresence({
			sessionKey: "sess-reused",
			agentId: "gamma",
			harness: "opencode",
		});

		const betaInbox = listAgentMessages({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
		});
		const gammaInbox = listAgentMessages({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "gamma",
		});
		expect(betaInbox.length).toBe(1);
		expect(gammaInbox.length).toBe(0);
		expect(
			isMessageVisibleToAgent(message, {
				agentId: "gamma",
				sessionKey: "sess-reused",
				includeBroadcast: true,
			}),
		).toBe(false);
	});

	it("delivers a session message only to that session while it is active", async () => {
		const readScope = { reach: { kind: "all" }, compartments: "all", projects: null } as const;
		for (const sessionKey of ["sess-target", "sess-other"])
			upsertAgentPresence({ sessionKey, agentId: "beta", harness: "openclaw" });
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			toSessionKey: "sess-target",
			toAgentId: "beta",
			content: "Only for the target session.",
		});
		const unread = (sessionKey: string) =>
			listAgentMessagePage({ readScope, agentId: "beta", sessionKey, unreadOnly: true }).items.map((item) => item.id);

		expect(unread("sess-other")).toEqual([]);
		expect(() =>
			acknowledgeAgentMessage({ readScope, messageId: message.id, agentId: "beta", sessionKey: "sess-other" }),
		).toThrow("not found or not visible");
		expect(unread("sess-target")).toEqual([message.id]);
		expect(listAgentMessages({ readScope, agentId: "beta" }).map((item) => item.id)).toEqual([message.id]);

		removeAgentPresence("sess-target", "beta");
		expect(unread("sess-other")).toEqual([message.id]);
	});

	it("persists unread messages across DB-owner restarts", async () => {
		const { createAgentMessageAsync } = await import("./messages");
		await getDbAccessor().withWriteTxAsync((db) => {
			db.exec(
				"INSERT INTO agents(id,name,created_at,updated_at) VALUES('alpha','Alpha','now','now'),('beta','Beta','now','now')",
			);
		});
		await createAgentMessageAsync({
			fromAgentId: "alpha",
			toAgentId: "beta",
			content: "Durable restart delivery.",
		});

		const { closeDbOwner, dbOwnerQuery, ownerStatement } = await import("../../db/owner/runtime");
		await closeDbAccessor();
		await closeDbOwner();
		await initTestDbAccessor(dbPath, { agentsDir: tempDir });
		expect(
			await dbOwnerQuery(
				ownerStatement("SELECT content FROM cross_agent_messages WHERE to_agent_id = ?", ["beta"], "get"),
				{ operation: "test.message.restart", lane: "read", deadlineMs: 5000 },
			),
		).toEqual({ content: "Durable restart delivery." });

		const inbox = listAgentMessagePage({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			unreadOnly: true,
		});
		expect(inbox.unreadCount).toBe(1);
		expect(inbox.items[0]?.content).toBe("Durable restart delivery.");
	});

	it("acknowledges only visible recipient messages and suppresses unread delivery", async () => {
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			toAgentId: "beta",
			content: "Acknowledge after processing.",
		});

		expect(() =>
			acknowledgeAgentMessage({
				readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
				messageId: message.id,
				agentId: "gamma",
			}),
		).toThrow("not found or not visible");

		const first = acknowledgeAgentMessage({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			messageId: message.id,
			agentId: "beta",
		});
		const retry = acknowledgeAgentMessage({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			messageId: message.id,
			agentId: "beta",
		});
		expect(first.alreadyAcknowledged).toBe(false);
		expect(retry).toEqual({ ...first, alreadyAcknowledged: true });

		const unread = listAgentMessagePage({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
			unreadOnly: true,
		});
		const history = listAgentMessagePage({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "beta",
		});
		expect(unread.items).toEqual([]);
		expect(unread.unreadCount).toBe(0);
		expect(history.items[0]?.acknowledgedAt).toBe(first.acknowledgedAt);
	});
});

describe("messages addressed to one session", () => {
	const readScope = { reach: { kind: "all" }, compartments: "all", projects: null } as const;
	const inbox = (sessionKey?: string, includeSent = false): string[] =>
		listAgentMessages({ readScope, agentId: "alpha", sessionKey, includeSent }).map((message) => message.content);
	const session = (sessionKey: string, persistent = false) =>
		upsertAgentPresence({ sessionKey, agentId: "alpha", harness: "hermes-agent", persistent });
	const sendTo = (toSessionKey: string, content: string) =>
		createAgentMessage({ fromAgentId: "alpha", fromSessionKey: "sender", toSessionKey, content });

	afterEach(() => {
		setSystemTime();
	});

	it("reach only that session, and only it can acknowledge them", async () => {
		for (const key of ["sender", "target", "sibling"]) session(key);
		const message = await sendTo("target", "for target");

		expect(inbox("target")).toEqual(["for target"]);
		expect(inbox("sibling")).toEqual([]);
		expect(inbox()).toEqual(["for target"]);
		expect(isMessageVisibleToAgent(message, { agentId: "alpha", sessionKey: "sibling" })).toBe(false);
		for (const sessionKey of ["sibling", undefined]) {
			expect(() => acknowledgeAgentMessage({ readScope, messageId: message.id, agentId: "alpha", sessionKey })).toThrow(
				"needs that session's key",
			);
		}
		expect(
			acknowledgeAgentMessage({ readScope, messageId: message.id, agentId: "alpha", sessionKey: "target" })
				.alreadyAcknowledged,
		).toBe(false);
	});

	it("fall back to the agent's other sessions once the session is gone", async () => {
		for (const key of ["sender", "target", "sibling"]) session(key);
		const message = await sendTo("target", "orphaned");
		removeAgentPresence("target", "alpha");

		const [seen] = listAgentMessages({ readScope, agentId: "alpha", sessionKey: "sibling" });
		expect(seen).toMatchObject({ content: "orphaned", toSessionKey: "target" });
		expect(isMessageVisibleToAgent(message, { agentId: "alpha", sessionKey: "sibling" })).toBe(true);
		expect(isMessageVisibleToAgent(message, { agentId: "beta", sessionKey: "target" })).toBe(false);
	});

	it("wait for sessions to report back after a daemon restart before falling back", async () => {
		session("target");
		await sendTo("target", "sent before restart");
		const restartedAt = Date.now();
		clearAllPresence();
		session("sibling");
		expect(inbox("sibling")).toEqual([]);
		expect(inbox("target")).toEqual(["sent before restart"]);

		setSystemTime(new Date(restartedAt + PERSISTENT_PRESENCE_STALE_MS + 1_000));
		session("sibling");
		expect(inbox("sibling")).toEqual(["sent before restart"]);
	});

	it("are refused once a session that polls continuously has stopped polling", async () => {
		session("target", true);
		session("quiet");
		setSystemTime(new Date(Date.now() + PERSISTENT_PRESENCE_STALE_MS + 1_000));
		await expect(sendTo("target", "nobody home")).rejects.toThrow("target session is not active");
		expect((await sendTo("quiet", "still here")).toSessionKey).toBe("quiet");
	});

	it("follow a session whose harness gave it a new key", async () => {
		for (const key of ["sender", "first", "sibling"]) session(key);
		await sendTo("first", "sent to the first key");
		session("second");
		await continueAgentSession({ agentId: "alpha", fromSessionKey: "first", toSessionKey: "second" });
		session("third");
		await continueAgentSession({ agentId: "alpha", fromSessionKey: "second", toSessionKey: "third" });

		expect((await sendTo("first", "sent to a retired key")).toSessionKey).toBe("third");
		expect(inbox("third")).toEqual(["sent to a retired key", "sent to the first key"]);
		expect(inbox("sibling")).toEqual([]);
		expect(getAgentPresenceForSessionAgent("first", "alpha")).toBeNull();
	});

	it("are listed as sent only for the session that sent them", async () => {
		for (const key of ["sender", "target", "sibling"]) session(key);
		await sendTo("target", "outbound");
		expect(inbox("sender", true)).toEqual(["outbound"]);
		expect(inbox("sibling", true)).toEqual([]);
	});
});

describe("ACP delivery reconciliation", () => {
	it("rejects ACP claim, completion and updates and skips reconciliation when a participant is fenced", async () => {
		const create = (fromAgentId: string, toAgentId: string) =>
			createAgentMessage({
				fromAgentId,
				toAgentId,
				content: "delivery fence",
				deliveryPath: "acp",
				deliveryStatus: "queued",
				acpBaseUrl: "https://acp.example.com",
				acpTargetAgentName: "helper",
			});
		const pendingSender = await create("alpha", "beta");
		const pendingRecipient = await create("beta", "alpha");
		const leased = await create("beta", "alpha");
		const peer = await create("beta", "gamma");
		const claim = (messageId: string, agentId: string) =>
			claimAcpMessageDelivery({
				readScope: { reach: { kind: "own", agentId }, compartments: "all", projects: null },
				messageId,
				agentId,
				nowMs: 1000,
			});
		const attempt = claim(leased.id, "beta");
		getSyncDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE agents SET archived_at=CURRENT_TIMESTAMP WHERE id='alpha'").run();
		});
		const read = () =>
			getSyncDbAccessor().withReadDb((db) =>
				db
					.prepare("SELECT * FROM cross_agent_messages WHERE id IN (?,?,?) ORDER BY id")
					.all(pendingSender.id, pendingRecipient.id, leased.id),
			);
		const before = read();
		const writes = [
			() => claim(pendingSender.id, "alpha"),
			() => claim(pendingRecipient.id, "beta"),
			() => completeAcpMessageDelivery(leased.id, attempt.leaseToken, { status: "delivered" }),
			() => updateAgentMessageDelivery(pendingRecipient.id, { status: "failed" }),
		];
		for (const write of writes) {
			expect(write).toThrow("agent_write_fenced");
			expect(read()).toEqual(before);
		}
		const later = Date.parse(peer.createdAt) + 200_000;
		expect(await reconcileAcpDeliveries(undefined, later)).toBe(1);
		expect(read()).toEqual(before);
		expect(
			getSyncDbAccessor().withReadDb((db) =>
				db.prepare("SELECT delivery_state FROM cross_agent_messages WHERE id=?").get(peer.id),
			),
		).toEqual({ delivery_state: "indeterminate" });
	});

	it("marks a committed ACP row indeterminate if the process dies before claiming it", async () => {
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			content: "queued before crash",
			deliveryPath: "acp",
			deliveryStatus: "queued",
			acpBaseUrl: "https://acp.example.com",
			acpTargetAgentName: "helper",
		});

		expect(await reconcileAcpDeliveries(undefined, Date.parse(message.createdAt) + 31_000)).toBe(1);
		const recovered = listAgentMessages({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "alpha",
			includeSent: true,
		})[0];
		expect(recovered?.deliveryState).toBe("indeterminate");
		expect(recovered?.deliveryError).toBe("ACP relay was queued but never started");
	});

	it("uses a lease so a second daemon cannot reconcile an active relay", async () => {
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			content: "lease me",
			deliveryPath: "acp",
			deliveryStatus: "queued",
			acpBaseUrl: "https://acp.example.com",
			acpTargetAgentName: "helper",
		});
		const first = claimAcpMessageDelivery({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			messageId: message.id,
			agentId: "alpha",
			nowMs: 1_000,
		});
		expect(await reconcileAcpDeliveries(undefined, 80_000)).toBe(0);
		expect(() =>
			claimAcpMessageDelivery({
				readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
				messageId: message.id,
				agentId: "alpha",
				nowMs: 20_000,
			}),
		).toThrow("already active");
		expect(first.idempotencyKey).toBe(`signet-acp-${message.deliveryAttemptId}`);
		expect(completeAcpMessageDelivery(message.id, first.leaseToken, { status: "delivered" }).deliveryState).toBe(
			"delivered",
		);
	});

	it("marks a fetch-complete but locally-uncommitted relay indeterminate and retries with the same idempotency key", async () => {
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			content: "recover me",
			deliveryPath: "acp",
			deliveryStatus: "queued",
			acpBaseUrl: "https://acp.example.com",
			acpTargetAgentName: "helper",
		});
		const first = claimAcpMessageDelivery({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			messageId: message.id,
			agentId: "alpha",
			nowMs: 1_000,
		});
		expect(await reconcileAcpDeliveries(undefined, 200_000)).toBe(1);
		const indeterminate = listAgentMessages({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			agentId: "alpha",
			includeSent: true,
		})[0];
		expect(indeterminate?.deliveryState).toBe("indeterminate");
		expect(indeterminate?.deliveryStatus).toBe("queued");
		expect(() =>
			claimAcpMessageDelivery({
				readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
				messageId: message.id,
				agentId: "other-agent",
				retryIndeterminate: true,
				nowMs: 101_000,
			}),
		).toThrow();

		const retry = claimAcpMessageDelivery({
			readScope: { reach: { kind: "all" }, compartments: "all", projects: null },
			messageId: message.id,
			agentId: "alpha",
			retryIndeterminate: true,
			nowMs: 201_000,
		});
		expect(retry.idempotencyKey).toBe(first.idempotencyKey);
		expect(retry.message.deliveryAttempts).toBe(2);
	});
});

describe("ACP relay", () => {
	it("posts a run request and returns run id", async () => {
		const originalFetch = globalThis.fetch;
		const capture: { url?: string; body?: string; idempotencyKey?: string } = {};

		globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
			capture.url = typeof input === "string" ? input : input.toString();
			capture.body = typeof init?.body === "string" ? init.body : "";
			capture.idempotencyKey = new Headers(init?.headers).get("Idempotency-Key") ?? undefined;
			return new Response(JSON.stringify({ run_id: "run-123", status: "running" }), {
				status: 201,
				headers: { "Content-Type": "application/json" },
			});
		}) as unknown as typeof fetch;

		const result = await relayMessageViaAcp({
			baseUrl: "https://acp.example.com/",
			targetAgentName: "helper-agent",
			content: "Can you verify this deployment plan?",
			fromAgentId: "alpha",
			fromSessionKey: "sess-a",
			idempotencyKey: "signet-acp-attempt-123",
		});

		globalThis.fetch = originalFetch;

		expect(capture.url).toBe("https://acp.example.com/runs");
		const body = JSON.parse(capture.body ?? "{}");
		expect(body.agent_name).toBe("helper-agent");
		expect(body.input?.[0]?.parts?.[0]?.content).toContain("deployment plan");
		expect(capture.idempotencyKey).toBe("signet-acp-attempt-123");
		expect(result.ok).toBe(true);
		expect(result.runId).toBe("run-123");
	});

	it("treats ACP 5xx responses as indeterminate", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = mock(
			async () =>
				new Response(JSON.stringify({ error: "upstream overloaded" }), {
					status: 503,
					headers: { "Content-Type": "application/json" },
				}),
		) as unknown as typeof fetch;

		try {
			const result = await relayMessageViaAcp({
				baseUrl: "https://acp.example.com/",
				targetAgentName: "helper-agent",
				content: "retry safely",
			});
			expect(result.ok).toBe(false);
			expect(result.indeterminate).toBe(true);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("rejects private ACP origins unless allowlisted", async () => {
		const result = await relayMessageViaAcp({
			baseUrl: "http://localhost:9000/",
			targetAgentName: "helper-agent",
			content: "test",
		});

		expect(result.ok).toBe(false);
		expect(result.error).toContain("allowlisted");
	});

	it("allows allowlisted private ACP origins", async () => {
		const originalFetch = globalThis.fetch;
		const originalAllowlist = process.env.SIGNET_ACP_ALLOWED_ORIGINS;
		const capture: { url?: string } = {};
		process.env.SIGNET_ACP_ALLOWED_ORIGINS = "http://localhost:9000";
		globalThis.fetch = mock(async (input: string | URL | Request) => {
			capture.url = typeof input === "string" ? input : input.toString();
			return new Response(JSON.stringify({ run_id: "run-allowlisted" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as unknown as typeof fetch;

		let result: Awaited<ReturnType<typeof relayMessageViaAcp>> | null = null;
		try {
			result = await relayMessageViaAcp({
				baseUrl: "http://localhost:9000/",
				targetAgentName: "helper-agent",
				content: "allowlisted",
			});
		} finally {
			globalThis.fetch = originalFetch;
			if (originalAllowlist === undefined) {
				delete process.env.SIGNET_ACP_ALLOWED_ORIGINS;
			} else {
				process.env.SIGNET_ACP_ALLOWED_ORIGINS = originalAllowlist;
			}
		}

		expect(result?.ok).toBe(true);
		expect(capture.url).toBe("http://localhost:9000/runs");
	});
});

describe("presence session-key rebind", () => {
	it("keeps the prior owner's presence private when another agent reuses the session key", () => {
		resetCrossAgentStateForTest();
		upsertAgentPresence({
			sessionKey: "k",
			agentId: "a",
			harness: "pi",
			project: "/pa",
			context: { task: "A-PRIVATE", cwd: "/a" },
		});
		const changes: string[] = [];
		const stop = subscribeCrossAgentEvents((event) => {
			if (event.type === "presence") changes.push(`${event.action}:${event.presence.agentId}:${event.activeCount}`);
		});
		const b = upsertAgentPresence({ sessionKey: "k", agentId: "b", harness: "pi" });
		stop();
		expect(changes).toEqual(["upsert:b:2"]);
		expect(b.agentId).toBe("b");
		expect(b.context).toBeUndefined();
		expect(b.contextUpdatedAt).toBeUndefined();
		expect(b.project).toBeUndefined();
		expect(JSON.stringify(b)).not.toContain("A-PRIVATE");
		expect(getAgentPresenceForSessionAgent("k", "a")?.context?.task).toBe("A-PRIVATE");
	});

	it("keeps same-owner context across heartbeats", () => {
		resetCrossAgentStateForTest();
		upsertAgentPresence({ sessionKey: "k", agentId: "a", harness: "pi", context: { task: "keep" } });
		expect(upsertAgentPresence({ sessionKey: "k", agentId: "a", harness: "pi" }).context?.task).toBe("keep");
	});
});
