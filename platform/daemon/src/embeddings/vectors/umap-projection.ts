import { runProjectionWorker } from "./projection-worker-client";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { UMAP } from "umap-js";
import type { ProjectionInputRow, ProjectionQuery, ReaderInput } from "@signet/core-binding";
import type { ReadDb, WriteDb } from "../../db/owner/accessor";
let nativeKnn: typeof import("@signet/native") | null = null;
try {
	const esmRequire = createRequire(import.meta.url);
	nativeKnn = esmRequire("@signet/native");
} catch {}

export interface ProjectionNode {
	readonly authorUserId?: string | null;
	readonly id: string;
	readonly x: number;
	readonly y: number;
	readonly z?: number;
	readonly content: string;
	readonly who: string;
	readonly importance: number;
	readonly type: string;
	readonly tags: readonly string[];
	readonly pinned: boolean;
	readonly sourceType: string;
	readonly sourceId: string;
	readonly createdAt: string;
}

export interface ProjectionResult {
	readonly nodes: readonly ProjectionNode[];
	readonly edges: readonly [number, number][];
}

export interface ProjectionQueryResult {
	readonly result: ProjectionResult;
	readonly total: number;
	readonly count: number;
	readonly limit: number;
	readonly offset: number;
	readonly hasMore: boolean;
}

export interface CachedProjection {
	readonly result: ProjectionResult;
	readonly embeddingCount: number;
	readonly cachedAt: string;
}

const SCALE = 420;
const KNN_K = 4;
const KNN_EXACT_THRESHOLD = 450;
const KNN_APPROX_WINDOW_MULTIPLIER = 6;
const UMAP_MAX_DIMENSIONS = 64;

interface ScoredNeighbor {
	readonly index: number;
	readonly distance: number;
}
function squaredDistance(left: readonly number[], right: readonly number[]): number {
	let distance = 0;
	for (let index = 0; index < left.length; index += 1) {
		const diff = left[index] - right[index];
		distance += diff * diff;
	}
	return distance;
}

function insertNearestNeighbor(neighbors: ScoredNeighbor[], next: ScoredNeighbor, k: number): void {
	let index = 0;
	while (index < neighbors.length && neighbors[index].distance <= next.distance) {
		index += 1;
	}
	if (index >= k) return;
	neighbors.splice(index, 0, next);
	if (neighbors.length > k) neighbors.pop();
}

function blobToVector(buf: Uint8Array, dimensions: number | null): number[] {
	const raw = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
	const f32 = new Float32Array(raw);
	const size = typeof dimensions === "number" && dimensions > 0 && dimensions <= f32.length ? dimensions : f32.length;
	return Array.from(f32.slice(0, size));
}

function parseTags(raw: unknown): string[] {
	if (typeof raw !== "string" || !raw) return [];
	return raw
		.split(",")
		.map((t) => t.trim())
		.filter(Boolean);
}

function normaliseAxis(values: readonly number[]): number[] {
	let min = Number.POSITIVE_INFINITY;
	let max = Number.NEGATIVE_INFINITY;
	for (const v of values) {
		if (v < min) min = v;
		if (v > max) max = v;
	}
	const range = max - min || 1;
	return values.map((v) => ((v - min) / range - 0.5) * SCALE);
}

function buildExactKnnEdges(projected: readonly number[][], k: number): [number, number][] {
	const edgeSet = new Set<string>();
	const result: [number, number][] = [];
	for (let i = 0; i < projected.length; i++) {
		const dists: { j: number; d: number }[] = [];
		for (let j = 0; j < projected.length; j++) {
			if (i === j) continue;
			let d = 0;
			for (let c = 0; c < projected[i].length; c++) {
				const diff = projected[i][c] - projected[j][c];
				d += diff * diff;
			}
			dists.push({ j, d });
		}
		dists.sort((a, b) => a.d - b.d);
		for (let n = 0; n < Math.min(k, dists.length); n++) {
			const a = Math.min(i, dists[n].j);
			const b = Math.max(i, dists[n].j);
			const key = `${a}-${b}`;
			if (!edgeSet.has(key)) {
				edgeSet.add(key);
				result.push([a, b]);
			}
		}
	}
	return result;
}

