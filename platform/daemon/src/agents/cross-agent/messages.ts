import type { ReadScope } from "../../recall/scope/read-scope";
import { randomUUID } from "node:crypto";
import type { WriteAuthor } from "../../auth/audit-owner";
import {
	type AgentPresenceContext,
	type AgentPresenceContextPatch,
	applyContextDefaults,
	cloneContext,
	mergePresenceContext,
} from "./context";
import { agentMessageReadPredicate, persistAgentMessage, readdressAgentMessages } from "./message-owner";
import { type DbAccessor, getDbAccessor, hasDbAccessor, type ReadDb, type WriteDb } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { ownerRun } from "../../db/owner/sql";

export { type AcpRelayRequest, type AcpRelayResult, relayMessageViaAcp } from "./acp";

export type AgentMessageType = "assist_request" | "decision_update" | "info" | "question";

export type AgentMessageDeliveryPath = "local" | "acp";
export type AgentMessageDeliveryStatus = "queued" | "delivered" | "failed";
export type AgentMessageDeliveryState = "pending" | "in_flight" | "indeterminate" | "delivered" | "failed";

export interface AgentPresence {
	readonly key: string;
	readonly sessionKey?: string;
	readonly agentId: string;
	readonly harness: string;
	readonly project?: string;
	readonly runtimePath?: "plugin" | "legacy";
	readonly provider?: string;
	readonly startedAt: string;
	readonly lastSeenAt: string;
	readonly context?: AgentPresenceContext;
	readonly contextUpdatedAt?: string;
}

export interface UpsertAgentPresenceInput {
	readonly sessionKey?: string;
	readonly agentId?: string;
	readonly harness: string;
	readonly project?: string;
	readonly runtimePath?: "plugin" | "legacy";
	readonly provider?: string;
	readonly persistent?: boolean;
	readonly context?: AgentPresenceContextPatch;
	readonly contextDefaults?: AgentPresenceContextPatch;
}

export interface ListAgentPresenceOptions {
	readonly allowedAgentIds?: ReadonlySet<string> | null;
	readonly agentId?: string;
	readonly includeSelf?: boolean;
	readonly sessionKey?: string;
	readonly project?: string;
	readonly limit?: number;
}

interface MutableAgentPresence {
	key: string;
	sessionKey?: string;
	agentId: string;
	harness: string;
	project?: string;
	runtimePath?: "plugin" | "legacy";
	provider?: string;
	persistent: boolean;
	startedAt: string;
	lastSeenAt: string;
	context?: AgentPresenceContext;
	contextUpdatedAt?: string;
}

export interface AgentMessage {
	readonly id: string;
	readonly createdAt: string;
	readonly expiresAt: string;
	readonly fromAgentId: string;
	readonly fromSessionKey?: string;
	readonly toAgentId?: string;
	readonly toSessionKey?: string;
	readonly toSessionAgentId?: string;
	readonly content: string;
	readonly type: AgentMessageType;
	readonly broadcast: boolean;
	readonly deliveryPath: AgentMessageDeliveryPath;
	readonly deliveryStatus: AgentMessageDeliveryStatus;
	readonly deliveryState: AgentMessageDeliveryState;
	readonly deliveryAttemptId?: string;
	readonly deliveryAttempts: number;
	readonly deliveryAttemptStartedAt?: string;
	readonly deliveryUpdatedAt?: string;
	readonly deliveryError?: string;
	readonly deliveryReceipt?: Record<string, unknown>;
	readonly acknowledgedAt?: string;
}

export interface CrossAgentMessageRow {
	readonly id: string;
	readonly created_at: string;
	readonly expires_at: string;
	readonly from_agent_id: string;
	readonly from_session_key: string | null;
	readonly to_agent_id: string | null;
	readonly to_session_key: string | null;
	readonly to_session_agent_id: string | null;
	readonly content: string;
	readonly message_type: AgentMessageType;
	readonly broadcast: number;
	readonly delivery_path: AgentMessageDeliveryPath;
	readonly delivery_status: AgentMessageDeliveryStatus;
	readonly delivery_error: string | null;
	readonly delivery_receipt_json: string | null;
	readonly acknowledged_at: string | null;
	readonly delivery_state: AgentMessageDeliveryState;
	readonly delivery_attempt_id: string | null;
	readonly delivery_attempts: number;
	readonly delivery_lease_token: string | null;
	readonly delivery_lease_expires_at: string | null;
	readonly delivery_attempt_started_at: string | null;
	readonly delivery_updated_at: string | null;
	readonly acp_base_url: string | null;
	readonly acp_target_agent_name: string | null;
	readonly acp_timeout_ms: number | null;
	readonly acp_metadata_json: string | null;
}

export interface CreateAgentMessageInput {
	readonly author?: WriteAuthor;
	readonly fromAgentId?: string;
	readonly fromSessionKey?: string;
	readonly toAgentId?: string;
	readonly toSessionKey?: string;
	readonly content: string;
	readonly type?: AgentMessageType;
	readonly broadcast?: boolean;
	readonly deliveryPath?: AgentMessageDeliveryPath;
	readonly deliveryStatus?: AgentMessageDeliveryStatus;
	readonly deliveryError?: string;
	readonly deliveryReceipt?: Record<string, unknown>;
	readonly acpBaseUrl?: string;
	readonly acpTargetAgentName?: string;
	readonly acpTimeoutMs?: number;
	readonly acpMetadata?: Record<string, unknown>;
	readonly sessionTargets?: "sender" | "any";
}

