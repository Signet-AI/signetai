export const hookLifecycle = {
	sessionEndEvent: null,
	events: {
		session_shutdown: "final",
		session_switch: "final",
		session_fork: "final",
		session_branch: "final",
		clear: "final",
		"stale-session-sweep": "final",
	},
} as const;
