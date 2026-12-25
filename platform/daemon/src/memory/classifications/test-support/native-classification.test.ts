import { randomUUID } from "node:crypto";
import {
	isolationCall,
	type ClassificationDefinition,
	type ClassificationMutateRequest,
	type ClassificationRead,
	type ClassificationTarget,
	type Connection,
	type IsolationPrincipal,
	type IsolationResponses,
	type RequestedReach,
} from "@signet/core-binding";
import type { ClassificationCall, ClassificationCommand } from "../classifications";
import { classificationFixtureCore } from "./classification-fixture.test";

export interface ClassificationActor {
	readonly userId: string | null;
	readonly groupIds?: readonly string[];
	readonly local?: boolean;
	readonly legacy?: true;
	readonly hostOperator?: boolean;
	readonly compliance?: boolean;
	readonly boundAgentId?: string | null;
	readonly allowedProjects?: readonly string[] | null;
	readonly credential?: string;
}
interface PrincipalRef {
	readonly kind: "user" | "group";
	readonly id: string;
}
interface ReadScopeInput {
	readonly reach?: RequestedReach;
	readonly projects?: readonly string[] | null;
}
export type ClassificationRequest =
	| { readonly op: "record-error"; readonly jobId: string; readonly error: string }
	| { readonly op: "readable" | "visibility"; readonly subject: ClassificationActor }
	| {
			readonly op: "list" | "get";
			readonly actor: ClassificationActor;
			readonly id?: string;
			readonly includePrincipals?: boolean;
	  }
	| {
			readonly op: "create";
			readonly actor: ClassificationActor;
			readonly name: string;
			readonly color: string | null;
			readonly description: string | null;
			readonly audience: readonly PrincipalRef[];
			readonly appliers: readonly PrincipalRef[];
	  }
	| {
			readonly op: "update";
			readonly actor: ClassificationActor;
			readonly id: string;
			readonly name?: string;
			readonly color?: string | null;
			readonly description?: string | null;
			readonly archived?: boolean;
	  }
	| {
			readonly op: "audience" | "appliers";
			readonly actor: ClassificationActor;
			readonly id: string;
			readonly principals: readonly PrincipalRef[];
	  }
	| {
			readonly op: "preview";
			readonly actor: ClassificationActor;
			readonly id: string;
			readonly target: ClassificationTarget;
			readonly scope?: ReadScopeInput;
	  }
	| {
			readonly op: "enqueue";
			readonly actor: ClassificationActor;
			readonly id: string;
			readonly target: ClassificationTarget;
			readonly remove: boolean;
	  }
	| { readonly op: "execute"; readonly jobId: string }
	| { readonly op: "cancel"; readonly actor: ClassificationActor; readonly jobId: string }
	| {
			readonly op: "items";
			readonly actor: ClassificationActor;
			readonly id: string;
			readonly cursor: string | null;
			readonly scope?: ReadScopeInput;
	  }
	| {
			readonly op: "rebuild";
			readonly agentId?: string;
			readonly cursor?: { readonly table: number; readonly rowid: number; readonly updated: number };
	  }
	| { readonly op: "recover"; readonly cursor?: string };

