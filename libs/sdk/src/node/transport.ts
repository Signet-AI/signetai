import { resolveSignetDaemonUrl } from "@signet/core/daemon-url";
import { randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import {
	SignetError,
	SignetApiError,
	SignetCredentialError,
	SignetNetworkError,
	SignetTimeoutError,
	SignetUnauthorizedError,
} from "../errors.js";
import { SignetClient } from "../index.js";
import { abortable, requestSignal, SignetTransport, type RequestOptions, type TransportConfig } from "../transport.js";
import {
	DurableOutbox,
	deliveryPath,
	captureDeliveryHeaders,
	DELIVERY_SCOPE_HEADERS,
	type FlushOptions,
	type UploadCheckpoint,
	type OutboxEntry,
	type OutboxFlushResult,
} from "./outbox.js";
import type { ResolvedTarget } from "./target.js";
import { captureHookTranscript, hasTranscriptPath } from "./hook-transcript.js";
import { nativeHookBoundary, type HookLifecycleMapping } from "../hook-lifecycle.js";
import type { StorageOptions } from "./storage.js";

export interface NodeTransportOptions
	extends StorageOptions,
		Omit<TransportConfig, "baseUrl" | "credentialProvider" | "cookieAuth"> {
	readonly deliveryPaths?: readonly string[];
	readonly hookLifecycle?: HookLifecycleMapping;
}
export class NodeTransport extends SignetTransport {
	readonly outbox: DurableOutbox;
	private readonly deliveryPaths: ReadonlySet<string>;
	private readonly options: Omit<NodeTransportOptions, "env">;
	constructor(
		private readonly target: ResolvedTarget,
		options: NodeTransportOptions = {},
	) {
		const { env, ...runtimeOptions } = options;
		super({ ...runtimeOptions, baseUrl: target.url });
		this.options = runtimeOptions;
		if (new URL(target.url).origin !== target.origin) throw new Error("Target origin does not match URL");
		const url = resolveSignetDaemonUrl({ env: {}, configUrl: target.url });
		this.target = { ...target, url, origin: new URL(url).origin };
		this.outbox = new DurableOutbox(this.target.origin, { env, harness: target.harness ?? "cli" });
		this.deliveryPaths = new Set(["/api/hooks/session-end", ...(options.deliveryPaths ?? [])]);
		for (const path of this.deliveryPaths) deliveryPath(path);
	}
	private async send<T>(
		method: string,
		path: string,
		opts: RequestOptions,
		capturedHeaders?: Readonly<Record<string, string>>,
		upload?: OutboxEntry["upload"],
		checkpoint?: UploadCheckpoint,
	): Promise<T> {
		let current = upload;
		const save = checkpoint
			? async (state: NonNullable<OutboxEntry["upload"]>) => {
					await checkpoint(state);
					current = state;
				}
			: undefined;
		for (const recovering of [false, true]) {
			try {
				return await this.sendAttempt<T>(method, path, opts, capturedHeaders, current, save);
			} catch (error) {
				const baseMismatch =
					error instanceof SignetApiError &&
					error.status === 409 &&
					typeof error.body === "object" &&
					error.body !== null &&
					"reason" in error.body &&
					error.body.reason === "transcript_base_mismatch";
				if (
					error instanceof SignetApiError &&
					error.status >= 400 &&
					error.status < 500 &&
					![401, 408, 429].includes(error.status) &&
					current?.uploadId
				) {
					try {
						await this.sendAttempt(
							"DELETE",
							`/api/hooks/session-end/uploads/${current.uploadId}`,
							{ ...opts, body: undefined, rawBody: undefined },
							capturedHeaders,
						);
					} catch (cleanupError) {
						if (!(cleanupError instanceof SignetApiError) || cleanupError.status !== 404) throw cleanupError;
					}
				}
				if (
					!(error instanceof SignetApiError) ||
					(error.status !== 422 && !baseMismatch) ||
					path !== "/api/hooks/session-end" ||
					!current ||
					!save
				)
					throw error;
				if (recovering && baseMismatch) throw error;
				if (recovering)
					throw new SignetError(
						"Upload checksum failed after recovery; original transcript retained",
						"transcript_upload_checksum_failed",
					);
				await save({
					...current,
					uploadId: null,
					receivedBytes: 0,
					...(baseMismatch
						? {
								baseOffset: 0,
								baseSha256: createHash("sha256").digest("hex"),
								totalBytes: current.totalBytes + (current.baseOffset ?? 0),
								sha256: current.sourceSha256 ?? current.sha256,
							}
						: {}),
				});
			}
		}
		throw new SignetError("Upload recovery exhausted", "transcript_upload_checksum_failed");
	}
	private async sendAttempt<T>(
		method: string,
		path: string,
		opts: RequestOptions,
		capturedHeaders?: Readonly<Record<string, string>>,
		upload?: OutboxEntry["upload"],
		checkpoint?: UploadCheckpoint,
		forceBytes = false,
	): Promise<T> {
		let acceptSnapshot: ((value: unknown) => Promise<void>) | undefined;
		const remote = this.target.remote || forceBytes;
		const hook =
			method.toUpperCase() === "POST" &&
			path.startsWith("/api/hooks/") &&
			!path.startsWith("/api/hooks/session-end/uploads");

		if (hook && remote) {
			try {
				opts = {
					...opts,
					body: await captureHookTranscript(
						path,
						opts.body,
						opts.signal,
						checkpoint
							? {
									state: upload,
									origin: this.target.origin,
									snapshotDirectory: join(this.outbox.directory, ".transcript-snapshots"),
									onPrepared: (accept) => {
										acceptSnapshot = accept;
									},
									checkpoint,
									request: (method, path, step) =>
										this.send(
											method,
											path,
											{
												...opts,
												...step,
												body: step.body,
												rawBody: step.rawBody,
												headers: { ...opts.headers, ...step.headers },
											},
											capturedHeaders,
										),
								}
							: undefined,
					),
				};
			} catch (error) {
				if (error instanceof SignetError || opts.signal?.aborted) throw error;
				throw new SignetError(
					error instanceof Error ? error.message : "Transcript capture failed",
					"transcript_capture_failed",
				);
			}
		}
		let used: string | null = null;
		let acquired = false;
		const callHeaders = new Headers(opts.headers);
		const fixed = new Headers(this.options.headers);
		if (capturedHeaders !== undefined) {
			for (const key of DELIVERY_SCOPE_HEADERS) {
				fixed.delete(key);
				callHeaders.delete(key);
			}
			for (const [key, value] of Object.entries(capturedHeaders)) fixed.set(key, value);
		}
		const transport = new SignetTransport({
			...this.options,
			headers: Object.fromEntries(fixed),
			baseUrl: this.target.url,
			credentialProvider: async () => {
				used = await this.target.credential.get(opts);
				acquired = true;
				return used;
			},
		});
		try {
			const value = await transport.request<T>(method, path, { ...opts, headers: Object.fromEntries(callHeaders) });
			await acceptSnapshot?.(value);
			return value;
		} catch (error) {
			if (
				hook &&
				!remote &&
				hasTranscriptPath(opts.body) &&
				error instanceof SignetApiError &&
				typeof error.body === "object" &&
				error.body !== null &&
				((error.status === 403 && "reason" in error.body && error.body.reason === "host_operation_local_only") ||
					(error.status === 400 &&
						"error" in error.body &&
						error.body.error === "Provide transcriptUpload instead of transcript or transcriptPath"))
			) {
				return this.sendAttempt<T>(method, path, opts, capturedHeaders, upload, checkpoint, true);
			}
			if (
				!acquired ||
				used === null ||
				!(error instanceof SignetUnauthorizedError) ||
				error.reason !== "expired" ||
				!this.target.credential.refresh
			)
				throw error;
			try {
				const refresh = this.target.credential.refresh(used, opts);
				if (opts.signal) await abortable(refresh, opts.signal);
				else await refresh;
			} catch (failure) {
				if (opts.signal?.aborted) {
					if (opts.signal.reason instanceof Error && opts.signal.reason.name === "TimeoutError")
						throw new SignetTimeoutError(opts.timeoutMs ?? this.options.timeoutMs ?? 10_000);
					throw new SignetNetworkError("Request cancelled", new Error("cancelled"));
				}
				if (failure instanceof SignetError) throw failure;
				throw new SignetCredentialError(failure);
			}
			const value = await transport.request<T>(method, path, { ...opts, headers: Object.fromEntries(callHeaders) });
			await acceptSnapshot?.(value);
			return value;
		}
	}
	private hookBody(method: string, path: string, opts: RequestOptions): unknown {
		if (
			!this.target.remote ||
			method.toUpperCase() !== "POST" ||
			path !== "/api/hooks/session-end" ||
			typeof opts.body !== "object" ||
			opts.body === null ||
			Array.isArray(opts.body)
		)
			return opts.body;
		const body: Record<string, unknown> = { ...opts.body };
		if (typeof body.harness !== "string") return body;
		const event = opts.nativeHookEvent ?? (typeof body.reason === "string" ? body.reason : "");
		const boundary = nativeHookBoundary(this.options.hookLifecycle, event);
		if (boundary) {
			if (body.boundary !== undefined && body.boundary !== boundary)
				throw new SignetError(
					"Native hook boundary conflicts with the capture declaration",
					"native_hook_boundary_mismatch",
				);
			body.boundary = boundary;
		}
		return body;
	}
	override async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
		const scope = requestSignal(opts, this.options.timeoutMs);
		const headers = new Headers(opts.headers);
		const delivery = method.toUpperCase() === "POST" && this.deliveryPaths.has(path);
		if (method.toUpperCase() === "POST" && this.deliveryPaths.has(path.split(/[?#]/, 1)[0] ?? "") && !delivery)
			throw new TypeError("Durable delivery scope must be in the JSON body");
		if (delivery && !headers.has("idempotency-key")) headers.set("idempotency-key", randomUUID());
		const request = {
			...opts,
			headers: Object.fromEntries(headers),
			signal: scope.signal,
			deadline: Date.now() + scope.timeoutMs,
		};
		try {
			const body = this.hookBody(method, path, request);
			const scopedRequest = { ...request, body };
			let result: T;
			if (delivery) {
				if (
					Object.keys(opts.query ?? {}).length ||
					[...headers.keys()].some(
						(key) => key !== "idempotency-key" && !DELIVERY_SCOPE_HEADERS.some((name) => name === key),
					)
				)
					throw new TypeError(
						"Durable delivery scope and provenance must be in the JSON body or fixed transport headers",
					);
				const captured = new Headers(this.options.headers);
				for (const [key, value] of headers) captured.set(key, value);
				const delivered = await this.outbox.deliver(
					{
						method: "POST",
						path,
						body: body ?? null,
						headers: captureDeliveryHeaders(Object.fromEntries(captured)),
						idempotencyKey: headers.get("idempotency-key") ?? undefined,
					},
					(entry, checkpoint) =>
						this.send<T>(method, path, { ...scopedRequest, body: entry.body }, entry.headers, entry.upload, checkpoint),
					request,
				);
				result = delivered.value;
				if (delivered.cleanupError) {
					return result;
				}
			} else result = await this.send<T>(method, path, scopedRequest);
			if (delivery) await this.flush({ signal: scope.signal, deadline: request.deadline });
			return result;
		} finally {
			scope.cleanup();
		}
	}
	async flush(options?: FlushOptions): Promise<OutboxFlushResult> {
		return this.outbox.flush(
			(entry, control, checkpoint) =>
				this.send(
					entry.method,
					entry.path,
					{ ...control, body: entry.body, headers: { "Idempotency-Key": entry.idempotencyKey } },
					entry.headers,
					entry.upload,
					checkpoint,
				),
			{ ...options, origin: this.target.origin, harness: this.target.harness ?? "cli" },
		);
	}
}
export function createNodeClient(target: ResolvedTarget, options?: NodeTransportOptions): SignetClient {
	return new SignetClient({ transport: new NodeTransport(target, options) });
}