function buildApproximateKnnEdges(projected: readonly number[][], k: number): [number, number][] {
	const edgeSet = new Set<string>();
	const result: [number, number][] = [];
	if (projected.length <= 2) return result;

	const ids = projected.map((_, i) => i);
	const byX = [...ids].sort((a, b) => projected[a][0] - projected[b][0]);
	const byY = [...ids].sort((a, b) => projected[a][1] - projected[b][1]);
	const windowSize = Math.max(4, k * KNN_APPROX_WINDOW_MULTIPLIER);
	const candidateNeighbors: Array<Set<number>> = projected.map(() => new Set<number>());

	const addEdge = (a: number, b: number): void => {
		if (a === b) return;
		const left = Math.min(a, b);
		const right = Math.max(a, b);
		const key = `${left}-${right}`;
		if (edgeSet.has(key)) return;
		edgeSet.add(key);
		result.push([left, right]);
	};

	const collectCandidates = (ordering: number[]): void => {
		for (let idx = 0; idx < ordering.length; idx++) {
			const source = ordering[idx];
			const candidates = candidateNeighbors[source];
			for (let offset = 1; offset <= windowSize; offset++) {
				const left = idx - offset;
				const right = idx + offset;
				if (left >= 0) candidates.add(ordering[left]);
				if (right < ordering.length) candidates.add(ordering[right]);
			}
		}
	};

	collectCandidates(byX);
	collectCandidates(byY);

	for (let source = 0; source < projected.length; source += 1) {
		const nearest: ScoredNeighbor[] = [];
		for (const candidate of candidateNeighbors[source]) {
			insertNearestNeighbor(
				nearest,
				{
					index: candidate,
					distance: squaredDistance(projected[source], projected[candidate]),
				},
				k,
			);
		}
		for (const neighbor of nearest) {
			addEdge(source, neighbor.index);
		}
	}

	return result;
}

function buildKnnEdges(projected: readonly number[][], k: number): [number, number][] {
	if (nativeKnn !== null) {
		const mutableCoords: number[][] = projected.map((p) => [...p]);
		const edges = nativeKnn.buildKnnEdges(mutableCoords, k, KNN_EXACT_THRESHOLD);
		return edges.map((e): [number, number] => [e[0], e[1]]);
	}
	if (projected.length <= KNN_EXACT_THRESHOLD) return buildExactKnnEdges(projected, k);
	return buildApproximateKnnEdges(projected, k);
}

interface EmbeddingRow {
	author_user_id: string | null;
	id: string;
	content: string;
	who: string | null;
	importance: number | null;
	type: string | null;
	tags: string | null;
	pinned: number | null;
	source_type: string | null;
	source_id: string | null;
	created_at: string;
	vector: Uint8Array;
	dimensions: number | null;
}

function buildNodesFromRows(
	rows: readonly EmbeddingRow[],
	xs: readonly number[],
	ys: readonly number[],
	zs: readonly number[] | null,
): ProjectionNode[] {
	return rows.map((row, i) => {
		const base = {
			id: row.id,
			authorUserId: row.author_user_id,
			x: xs[i],
			y: ys[i],
			content: row.content,
			who: row.who ?? "unknown",
			importance: row.importance ?? 0.5,
			type: row.type ?? "memory",
			tags: parseTags(row.tags),
			pinned: row.pinned === 1,
			sourceType: row.source_type ?? "memory",
			sourceId: row.source_id ?? row.id,
			createdAt: row.created_at,
		};
		return zs !== null ? { ...base, z: zs[i] } : base;
	});
}

function computeProjectionFromRows(rows: readonly EmbeddingRow[], nComponents: 2 | 3): ProjectionResult {
	if (rows.length === 0) return { nodes: [], edges: [] };
	if (rows.length === 1) {
		return {
			nodes: buildNodesFromRows(rows, [0], [0], nComponents === 3 ? [0] : null),
			edges: [],
		};
	}
	if (rows.length === 2) {
		const xs = [-SCALE * 0.25, SCALE * 0.25];
		const ys = [0, 0];
		const zs = nComponents === 3 ? [0, 0] : null;
		return {
			nodes: buildNodesFromRows(rows, xs, ys, zs),
			edges: [[0, 1]],
		};
	}

	const vectors = rows.map((row) => {
		const full = blobToVector(row.vector, row.dimensions);
		return full.length > UMAP_MAX_DIMENSIONS ? full.slice(0, UMAP_MAX_DIMENSIONS) : full;
	});
	const nNeighbors = Math.min(15, Math.max(2, vectors.length - 1));
	let seed = 42;
	const random = () => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 4294967296;
	};
	const umap = new UMAP({ nComponents, nNeighbors, minDist: 0.1, spread: 1.0, random });
	const projected: number[][] = umap.fit(vectors);

	return finishProjection(rows, projected, nComponents);
}

function finishProjection(rows: readonly EmbeddingRow[], projected: number[][], nComponents: 2 | 3): ProjectionResult {
	let xs: number[];
	let ys: number[];
	let zs: number[] | null;
	if (nativeKnn !== null) {
		const rawXs = projected.map((point) => point[0]);
		const rawYs = projected.map((point) => point[1]);
		const rawZs = nComponents === 3 ? projected.map((point) => point[2] ?? 0) : null;
		const norm = nativeKnn.normaliseAxes(rawXs, rawYs, rawZs, SCALE);
		xs = norm.xs;
		ys = norm.ys;
		zs = norm.zs ?? null;
	} else {
		xs = normaliseAxis(projected.map((point) => point[0]));
		ys = normaliseAxis(projected.map((point) => point[1]));
		zs = nComponents === 3 ? normaliseAxis(projected.map((point) => point[2] ?? 0)) : null;
	}
	const nodes = buildNodesFromRows(rows, xs, ys, zs);
	const edges = buildKnnEdges(projected, KNN_K);

	return { nodes, edges };
}

