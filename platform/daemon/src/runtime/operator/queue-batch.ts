export const QUEUE_BATCH = {
	requeueDefault: 50,
	pruneDefault: 1000,
	localMax: 1000,
	organizationDefault: 20,
	organizationMax: 100,
} as const;

export function queueBatchHelp(localDefault: number): string {
	return `cap on rows touched (default: ${localDefault} local, ${QUEUE_BATCH.organizationDefault} organization; max ${QUEUE_BATCH.localMax} local, ${QUEUE_BATCH.organizationMax} organization)`;
}