export function classificationPrincipal(db: Connection, actor: ClassificationActor | undefined): IsolationPrincipal {
	if (!actor || actor.local) return { kind: "local" };
	if (actor.legacy)
		return {
			kind: "legacy",
			credential: { kind: "token", id: actor.credential ?? "legacy" },
			role: "member",
			permissions: ["remember", "recall", "modify"],
			boundAgentId: actor.boundAgentId ?? null,
			allowedProjects: actor.allowedProjects ? [...actor.allowedProjects] : null,
		};
	if (!actor.userId) return { kind: "hostOperator", uid: 1000, username: "host" };
	db.prepare("UPDATE organization SET claimed_at=COALESCE(claimed_at,'2020-01-01T00:00:00.000Z') WHERE id=1").run();
	db.prepare("INSERT OR IGNORE INTO users(id,username,display_name,role,status) VALUES(?,?,?,'member','active')").run(
		actor.userId,
		actor.userId,
		actor.userId,
	);
	db.prepare("UPDATE users SET status='active' WHERE id=? AND status IS NULL").run(actor.userId);
	if (actor.compliance) db.prepare("UPDATE users SET compliance=1 WHERE id=?").run(actor.userId);
	const session = `fixture-${actor.userId}`;
	db.prepare(
		"INSERT OR IGNORE INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES(?,?,'browser','h','2099-01-01T00:00:00.000Z')",
	).run(session, actor.userId);
	return {
		kind: "user",
		userId: actor.userId,
		credential: { kind: "session", id: session },
		role: "admin",
		permissions: [
			"remember",
			"recall",
			"modify",
			"forget",
			"recover",
			"documents",
			...(actor.compliance ? (["classify", "audit"] as const) : []),
		],
		compliance: actor.compliance === true,
		sessionId: session,
		sourceKeyId: null,
		boundAgentId: actor.boundAgentId ?? null,
		allowedProjects: actor.allowedProjects ? [...actor.allowedProjects] : null,
	};
}

function stamp() {
	return { requestId: `fixture-${randomUUID()}`, now: new Date().toISOString() };
}

function mutate(db: Connection, payload: ClassificationMutateRequest) {
	return isolationCall(classificationFixtureCore(db), "classification.mutate", payload);
}

function read(
	db: Connection,
	principal: IsolationPrincipal,
	scope: ReadScopeInput | undefined,
	body: ClassificationRead,
) {
	return isolationCall(classificationFixtureCore(db), "classification.read", {
		reader: {
			principal,
			requestedReach: scope?.reach ?? { kind: "all" },
			projects: scope?.projects ? [...scope.projects] : null,
			now: new Date().toISOString(),
		},
		read: body,
	});
}

function jobPrincipal(db: Connection, jobId: string): IsolationPrincipal {
	const row = db
		.prepare(
			"SELECT COALESCE(json_extract(params_json,'$.target.agentId'),json_extract(params_json,'$.agentId')) AS agent FROM org_jobs WHERE id=? AND json_valid(params_json)",
		)
		.get<{ agent: string | null }>(jobId);
	return row?.agent ? { kind: "systemJob", jobId, agentId: row.agent } : { kind: "local" };
}

function text(value: string | null | undefined) {
	if (value === undefined) return null;
	return value === null ? { kind: "clear" as const } : { kind: "set" as const, value };
}

export function definitionRow(row: ClassificationDefinition) {
	return {
		id: row.id,
		name: row.name,
		color: row.color,
		description: row.description,
		created_by: row.createdBy,
		created_at: row.createdAt,
		updated_at: row.updatedAt,
		archived_at: row.archivedAt,
		...(row.audience ? { audience: row.audience, appliers: row.appliers } : {}),
	};
}