export function getCachedProjection(db: ReadDb, nComponents: 2 | 3): CachedProjection | null {
	const rawResult = db
		.prepare("SELECT dimensions, embedding_count, payload, created_at FROM umap_cache WHERE dimensions = ? LIMIT 1")
		.get(nComponents);

	if (rawResult == null || typeof rawResult !== "object") return null;
	const rawRow = rawResult as Record<string, unknown>;

	const payload = rawRow.payload;
	const embeddingCount = rawRow.embedding_count;
	const cachedAt = rawRow.created_at;

	if (typeof payload !== "string" || typeof embeddingCount !== "number" || typeof cachedAt !== "string") {
		return null;
	}

	try {
		const result: ProjectionResult = JSON.parse(payload);
		return { result, embeddingCount, cachedAt };
	} catch {
		return null;
	}
}

export function cacheProjection(
	db: WriteDb,
	nComponents: 2 | 3,
	payload: ProjectionResult,
	embeddingCount: number,
): void {
	db.prepare("DELETE FROM umap_cache WHERE dimensions = ?").run(nComponents);
	db.prepare("INSERT INTO umap_cache (dimensions, embedding_count, payload, created_at) VALUES (?, ?, ?, ?)").run(
		nComponents,
		embeddingCount,
		JSON.stringify(payload),
		new Date().toISOString(),
	);
}

export function invalidateProjectionCache(db: WriteDb): void {
	db.prepare("DELETE FROM umap_cache").run();
}

const scopedProjectionCache = new Map<string, { readonly expiresAt: number; readonly value: ProjectionResult }>();
export async function projectVisibleMemories(
	reader: ReaderInput,
	nComponents: 2 | 3,
	query: ProjectionQuery,
	signal?: AbortSignal,
): Promise<ProjectionQueryResult> {
	const { contentRead } = await import("../../recall/scope/content-read");
	const limit = Math.max(1, Math.min(query.limit ?? 5000, 5000)),
		offset = Math.max(0, query.offset ?? 0);
	const rows: ProjectionInputRow[] = [];
	let total = 0,
		bytes = 0;
	let agents: readonly string[] = [];
	let fingerprint = "";
	while (rows.length < limit) {
		signal?.throwIfAborted();
		const { result: page } = await contentRead(
			reader,
			{
				op: "projection_rows",
				query: { ...query, offset: offset + rows.length, limit: Math.min(100, limit - rows.length) },
			},
			signal,
		);
		if (page.agents.length > 10000) throw new Error("Projection agent admission limit exceeded");
		if (fingerprint && fingerprint !== page.scopeFingerprint)
			throw new Error("Projection authority changed while paging");
		fingerprint = page.scopeFingerprint;
		agents = page.agents;
		total = page.total;
		if (!page.rows.length) break;
		bytes += Buffer.byteLength(JSON.stringify(page.rows));
		if (bytes > 16 * 1024 * 1024) throw new Error("Projection input byte admission limit exceeded");
		rows.push(...page.rows);
		if (!page.hasMore) break;
	}
	const key = createHash("sha256")
		.update(
			JSON.stringify({
				fingerprint,
				agents,
				nComponents,
				query,
				rows: rows.map((row) => [row.id, row.version]),
			}),
		)
		.digest("hex");
	const cached = scopedProjectionCache.get(key);
	if (cached && cached.expiresAt > Date.now()) {
		scopedProjectionCache.delete(key);
		scopedProjectionCache.set(key, cached);
		return { result: cached.value, total, count: rows.length, limit, offset, hasMore: offset + rows.length < total };
	}
	const result = await runProjectionWorker(rows, nComponents, signal);
	const value = { result, total, count: rows.length, limit, offset, hasMore: offset + rows.length < total };
	scopedProjectionCache.set(key, { expiresAt: Date.now() + 30000, value: result });
	while (scopedProjectionCache.size > 16) {
		const oldest = scopedProjectionCache.keys().next().value;
		if (oldest === undefined) break;
		scopedProjectionCache.delete(oldest);
	}
	return value;
}

export function computeProjectionInput(rows: readonly ProjectionInputRow[], dimensions: 2 | 3): ProjectionResult {
	return computeProjectionFromRows(
		rows.map((row) => ({
			id: row.id,
			content: row.content,
			author_user_id: row.authorUserId,
			who: row.who,
			importance: row.importance,
			type: row.type,
			tags: row.tags,
			pinned: row.pinned === null ? null : Number(row.pinned),
			source_type: row.sourceType,
			source_id: row.sourceId,
			created_at: row.createdAt,
			vector: Buffer.from(row.vectorHex, "hex"),
			dimensions: row.dimensions,
		})),
		dimensions,
	);
}