export interface ListAgentMessageOptions {
	readonly readScope: ReadScope;
	readonly messageId?: string;
	readonly allAgents?: boolean;
	readonly agentId?: string;
	readonly sessionKey?: string;
	readonly since?: string;
	readonly includeSent?: boolean;
	readonly includeBroadcast?: boolean;
	readonly unreadOnly?: boolean;
	readonly limit?: number;
	readonly offset?: number;
	readonly order?: "asc" | "desc";
}

export interface AgentMessagePage {
	readonly items: readonly AgentMessage[];
	readonly count: number;
	readonly total: number;
	readonly unreadCount: number;
	readonly limit: number;
	readonly offset: number;
	readonly hasMore: boolean;
}

export interface AcknowledgeAgentMessageInput {
	readonly readScope: ReadScope;
	readonly messageId: string;
	readonly agentId?: string;
	readonly sessionKey?: string;
}

export interface AcknowledgeAgentMessageResult {
	readonly messageId: string;
	readonly agentId: string;
	readonly acknowledgedAt: string;
	readonly alreadyAcknowledged: boolean;
}

export class AgentMessageNotFoundError extends Error {
	constructor(messageId: string) {
		super(
			`Cross-agent message not found or not visible: ${messageId}. A message sent to one session needs that session's key.`,
		);
		this.name = "AgentMessageNotFoundError";
	}
}

export { AgentMessageCapacityError } from "./message-owner";

export interface AgentPresenceEvent {
	readonly type: "presence";
	readonly action: "upsert" | "remove";
	readonly presence: AgentPresence;
	readonly activeCount: number;
	readonly timestamp: string;
}

export interface AgentMessageEvent {
	readonly type: "message";
	readonly message: AgentMessage;
	readonly timestamp: string;
}

export type CrossAgentEvent = AgentPresenceEvent | AgentMessageEvent;

const PRESENCE_STALE_MS = 4 * 60 * 60 * 1000;
export const PERSISTENT_PRESENCE_STALE_MS = 6 * 60 * 1000;
const MAX_CONTINUED_SESSIONS = 10_000;
const AGENT_MESSAGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MESSAGE_LIMIT = 100;
const MAX_MESSAGE_LIMIT = 500;
const MAX_MESSAGE_CONTENT_CHARS = 65_536;
const ACP_RELAY_LEASE_MS = 150_000;
const ACP_PENDING_GRACE_MS = 30_000;
const ACP_MAX_RETRY_ATTEMPTS = 3;

const presenceByKey = new Map<string, MutableAgentPresence>();
const continuedSessions = new Map<string, string>();
let presenceTrackedSinceMs = Date.now();
const subscribers = new Set<(event: CrossAgentEvent) => void>();

