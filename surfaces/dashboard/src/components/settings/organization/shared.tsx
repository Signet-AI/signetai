import { type ReactNode, useEffect, useRef } from "react";
import { toast } from "sonner";
import { Copy } from "@/components/mingcute-icons";
import { Panel } from "@/components/shell/panel";
import { Button } from "@/components/ui/button";
import { SettingRow, SettingValue, SettingsGroup } from "@/components/settings/controls";
import { useAgentContext } from "@/lib/agent-context";
import { type ApiReadResult, getJSONResult } from "@/lib/api";
import { usePanelQuery } from "@/lib/use-panel-query";

export function sendJSON<T>(path: string, method: string, body?: unknown): Promise<ApiReadResult<T>> {
	return getJSONResult<T>(path, {
		method,
		headers: body === undefined ? undefined : { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

export function copyText(value: string, label: string): void {
	void navigator.clipboard.writeText(value).then(
		() => toast(`${label} copied`),
		() => toast(`Copy failed. Select the ${label.toLowerCase()} and copy it manually.`),
	);
}

export function QueryPanel<T>({
	result,
	empty = false,
	emptyMessage = "Nothing here yet.",
	onRetry,
	children,
}: {
	readonly result: ApiReadResult<T> | null;
	readonly empty?: boolean;
	readonly emptyMessage?: string;
	readonly onRetry?: () => void;
	readonly children: (data: T) => ReactNode;
}) {
	if (empty && result?.data !== null && result?.data !== undefined && !result.error)
		return <p className="settings-empty">{emptyMessage}</p>;
	return (
		<Panel result={result} onRetry={onRetry}>
			{children}
		</Panel>
	);
}

export function OrgQuery<T>({
	path,
	empty,
	emptyMessage,
	children,
}: {
	readonly path: string | null;
	readonly empty?: (data: T) => boolean;
	readonly emptyMessage?: string;
	readonly children: (data: T, refresh: () => void) => ReactNode;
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
	const data = resource.result?.data;
	return (
		<QueryPanel
			result={resource.result}
			empty={data !== null && data !== undefined && empty ? empty(data) : false}
			emptyMessage={emptyMessage}
			onRetry={resource.refresh}
		>
			{(value) => children(value, resource.refresh)}
		</QueryPanel>
	);
}

export function SecretReveal({
	title,
	value,
	label,
	note,
	onDone,
}: {
	readonly title: string;
	readonly value: string;
	readonly label: string;
	readonly note?: ReactNode;
	readonly onDone?: () => void;
}) {
	return (
		<div role="status" className="settings-reveal">
			<p className="m-0 text-body font-medium text-[var(--home-title)]">{title}</p>
			<div className="settings-command">
				<code>{value}</code>
				<Button type="button" variant="outline" size="compact" onClick={() => copyText(value, label)}>
					<Copy aria-hidden="true" /> Copy
				</Button>
			</div>
			{note && <p className="m-0 settings-row-description">{note}</p>}
			{onDone && (
				<div>
					<Button type="button" variant="ghost" size="compact" onClick={onDone}>
						Done
					</Button>
				</div>
			)}
		</div>
	);
}

export function CommandBlock({ command, label }: { readonly command: string; readonly label: string }) {
	return (
		<div className="settings-command">
			<code>{command}</code>
			<Button type="button" variant="outline" size="compact" onClick={() => copyText(command, label)}>
				Copy
			</Button>
		</div>
	);
}

export interface RemoteHostFeatures {
	readonly features: readonly { readonly name: string; readonly allowed: boolean }[];
}

export function useRemoteFeature(feature: string | null) {
	const { result } = usePanelQuery<RemoteHostFeatures>(feature ? "/api/org/remote-features" : null);
	if (!feature) return { loading: false, allowed: true };
	if (!result) return { loading: true, allowed: false };
	return {
		loading: false,
		allowed: result.data?.features.some((item) => item.name === feature && item.allowed) ?? false,
	};
}

export function ManagedOnServer({
	title,
	rows,
	feature,
}: {
	readonly title: string;
	readonly rows: readonly { readonly title: string; readonly desc: string }[];
	readonly feature: string;
}) {
	return (
		<SettingsGroup title={title}>
			{rows.map((row) => (
				<SettingRow key={row.title} title={row.title} desc={row.desc}>
					<SettingValue value="Managed on the server" />
				</SettingRow>
			))}
			<p className="m-0 settings-row-description">
				These settings change on the instance host with the Signet CLI. An administrator can allow remote changes with{" "}
				<code className="font-mono">signet org remote-features allow {feature}</code>.
			</p>
		</SettingsGroup>
	);
}