export function executeClassification(db: Connection, request: ClassificationRequest): unknown {
	switch (request.op) {
		case "create": {
			const principal = classificationPrincipal(db, request.actor);
			const response = mutate(db, {
				op: "create",
				...stamp(),
				principal,
				name: request.name,
				color: request.color,
				description: request.description,
				audience: [...request.audience],
				appliers: [...request.appliers],
			});
			return response.result;
		}
		case "update":
			mutate(db, {
				op: "update",
				...stamp(),
				principal: classificationPrincipal(db, request.actor),
				id: request.id,
				name: request.name ?? null,
				color: text(request.color),
				description: text(request.description),
				archived: request.archived ?? null,
			});
			return { ok: true };
		case "audience":
		case "appliers":
			mutate(db, {
				op: request.op,
				...stamp(),
				principal: classificationPrincipal(db, request.actor),
				id: request.id,
				principals: [...request.principals],
			});
			return { ok: true };
		case "enqueue": {
			const response = mutate(db, {
				op: "enqueue",
				...stamp(),
				principal: classificationPrincipal(db, request.actor),
				id: request.id,
				target: request.target,
				remove: request.remove,
			});
			if (response.op !== "enqueue") throw new Error("classification_response_mismatch");
			return { jobId: response.result.jobId };
		}
		case "execute": {
			const principal = jobPrincipal(db, request.jobId);
			try {
				const response = mutate(db, { op: "execute", ...stamp(), principal, jobId: request.jobId });
				if (response.op !== "execute") throw new Error("classification_response_mismatch");
				const { status, phase, updated } = response.result;
				return {
					status,
					...(phase ? { phase } : {}),
					...(updated === undefined || updated === null ? {} : { updated }),
				};
			} catch (error) {
				const row = db.prepare("SELECT status FROM org_jobs WHERE id=?").get<{ status: string }>(request.jobId);
				if (row?.status === "pending")
					mutate(db, {
						op: "record-error",
						...stamp(),
						principal,
						jobId: request.jobId,
						error: error instanceof Error ? error.message : String(error),
					});
				throw error;
			}
		}
		case "cancel":
			return mutate(db, {
				op: "cancel",
				...stamp(),
				principal: classificationPrincipal(db, request.actor),
				jobId: request.jobId,
			}).result;
		case "record-error":
			return mutate(db, {
				op: "record-error",
				...stamp(),
				principal: jobPrincipal(db, request.jobId),
				jobId: request.jobId,
				error: request.error,
			}).result;
		case "rebuild":
			return mutate(db, {
				op: "rebuild",
				...stamp(),
				principal: { kind: "local" },
				agentId: request.agentId ?? null,
				cursor: request.cursor ?? null,
			}).result;
		case "recover": {
			const response = mutate(db, {
				op: "recover",
				...stamp(),
				principal: { kind: "local" },
				cursor: request.cursor ?? null,
			});
			if (response.op !== "recover") throw new Error("classification_response_mismatch");
			return { jobs: response.result.jobs.map((job) => job.jobId), nextCursor: response.result.nextCursor };
		}
		case "list": {
			const response = read(db, classificationPrincipal(db, request.actor), undefined, {
				op: "list",
				includePrincipals: request.includePrincipals === true,
			});
			if (response.op !== "list") throw new Error("classification_response_mismatch");
			return response.result.map(definitionRow);
		}
		case "get": {
			const response = read(db, classificationPrincipal(db, request.actor), undefined, {
				op: "get",
				id: request.id ?? "",
				includePrincipals: request.includePrincipals === true,
			});
			if (response.op !== "get") throw new Error("classification_response_mismatch");
			return definitionRow(response.result);
		}
		case "preview":
			return read(db, classificationPrincipal(db, request.actor), request.scope, {
				op: "preview",
				id: request.id,
				target: request.target,
			}).result;
		case "items": {
			const response = read(db, classificationPrincipal(db, request.actor), request.scope, {
				op: "items",
				id: request.id,
				cursor: request.cursor,
			});
			if (response.op !== "items") throw new Error("classification_response_mismatch");
			return {
				items: response.result.items.map((item) => ({
					target_kind: item.targetKind,
					target_id: item.targetId,
					agent_id: item.agentId,
					...(item.memory !== null || item.targetKind === "memory" ? { memory: item.memory } : {}),
				})),
				nextCursor: response.result.nextCursor,
			};
		}
		case "readable":
		case "visibility": {
			const subject = request.subject;
			const principal = subject.hostOperator
				? classificationPrincipal(db, { userId: null })
				: classificationPrincipal(db, subject);
			const response = read(db, principal, undefined, { op: request.op });
			if (request.op === "visibility" && subject.local) return { compartments: "all" };
			return response.result;
		}
	}
}

export function fixtureCall(db: Connection): ClassificationCall {
	const handle = classificationFixtureCore(db);
	return async <C extends ClassificationCommand>(command: C) =>
		handle.call<IsolationResponses[C["op"]]>(
			command.op,
			command.payload,
			"requestId" in command.payload ? command.payload.requestId : undefined,
		);
}