function normalizeText(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneDeliveryReceipt(value: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	if (!value) return undefined;

	try {
		if (typeof globalThis.structuredClone === "function") {
			const cloned = globalThis.structuredClone(value);
			return isRecord(cloned) ? cloned : undefined;
		}

		const cloned = JSON.parse(JSON.stringify(value));
		return isRecord(cloned) ? cloned : undefined;
	} catch {
		return undefined;
	}
}

function serializeDeliveryReceipt(value: Record<string, unknown> | undefined): string | null {
	const cloned = cloneDeliveryReceipt(value);
	return cloned ? JSON.stringify(cloned) : null;
}

function parseDeliveryReceipt(value: string | null): Record<string, unknown> | undefined {
	if (!value) return undefined;
	try {
		const parsed: unknown = JSON.parse(value);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function sessionPresenceKey(agentId: string, sessionKey: string): string {
	return `session:${encodeURIComponent(agentId)}:${sessionKey}`;
}

function presenceKey(input: UpsertAgentPresenceInput): string {
	const sessionKey = normalizeText(input.sessionKey);
	if (sessionKey) return sessionPresenceKey(normalizeText(input.agentId) ?? "default", sessionKey);

	const agentId = normalizeText(input.agentId) ?? "default";
	const harness = normalizeText(input.harness) ?? "unknown";
	const project = normalizeText(input.project) ?? "*";
	return `ephemeral:${encodeURIComponent(agentId)}:${encodeURIComponent(harness)}:${encodeURIComponent(project)}`;
}

function clonePresence(presence: MutableAgentPresence): AgentPresence {
	return {
		key: presence.sessionKey ? `session:${presence.sessionKey}` : presence.key,
		sessionKey: presence.sessionKey,
		agentId: presence.agentId,
		harness: presence.harness,
		project: presence.project,
		runtimePath: presence.runtimePath,
		provider: presence.provider,
		startedAt: presence.startedAt,
		lastSeenAt: presence.lastSeenAt,
		...(presence.context ? { context: cloneContext(presence.context) } : {}),
		...(presence.contextUpdatedAt ? { contextUpdatedAt: presence.contextUpdatedAt } : {}),
	};
}

function applyPresenceContext(
	presence: MutableAgentPresence,
	input: { readonly context?: AgentPresenceContextPatch; readonly contextDefaults?: AgentPresenceContextPatch },
	now: string,
): void {
	const defaults = applyContextDefaults(presence.context, input.contextDefaults);
	const explicit = input.context;
	if (!explicit && !defaults) return;
	const before = JSON.stringify(cloneContext(presence.context) ?? null);
	const merged = mergePresenceContext(mergePresenceContext(presence.context, defaults), explicit);
	if (JSON.stringify(cloneContext(merged) ?? null) === before) return;
	if (merged) presence.context = merged;
	else delete presence.context;
	presence.contextUpdatedAt = now;
}

function emit(event: CrossAgentEvent): void {
	for (const subscriber of subscribers) {
		try {
			subscriber(event);
		} catch {}
	}
}

function parseIsoTimestamp(value: string | undefined): number | null {
	if (!value) return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function prunePresence(nowMs = Date.now()): void {
	const nowIso = new Date(nowMs).toISOString();
	for (const [key, presence] of presenceByKey.entries()) {
		const seenAt = parseIsoTimestamp(presence.lastSeenAt);
		const staleMs = presence.persistent ? PERSISTENT_PRESENCE_STALE_MS : PRESENCE_STALE_MS;
		if (seenAt !== null && nowMs - seenAt <= staleMs) continue;

		presenceByKey.delete(key);
		emit({
			type: "presence",
			action: "remove",
			presence: clonePresence(presence),
			activeCount: presenceByKey.size,
			timestamp: nowIso,
		});
	}
}

function pruneExpiredMessages(db: WriteDb, now: string): void {
	db.prepare(
		"DELETE FROM cross_agent_message_wakes WHERE message_id IN (SELECT id FROM cross_agent_messages WHERE expires_at <= ?)",
	).run(now);
	db.prepare("DELETE FROM cross_agent_messages WHERE expires_at <= ?").run(now);
}

function agentForSession(sessionKey: string, namespace: string | undefined): string | undefined {
	if (namespace) return presenceByKey.has(sessionPresenceKey(namespace, sessionKey)) ? namespace : undefined;
	const agents = [...presenceByKey.values()].filter((presence) => presence.sessionKey === sessionKey);
	return agents.length === 1 ? agents[0]?.agentId : undefined;
}

function sessionKeysForAgent(agentId: string): readonly string[] {
	return [...presenceByKey.values()].flatMap((presence) =>
		presence.agentId === agentId && presence.sessionKey !== undefined ? [presence.sessionKey] : [],
	);
}

function departedSessionsKnown(): boolean {
	return Date.now() - presenceTrackedSinceMs > PERSISTENT_PRESENCE_STALE_MS;
}

function belongsToAnotherSession(message: {
	readonly agentId: string;
	readonly toSessionKey: string;
	readonly sessionKey: string | undefined;
}): boolean {
	if (message.toSessionKey === message.sessionKey) return false;
	return !departedSessionsKnown() || presenceByKey.has(sessionPresenceKey(message.agentId, message.toSessionKey));
}

export function currentSessionKey(sessionKey: string, namespace: string | undefined): string {
	const agents = namespace ? [namespace] : [...new Set([...presenceByKey.values()].map((entry) => entry.agentId))];
	const successors = new Set(
		agents.flatMap((agentId) => {
			const successor = continuedSessions.get(sessionPresenceKey(agentId, sessionKey));
			return successor === undefined ? [] : [successor];
		}),
	);
	const [only] = successors;
	return successors.size === 1 && only !== undefined ? only : sessionKey;
}

export async function continueAgentSession(input: {
	readonly agentId: string;
	readonly fromSessionKey: string;
	readonly toSessionKey: string;
}): Promise<void> {
	const from = normalizeText(input.fromSessionKey);
	const to = normalizeText(input.toSessionKey);
	if (!from || !to || from === to) return;
	const key = sessionPresenceKey(input.agentId, from);
	if (continuedSessions.get(key) === to) return;
	const now = new Date().toISOString();
	const prefix = sessionPresenceKey(input.agentId, "");
	const earlier = [...continuedSessions].filter(([entry, successor]) => successor === from && entry.startsWith(prefix));
	for (const [entry] of earlier) continuedSessions.set(entry, to);
	continuedSessions.delete(sessionPresenceKey(input.agentId, to));
	removeAgentPresence(from, input.agentId);
	continuedSessions.set(key, to);
	try {
		await readdressAgentMessages({ agentId: input.agentId, from, to, now });
	} catch (error) {
		continuedSessions.delete(key);
		throw error;
	}
	const oldest = continuedSessions.keys().next().value;
	if (continuedSessions.size > MAX_CONTINUED_SESSIONS && oldest !== undefined) continuedSessions.delete(oldest);
}

export const INACTIVE_TARGET_SESSION = "target session is not active; use toAgentId for durable delivery";

export function isDirectAgentMessage(message: AgentMessage): boolean {
	return message.deliveryPath === "local" && !message.broadcast && (!!message.toAgentId || !!message.toSessionKey);
}

export function getAgentPresenceForSessionAgent(sessionKey: string, agentId: string): AgentPresence | null {
	const normalized = normalizeText(sessionKey);
	const normalizedAgent = normalizeText(agentId);
	if (!normalized || !normalizedAgent) return null;
	prunePresence();
	const presence = presenceByKey.get(sessionPresenceKey(normalizedAgent, normalized));
	return presence ? clonePresence(presence) : null;
}

export function listAgentPresenceForSession(sessionKey: string): AgentPresence[] {
	const normalized = normalizeText(sessionKey);
	if (!normalized) return [];
	prunePresence();
	return [...presenceByKey.values()]
		.filter((presence) => presence.sessionKey === normalized)
		.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
		.map(clonePresence);
}

export function isMessageVisibleToAgent(
	message: AgentMessage,
	options: {
		readonly agentId?: string;
		readonly sessionKey?: string;
		readonly includeBroadcast?: boolean;
		readonly includeSent?: boolean;
	},
): boolean {
	const agentId = normalizeText(options.agentId);
	const sessionKey = normalizeText(options.sessionKey);
	const owner = message.toSessionAgentId;
	if (message.toSessionKey) {
		if (message.toSessionKey === sessionKey && (!owner || owner === agentId)) return true;
		prunePresence();
		if (
			agentId &&
			owner === agentId &&
			(!sessionKey || !belongsToAnotherSession({ agentId, toSessionKey: message.toSessionKey, sessionKey }))
		) {
			return true;
		}
	}
	if (agentId && message.toAgentId === agentId) return true;
	if (options.includeBroadcast !== false && message.broadcast) {
		return options.includeSent === true || !agentId || message.fromAgentId !== agentId;
	}
	return (
		options.includeSent === true &&
		!!agentId &&
		message.fromAgentId === agentId &&
		(!sessionKey || !message.fromSessionKey || message.fromSessionKey === sessionKey)
	);
}

export function upsertAgentPresence(input: UpsertAgentPresenceInput): AgentPresence {
	prunePresence();

	const key = presenceKey(input);
	const now = new Date().toISOString();
	const sessionKey = normalizeText(input.sessionKey);
	const agentId = normalizeText(input.agentId) ?? "default";
	const harness = normalizeText(input.harness) ?? "unknown";
	const project = normalizeText(input.project);
	const provider = normalizeText(input.provider);

	continuedSessions.delete(key);
	const existing = presenceByKey.get(key);
	if (existing) {
		existing.sessionKey = sessionKey;
		existing.agentId = agentId;
		existing.harness = harness;
		existing.project = project;
		existing.runtimePath = input.runtimePath;
		existing.provider = provider;
		existing.persistent = input.persistent ?? existing.persistent;
		existing.lastSeenAt = now;
		applyPresenceContext(existing, input, now);

		const out = clonePresence(existing);
		emit({
			type: "presence",
			action: "upsert",
			presence: out,
			activeCount: presenceByKey.size,
			timestamp: now,
		});
		return out;
	}

	const created: MutableAgentPresence = {
		key,
		sessionKey,
		agentId,
		harness,
		project,
		runtimePath: input.runtimePath,
		provider,
		persistent: input.persistent === true,
		startedAt: now,
		lastSeenAt: now,
	};
	applyPresenceContext(created, input, now);
	presenceByKey.set(key, created);

	const out = clonePresence(created);
	emit({
		type: "presence",
		action: "upsert",
		presence: out,
		activeCount: presenceByKey.size,
		timestamp: now,
	});
	return out;
}

export function touchAgentPresence(
	sessionKey: string,
	agentId: string,
	contextInput: {
		readonly context?: AgentPresenceContextPatch;
		readonly contextDefaults?: AgentPresenceContextPatch;
		readonly persistent?: boolean;
	} = {},
): AgentPresence | null {
	const normalized = normalizeText(sessionKey);
	if (!normalized) return null;
	prunePresence();
	const presence = presenceByKey.get(sessionPresenceKey(agentId, normalized));
	if (!presence) return null;
	const now = new Date().toISOString();
	presence.lastSeenAt = now;
	presence.persistent = contextInput.persistent ?? presence.persistent;
	applyPresenceContext(presence, contextInput, now);
	return clonePresence(presence);
}

export function removeAgentPresence(sessionKey: string, agentId?: string): boolean {
	const normalized = normalizeText(sessionKey);
	if (!normalized) return false;
	prunePresence();
	const keys =
		agentId === undefined
			? [...presenceByKey.entries()].filter(([, presence]) => presence.sessionKey === normalized).map(([key]) => key)
			: [sessionPresenceKey(agentId, normalized)];
	let removed = false;
	for (const key of keys) {
		const existing = presenceByKey.get(key);
		if (!existing) continue;
		presenceByKey.delete(key);
		removed = true;
		emit({
			type: "presence",
			action: "remove",
			presence: clonePresence(existing),
			activeCount: presenceByKey.size,
			timestamp: new Date().toISOString(),
		});
	}
	return removed;
}

export function listAgentPresence(options: ListAgentPresenceOptions = {}): AgentPresence[] {
	prunePresence();

	const agentId = normalizeText(options.agentId);
	const sessionKey = normalizeText(options.sessionKey);
	const project = normalizeText(options.project);
	const includeSelf = options.includeSelf !== false;
	const limit = options.limit && options.limit > 0 ? options.limit : 50;

	const allowed = options.allowedAgentIds;
	return [...presenceByKey.values()]
		.filter((presence) => {
			if (allowed && !allowed.has(presence.agentId)) return false;
			if (project && presence.project !== project) return false;
			if (!agentId) return true;
			if (includeSelf) return true;
			if (presence.agentId !== agentId) return true;
			if (sessionKey && presence.sessionKey && presence.sessionKey !== sessionKey) return true;
			return false;
		})
		.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
		.slice(0, limit)
		.map(clonePresence);
}

export function rowToAgentMessage(row: CrossAgentMessageRow): AgentMessage {
	return {
		id: row.id,
		createdAt: row.created_at,
		expiresAt: row.expires_at,
		fromAgentId: row.from_agent_id,
		fromSessionKey: row.from_session_key ?? undefined,
		toAgentId: row.to_agent_id ?? undefined,
		toSessionKey: row.to_session_key ?? undefined,
		toSessionAgentId: row.to_session_agent_id ?? undefined,
		content: row.content,
		type: row.message_type,
		broadcast: row.broadcast === 1,
		deliveryPath: row.delivery_path,
		deliveryStatus: row.delivery_status,
		deliveryState: row.delivery_state,
		deliveryAttemptId: row.delivery_attempt_id ?? undefined,
		deliveryAttempts: row.delivery_attempts,
		deliveryAttemptStartedAt: row.delivery_attempt_started_at ?? undefined,
		deliveryUpdatedAt: row.delivery_updated_at ?? undefined,
		deliveryError: row.delivery_error ?? undefined,
		deliveryReceipt: parseDeliveryReceipt(row.delivery_receipt_json),
		acknowledgedAt: row.acknowledged_at ?? undefined,
	};
}

function clampLimit(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_MESSAGE_LIMIT;
	return Math.max(1, Math.min(MAX_MESSAGE_LIMIT, Math.round(value)));
}

function clampOffset(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return 0;
	return Math.max(0, Math.round(value));
}

interface MessageQuery {
	readonly join: string;
	readonly where: string;
	readonly args: readonly unknown[];
	readonly agentId?: string;
}

function buildMessageQuery(options: ListAgentMessageOptions, now: string): MessageQuery | null {
	prunePresence();
	const agentId = normalizeText(options.agentId);
	const sessionKey = normalizeText(options.sessionKey);
	const includeSent = options.includeSent === true;
	const includeBroadcast = options.includeBroadcast !== false;
	const visibility: string[] = [];
	const visibilityArgs: unknown[] = [];

	if (sessionKey) {
		if (agentId) {
			visibility.push("(m.to_session_key = ? AND (m.to_session_agent_id IS NULL OR m.to_session_agent_id = ?))");
			visibilityArgs.push(sessionKey, agentId);
		} else {
			visibility.push("m.to_session_key = ?");
			visibilityArgs.push(sessionKey);
		}
	}
	if (agentId) {
		visibility.push("m.to_agent_id = ?");
		visibilityArgs.push(agentId);
		const activeSessions = sessionKeysForAgent(agentId);
		if (!sessionKey) {
			visibility.push(
				"m.to_session_agent_id = ?",
				`(m.to_session_agent_id IS NULL AND m.to_session_key IN (${activeSessions.map(() => "?").join(", ")}))`,
			);
			visibilityArgs.push(agentId, ...activeSessions);
		} else if (departedSessionsKnown()) {
			visibility.push(
				`(m.to_session_agent_id = ? AND m.to_session_key NOT IN (${activeSessions.map(() => "?").join(", ")}))`,
			);
			visibilityArgs.push(agentId, ...activeSessions);
		}
	}
	if (includeBroadcast) {
		if (agentId && !includeSent) {
			visibility.push("(m.broadcast = 1 AND m.from_agent_id <> ?)");
			visibilityArgs.push(agentId);
		} else {
			visibility.push("m.broadcast = 1");
		}
	}
	if (includeSent && agentId) {
		visibility.push(
			sessionKey
				? "(m.from_agent_id = ? AND (m.from_session_key IS NULL OR m.from_session_key = ?))"
				: "m.from_agent_id = ?",
		);
		visibilityArgs.push(agentId, ...(sessionKey ? [sessionKey] : []));
	}
	const allAgents = options.allAgents === true;
	if (allAgents) {
		visibility.length = 0;
		visibilityArgs.length = 0;
		visibility.push("1 = 1");
	}
	if (visibility.length === 0) return null;

	if (!options.readScope) throw new Error("read_scope_required");
	const predicate = agentMessageReadPredicate(options.readScope);
	const filters = ["m.expires_at > ?", `(${visibility.join(" OR ")})`];
	const args: unknown[] = [now, ...visibilityArgs, ...predicate.args];
	filters.push(`(1=1 ${predicate.sql})`);
	if (options.messageId) {
		filters.push("m.id=?");
		args.push(options.messageId);
	}
	const sinceMs = parseIsoTimestamp(options.since);
	if (sinceMs !== null) {
		filters.push("m.created_at >= ?");
		args.push(new Date(sinceMs).toISOString());
	}
	if (options.unreadOnly === true) {
		filters.push("r.acknowledged_at IS NULL");
	}

	if (allAgents) {
		return {
			join: "LEFT JOIN cross_agent_message_receipts r ON r.message_id = m.id AND r.agent_id = COALESCE(m.to_session_agent_id, m.to_agent_id)",
			where: filters.join(" AND "),
			args,
			agentId,
		};
	}
	return {
		join: agentId
			? "LEFT JOIN cross_agent_message_receipts r ON r.message_id = m.id AND r.agent_id = ?"
			: "LEFT JOIN cross_agent_message_receipts r ON 1 = 0",
		where: filters.join(" AND "),
		args: agentId ? [agentId, ...args] : args,
		agentId,
	};
}

function countRows(db: ReadDb, query: MessageQuery): number {
	const row = db
		.prepare(`SELECT COUNT(*) AS total FROM cross_agent_messages m ${query.join} WHERE ${query.where}`)
		.get(...query.args) as { total?: number } | null | undefined;
	return typeof row?.total === "number" ? row.total : 0;
}

function unreadCount(db: ReadDb, options: ListAgentMessageOptions, now: string): number {
	const query = buildMessageQuery({ ...options, includeSent: false, unreadOnly: true }, now);
	return query ? countRows(db, query) : 0;
}

export function buildAgentMessageRow(input: CreateAgentMessageInput): CrossAgentMessageRow {
	prunePresence();
	const content = normalizeText(input.content);
	if (!content) throw new Error("content is required");
	if (content.length > MAX_MESSAGE_CONTENT_CHARS) {
		throw new Error(`content must be ${MAX_MESSAGE_CONTENT_CHARS} characters or fewer`);
	}

	const fromAgentId = normalizeText(input.fromAgentId) ?? "default";
	const toAgentId = normalizeText(input.toAgentId);
	const requestedSessionKey = normalizeText(input.toSessionKey);
	const namespace = toAgentId ?? (input.sessionTargets === "any" ? undefined : fromAgentId);
	const toSessionKey = requestedSessionKey && currentSessionKey(requestedSessionKey, namespace);
	const toSessionAgentId = toSessionKey ? agentForSession(toSessionKey, namespace) : undefined;
	const broadcast = input.broadcast === true;
	const deliveryPath = input.deliveryPath ?? "local";
	if (deliveryPath === "local" && !broadcast && !toAgentId && !toSessionKey) {
		throw new Error("target required for local delivery (toAgentId, toSessionKey, or broadcast=true)");
	}
	if (deliveryPath === "local" && toSessionKey && !toSessionAgentId) {
		throw new Error(INACTIVE_TARGET_SESSION);
	}

	const nowMs = Date.now();
	const now = new Date(nowMs).toISOString();
	const expiresAt = new Date(nowMs + AGENT_MESSAGE_RETENTION_MS).toISOString();
	const row: CrossAgentMessageRow = {
		id: randomUUID(),
		created_at: now,
		expires_at: expiresAt,
		from_agent_id: fromAgentId,
		from_session_key: normalizeText(input.fromSessionKey) ?? null,
		to_agent_id: deliveryPath === "local" && toSessionKey ? null : (toAgentId ?? null),
		to_session_key: toSessionKey ?? null,
		to_session_agent_id: toSessionAgentId ?? null,
		content,
		message_type: input.type ?? "info",
		broadcast: broadcast ? 1 : 0,
		delivery_path: deliveryPath,
		delivery_status: input.deliveryStatus ?? "delivered",
		delivery_state: deliveryPath === "acp" ? "pending" : "delivered",
		delivery_attempt_id: randomUUID(),
		delivery_attempts: 0,
		delivery_lease_token: null,
		delivery_lease_expires_at: null,
		delivery_attempt_started_at: null,
		delivery_updated_at: now,
		delivery_error: normalizeText(input.deliveryError) ?? null,
		delivery_receipt_json: serializeDeliveryReceipt(input.deliveryReceipt),
		acp_base_url: normalizeText(input.acpBaseUrl) ?? null,
		acp_target_agent_name: normalizeText(input.acpTargetAgentName) ?? null,
		acp_timeout_ms:
			typeof input.acpTimeoutMs === "number" && Number.isFinite(input.acpTimeoutMs)
				? Math.round(input.acpTimeoutMs)
				: null,
		acp_metadata_json: serializeDeliveryReceipt(input.acpMetadata),
		acknowledged_at: null,
	};

	return row;
}
export function publishAgentMessage(row: CrossAgentMessageRow): AgentMessage {
	const out = rowToAgentMessage(row);
	emit({ type: "message", message: out, timestamp: row.created_at });
	return out;
}
export const createAgentMessage = createAgentMessageAsync;
export async function createAgentMessageAsync(input: CreateAgentMessageInput): Promise<AgentMessage> {
	const row = buildAgentMessageRow(input);
	await persistAgentMessage(row, input.author);
	return publishAgentMessage(row);
}

export class AgentMessageDeliveryLeaseError extends Error {
	constructor(messageId: string) {
		super(`ACP delivery lease was lost for message ${messageId}`);
		this.name = "AgentMessageDeliveryLeaseError";
	}
}

export interface AcpDeliveryAttempt {
	readonly message: AgentMessage;
	readonly leaseToken: string;
	readonly idempotencyKey: string;
	readonly request: {
		readonly baseUrl: string;
		readonly targetAgentName: string;
		readonly content: string;
		readonly fromAgentId: string;
		readonly fromSessionKey?: string;
		readonly metadata?: Readonly<Record<string, unknown>>;
		readonly timeoutMs?: number;
	};
}

function readMessageRow(db: ReadDb | WriteDb, messageId: string, scope?: ReadScope): CrossAgentMessageRow | null {
	const predicate = scope ? agentMessageReadPredicate(scope) : { sql: "", args: [] };
	return (
		(db
			.prepare(`SELECT m.*, NULL AS acknowledged_at FROM cross_agent_messages m WHERE m.id = ? ${predicate.sql}`)
			.get(messageId, ...predicate.args) as CrossAgentMessageRow | null | undefined) ?? null
	);
}

function buildAcpAttempt(row: CrossAgentMessageRow): AcpDeliveryAttempt {
	const baseUrl = normalizeText(row.acp_base_url ?? undefined);
	const targetAgentName = normalizeText(row.acp_target_agent_name ?? undefined);
	const attemptId = normalizeText(row.delivery_attempt_id ?? undefined);
	const leaseToken = normalizeText(row.delivery_lease_token ?? undefined);
	if (!baseUrl || !targetAgentName || !attemptId || !leaseToken) {
		throw new Error("ACP delivery attempt is missing durable target or lease state");
	}
	return {
		message: rowToAgentMessage(row),
		leaseToken,
		idempotencyKey: `signet-acp-${attemptId}`,
		request: {
			baseUrl,
			targetAgentName,
			content: row.content,
			fromAgentId: row.from_agent_id,
			fromSessionKey: row.from_session_key ?? undefined,
			metadata: parseDeliveryReceipt(row.acp_metadata_json),
			timeoutMs: row.acp_timeout_ms ?? undefined,
		},
	};
}

export function claimAcpMessageDelivery(input: {
	readonly readScope: ReadScope;
	readonly messageId: string;
	readonly agentId?: string;
	readonly retryIndeterminate?: boolean;
	readonly nowMs?: number;
}): AcpDeliveryAttempt {
	const messageId = normalizeText(input.messageId);
	if (!messageId) throw new Error("messageId is required");
	const agentId = normalizeText(input.agentId);
	const nowMs = input.nowMs ?? Date.now();
	const now = new Date(nowMs).toISOString();
	const leaseExpiresAt = new Date(nowMs + ACP_RELAY_LEASE_MS).toISOString();
	const leaseToken = randomUUID();
	const allowedState = input.retryIndeterminate ? "indeterminate" : "pending";
	let attempt: AcpDeliveryAttempt | null = null;
	if (!input.readScope) throw new Error("read_scope_required");
	const predicate = agentMessageReadPredicate(input.readScope);

	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withWriteTx migration site
	getDbAccessor().withWriteTx((db: WriteDb) => {
		const result = db
			.prepare(
				`UPDATE cross_agent_messages AS m
				 SET delivery_state = 'in_flight', delivery_status = 'queued',
				     delivery_attempts = delivery_attempts + 1,
				     delivery_lease_token = ?, delivery_lease_expires_at = ?,
				     delivery_attempt_started_at = ?, delivery_updated_at = ?
				 WHERE id = ? AND delivery_path = 'acp'
				   AND delivery_state = ? AND delivery_attempts < ?
				   AND (delivery_lease_expires_at IS NULL OR delivery_lease_expires_at <= ?) ${predicate.sql}`,
			)
			.run(
				leaseToken,
				leaseExpiresAt,
				now,
				now,
				messageId,
				allowedState,
				ACP_MAX_RETRY_ATTEMPTS,
				now,
				...predicate.args,
			);
		if (result.changes !== 1) {
			const row = readMessageRow(db, messageId, input.readScope);
			if (row == null) throw new AgentMessageNotFoundError(messageId);
			if (row.delivery_state === "in_flight") throw new Error("ACP delivery is already active");
			if (row.delivery_attempts >= ACP_MAX_RETRY_ATTEMPTS) throw new Error("ACP retry limit reached");
			throw new Error(`ACP delivery is not ${allowedState}`);
		}
		const row = readMessageRow(db, messageId, input.readScope);
		if (row == null) throw new AgentMessageNotFoundError(messageId);
		if (agentId && row.from_agent_id !== agentId) throw new AgentMessageNotFoundError(messageId);
		attempt = buildAcpAttempt(row);
	}, "db:cross-agent.acp-delivery.claim");
	if (attempt == null) throw new AgentMessageNotFoundError(messageId);
	return attempt;
}

export function completeAcpMessageDelivery(
	messageId: string,
	leaseToken: string,
	input: {
		readonly status: "delivered" | "failed" | "indeterminate";
		readonly error?: string;
		readonly receipt?: Record<string, unknown>;
	},
): AgentMessage {
	const normalizedId = normalizeText(messageId);
	const normalizedToken = normalizeText(leaseToken);
	if (!normalizedId) throw new Error("messageId is required");
	if (!normalizedToken) throw new Error("leaseToken is required");
	const now = new Date().toISOString();
	let updated: AgentMessage | null = null;
	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withWriteTx migration site
	getDbAccessor().withWriteTx((db: WriteDb) => {
		const result = db
			.prepare(
				`UPDATE cross_agent_messages
				 SET delivery_state = ?, delivery_status = ?, delivery_error = ?,
				     delivery_receipt_json = ?, delivery_lease_token = NULL,
				     delivery_lease_expires_at = NULL, delivery_updated_at = ?
				 WHERE id = ? AND delivery_state = 'in_flight' AND delivery_lease_token = ?`,
			)
			.run(
				input.status,
				input.status === "delivered" ? "delivered" : input.status === "failed" ? "failed" : "queued",
				normalizeText(input.error) ?? null,
				serializeDeliveryReceipt(input.receipt),
				now,
				normalizedId,
				normalizedToken,
			);
		if (result.changes !== 1) throw new AgentMessageDeliveryLeaseError(normalizedId);
		const row = readMessageRow(db, normalizedId);
		if (row == null) throw new AgentMessageNotFoundError(normalizedId);
		updated = rowToAgentMessage(row);
	}, "db:cross-agent.acp-delivery.complete");
	if (updated == null) throw new AgentMessageNotFoundError(normalizedId);
	emit({ type: "message", message: updated, timestamp: now });
	return updated;
}

export function updateAgentMessageDelivery(
	messageId: string,
	input: {
		readonly status: AgentMessageDeliveryStatus;
		readonly error?: string;
		readonly receipt?: Record<string, unknown>;
	},
): AgentMessage {
	const normalizedId = normalizeText(messageId);
	if (!normalizedId) throw new Error("messageId is required");
	let updated: AgentMessage | null = null;
	const state: AgentMessageDeliveryState =
		input.status === "delivered" ? "delivered" : input.status === "failed" ? "failed" : "pending";
	const now = new Date().toISOString();
	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withWriteTx migration site
	getDbAccessor().withWriteTx((db: WriteDb) => {
		db.prepare(
			`UPDATE cross_agent_messages
			 SET delivery_status = ?, delivery_state = ?, delivery_error = ?,
			     delivery_receipt_json = ?, delivery_lease_token = NULL,
			     delivery_lease_expires_at = NULL, delivery_updated_at = ?
			 WHERE id = ?`,
		).run(
			input.status,
			state,
			normalizeText(input.error) ?? null,
			serializeDeliveryReceipt(input.receipt),
			now,
			normalizedId,
		);
		const row = readMessageRow(db, normalizedId);
		if (row == null) throw new AgentMessageNotFoundError(normalizedId);
		updated = rowToAgentMessage(row);
	}, "db:cross-agent.message-delivery.update");
	if (updated == null) throw new AgentMessageNotFoundError(normalizedId);
	emit({ type: "message", message: updated, timestamp: now });
	return updated;
}

export async function reconcileAcpDeliveries(
	accessor: DbAccessor = getDbAccessor(),
	nowMs = Date.now(),
): Promise<number> {
	const now = new Date(nowMs).toISOString();
	const pendingCutoff = new Date(nowMs - ACP_PENDING_GRACE_MS).toISOString();
	const owner = await getDbOwnerForAccessor(accessor);
	const result = await ownerRun(
		owner,
		`UPDATE cross_agent_messages
		 SET delivery_state = 'indeterminate', delivery_status = 'queued',
		     delivery_error = CASE
		       WHEN delivery_state = 'in_flight' THEN 'ACP relay interrupted; remote outcome is unknown'
		       ELSE 'ACP relay was queued but never started'
		     END,
		     delivery_lease_token = NULL, delivery_lease_expires_at = NULL,
		     delivery_updated_at = ?
		 WHERE delivery_path = 'acp'
		   AND ((delivery_state = 'in_flight' AND delivery_lease_expires_at <= ?)
		     OR (delivery_state = 'pending' AND delivery_updated_at <= ?))`,
		[now, now, pendingCutoff],
		{
			operation: "cross-agent.reconcile-acp-deliveries",
			lane: "write",
			workloadClass: "foreground",
			deadlineMs: 30_000,
			estimatedWorkUnits: 20,
		},
	);
	return result.changes;
}

export function listAgentMessagePage(options: ListAgentMessageOptions): AgentMessagePage {
	const now = new Date().toISOString();
	const limit = clampLimit(options.limit);
	const offset = clampOffset(options.offset);
	const query = buildMessageQuery(options, now);
	if (!query) {
		return { items: [], count: 0, total: 0, unreadCount: 0, limit, offset, hasMore: false };
	}

	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
	return getDbAccessor().withReadDb((db: ReadDb) => {
		const total = countRows(db, query);
		const unread = options.unreadOnly === true ? total : unreadCount(db, options, now);
		const order = options.order === "asc" ? "ASC" : "DESC";
		const rows = db
			.prepare(
				`SELECT m.*, r.acknowledged_at
				 FROM cross_agent_messages m
				 ${query.join}
				 WHERE ${query.where}
				 ORDER BY m.created_at ${order}, m.rowid ${order}
				 LIMIT ? OFFSET ?`,
			)
			.all<CrossAgentMessageRow>(...query.args, limit, offset);
		const items = rows.map(rowToAgentMessage);
		return {
			items,
			count: items.length,
			total,
			unreadCount: unread,
			limit,
			offset,
			hasMore: offset + items.length < total,
		};
	}, "db:cross-agent.message-page.read");
}

export function listAgentMessages(options: ListAgentMessageOptions): AgentMessage[] {
	return [...listAgentMessagePage(options).items];
}

export function acknowledgeAgentMessage(input: AcknowledgeAgentMessageInput): AcknowledgeAgentMessageResult {
	const messageId = normalizeText(input.messageId);
	if (!messageId) throw new Error("messageId is required");
	const agentId = normalizeText(input.agentId) ?? "default";
	const sessionKey = normalizeText(input.sessionKey);
	const now = new Date().toISOString();

	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withWriteTx migration site
	return getDbAccessor().withWriteTx((db: WriteDb) => {
		pruneExpiredMessages(db, now);
		const query = buildMessageQuery(
			{
				readScope: input.readScope,
				agentId,
				sessionKey,
				includeBroadcast: true,
				includeSent: false,
			},
			now,
		);
		if (!query) throw new AgentMessageNotFoundError(messageId);
		const row = db
			.prepare(
				`SELECT m.*, r.acknowledged_at
				 FROM cross_agent_messages m
				 ${query.join}
				 WHERE m.id = ? AND ${query.where}`,
			)
			.get(...query.args.slice(0, query.agentId ? 1 : 0), messageId, ...query.args.slice(query.agentId ? 1 : 0)) as
			| CrossAgentMessageRow
			| null
			| undefined;
		if (row == null) throw new AgentMessageNotFoundError(messageId);
		if (row.acknowledged_at) {
			return { messageId, agentId, acknowledgedAt: row.acknowledged_at, alreadyAcknowledged: true };
		}
		if (
			row.to_session_key !== null &&
			row.to_session_agent_id === agentId &&
			belongsToAnotherSession({ agentId, toSessionKey: row.to_session_key, sessionKey })
		) {
			throw new AgentMessageNotFoundError(messageId);
		}

		db.prepare(
			`INSERT INTO cross_agent_message_receipts (message_id, agent_id, acknowledged_at)
			 VALUES (?, ?, ?)
			 ON CONFLICT(message_id, agent_id) DO NOTHING`,
		).run(messageId, agentId, now);
		const receipt = db
			.prepare(
				`SELECT acknowledged_at FROM cross_agent_message_receipts
				 WHERE message_id = ? AND agent_id = ?`,
			)
			.get(messageId, agentId) as { acknowledged_at?: string } | null | undefined;
		const acknowledgedAt = receipt?.acknowledged_at;
		if (!acknowledgedAt) throw new Error("Failed to persist cross-agent acknowledgement");
		return { messageId, agentId, acknowledgedAt, alreadyAcknowledged: false };
	}, "db:cross-agent.message.acknowledge");
}

export function subscribeCrossAgentEvents(subscriber: (event: CrossAgentEvent) => void): () => void {
	subscribers.add(subscriber);
	return () => {
		subscribers.delete(subscriber);
	};
}
export function clearAllPresence(): number {
	const now = new Date().toISOString();
	let count = 0;
	for (const [, presence] of presenceByKey) {
		emit({
			type: "presence",
			action: "remove",
			presence: clonePresence(presence),
			activeCount: presenceByKey.size - count - 1,
			timestamp: now,
		});
		count++;
	}
	presenceByKey.clear();
	continuedSessions.clear();
	presenceTrackedSinceMs = Date.now();
	return count;
}

export function resetCrossAgentStateForTest(): void {
	subscribers.clear();
	clearAllPresence();
	presenceTrackedSinceMs = 0;
	if (!hasDbAccessor()) return;
	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withWriteTx migration site
	getDbAccessor().withWriteTx((db: WriteDb) => {
		db.prepare("DELETE FROM cross_agent_message_wakes").run();
		db.prepare("DELETE FROM cross_agent_message_receipts").run();
		db.prepare("DELETE FROM cross_agent_messages").run();
	}, "db:cross-agent.test-state.reset");
}
