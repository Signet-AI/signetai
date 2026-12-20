export interface NormalizedMemoryContent {
	storageContent: string;
	normalizedContent: string;
	hashBasis: string;
	contentHash: string;
}

export function normalizeContentForStorage(content: string): string;
export function deriveNormalizedContent(storageContent: string): string;
export function normalizeAndHashContent(content: string): NormalizedMemoryContent;

export function squaredDistance(a: Float64Array, b: Float64Array): number;
export function vectorToBlob(vec: number[]): Buffer;
export function blobToVector(buf: Buffer): number[];
export function batchCosineSimilarity(query: Float32Array, matrix: Buffer, dim: number): number[];

export interface NormalisedAxes {
	xs: number[];
	ys: number[];
	zs: number[] | null;
}

export function normaliseAxes(xs: number[], ys: number[], zs: number[] | null, scale: number): NormalisedAxes;

export function buildKnnEdges(coords: number[][], k: number, exactThreshold: number): number[][];

export interface EncodedPairBatch {
	inputIds: number[];
	attentionMask: number[];
	tokenTypeIds: number[];
	batchSize: number;
	sequenceLength: number;
	cachedDocuments: number;
}

export class PairTokenizer {
	constructor(tokenizerPath: string, maxLength: number, cacheLimit?: number | null);
	encodePairs(query: string, documents: string[]): EncodedPairBatch;
}
