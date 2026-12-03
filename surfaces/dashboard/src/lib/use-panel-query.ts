import { useCallback, useEffect, useState } from "react";
import { useAgentContext } from "./agent-context";
import { type ApiReadResult, getJSONResult } from "./api";
import { useWhoami } from "./session";

interface Settled<T> {
	readonly path: string;
	readonly owner: string;
	readonly result: ApiReadResult<T>;
}

const resourceOf = (path: string) => path.split("?", 1)[0];

function useSettledAgent(enabled: boolean): string | undefined {
	const current = useAgentContext();
	const [settled, setSettled] = useState(current);
	if (enabled && current && current !== settled) setSettled(current);
	return enabled ? settled : undefined;
}

export function usePanelQuery<T>(path: string | null, options: { readonly agentScoped?: boolean } = {}) {
	const credentialId = useWhoami()?.credential.id;
	const agentId = useSettledAgent(options.agentScoped === true);
	const owner = `${credentialId ?? ""}\n${agentId ?? ""}`;
	const [settled, setSettled] = useState<Settled<T> | null>(null);
	const [generation, setGeneration] = useState(0);
	const refresh = useCallback(() => setGeneration((value) => value + 1), []);
	useEffect(() => {
		if (!path) return;
		const controller = new AbortController();
		void getJSONResult<T>(path, { signal: controller.signal }).then((result) => {
			if (!controller.signal.aborted) setSettled({ path, owner, result });
		});
		return () => controller.abort();
	}, [path, generation, owner]);
	const current =
		path !== null && settled !== null && settled.owner === owner && resourceOf(settled.path) === resourceOf(path);
	return { result: current ? settled.result : null, refresh };
}
