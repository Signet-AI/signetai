import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useAgentContext } from "./agent-context";
import { type ApiReadResult, getJSONResult } from "./api";
import { useWhoami } from "./session";

export const PanelEpoch = createContext<unknown>(null);

interface Request {
	readonly path: string | null;
	readonly generation: number;
	readonly parent: unknown;
}

interface Settled<T> {
	readonly request: Request;
	readonly owner: string;
	readonly result: ApiReadResult<T>;
}

const resourceOf = (path: string | null) => path?.split("?", 1)[0] ?? null;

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
	const parent = useContext(PanelEpoch);
	const [generation, setGeneration] = useState(0);
	const request = useMemo<Request>(() => ({ path, generation, parent }), [path, generation, parent]);
	const [settled, setSettled] = useState<Settled<T> | null>(null);
	const refresh = useCallback(() => setGeneration((value) => value + 1), []);
	useEffect(() => {
		if (!request.path) return;
		const controller = new AbortController();
		void getJSONResult<T>(request.path, { signal: controller.signal }).then((result) => {
			if (!controller.signal.aborted) setSettled({ request, owner, result });
		});
		return () => controller.abort();
	}, [request, owner]);
	const current =
		path !== null &&
		settled !== null &&
		settled.owner === owner &&
		(settled.request === request ||
			(settled.result.data !== null &&
				settled.result.data !== undefined &&
				resourceOf(settled.request.path) === resourceOf(path)));
	return { result: current ? settled.result : null, refresh };
}
