import type { ReactNode } from "react";
import { Panel } from "@/components/shell/panel";
import { usePanelQuery } from "@/lib/use-panel-query";

export function OrganizationResource<T>({
	path,
	empty,
	children,
}: {
	path: string;
	empty?: (data: T) => boolean;
	children: (data: T, refresh: () => void) => ReactNode;
}) {
	const resource = usePanelQuery<T>(path, { agentScoped: true });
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
