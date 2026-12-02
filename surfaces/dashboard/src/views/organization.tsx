import { type ReactNode, useEffect, useRef } from "react";
import { Panel } from "@/components/shell/panel";
import { usePanelQuery } from "@/lib/use-panel-query";
import { useAgentContext } from "@/lib/agent-context";

export function OrganizationResource<T>({
	path,
	empty,
	children,
}: {
	path: string;
	empty?: (data: T) => boolean;
	children: (data: T, refresh: () => void) => ReactNode;
}) {
	const agentId = useAgentContext();
	const resource = usePanelQuery<T>(path);
	const previousAgent = useRef(agentId);
	useEffect(() => {
		if (agentId && agentId !== previousAgent.current) {
			previousAgent.current = agentId;
			resource.refresh();
		}
	}, [agentId, resource.refresh]);
	return (
		<Panel result={resource.result} onRetry={resource.refresh}>
			{(data) => (
				<>
					{empty?.(data) && (
						<Panel result={resource.result} empty emptyMessage="No matching records.">
							{() => null}
						</Panel>
					)}
					{children(data, () => void resource.refresh())}
				</>
			)}
		</Panel>
	);
}
