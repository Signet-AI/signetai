type Reply = "whole turn" | "final message" | null;

export interface HookContract {
	readonly turnContext: readonly string[];
	readonly liveReply: Reply;
	readonly storedReply: Reply;
	readonly preCompaction: string | null;
	readonly compactionSummary: string | null;
}

const turnContext = ["dynamicContext", "clockContext"];
const wholeTurn = { turnContext, liveReply: "whole turn", storedReply: "whole turn" } as const;
const finalMessage = { turnContext, liveReply: "final message", storedReply: "final message" } as const;
const noCompaction = { preCompaction: null, compactionSummary: null };

export const contracts: Readonly<Record<string, HookContract>> = {
	"claude-code": {
		...finalMessage,
		storedReply: "whole turn",
		preCompaction: "PreCompact",
		compactionSummary: null,
	},
	codex: { turnContext, liveReply: null, storedReply: null, ...noCompaction },
	"muse-code": { ...finalMessage, ...noCompaction },
	kimi: { turnContext, liveReply: null, storedReply: null, ...noCompaction },
	"hermes-agent": { ...wholeTurn, preCompaction: "on_pre_compress", compactionSummary: null },
	opencode: {
		...wholeTurn,
		preCompaction: "experimental.session.compacting",
		compactionSummary: "session.compacted",
	},
	openclaw: { ...wholeTurn, preCompaction: "before_compaction", compactionSummary: "after_compaction" },
	pi: { ...wholeTurn, preCompaction: "session_before_compact", compactionSummary: "session_compact" },
	"oh-my-pi": { ...wholeTurn, preCompaction: "session.compacting", compactionSummary: "session_compact" },
};
