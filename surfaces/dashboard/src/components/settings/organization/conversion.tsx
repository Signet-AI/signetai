import { useCallback, useEffect, useRef, useState } from "react";
import { SettingRow, SettingsGroup } from "@/components/settings/controls";
import {
	type ConversionStatus,
	conversionSettled,
	LabelingRows,
	sendConversion,
} from "@/components/settings/organization-convert-slot";
import { Button } from "@/components/ui/button";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import { CopyButton } from "@/components/ui/copy-button";
import { type ApiReadResult, getJSONResult } from "@/lib/api";
import { useSession } from "@/lib/session";

export const REVERT_COMMAND = "signet org convert --revert";
const POLL_MS = 2000;

function phaseText(status: ConversionStatus): string {
	if (!status.modeApplied) return "Mode switch incomplete";
	if (status.phase === "complete") return "Converted";
	if (status.phase === "labeling" || status.phase === "cutover") return "Labeling private memory";
	if (status.phase === "reverted") return "Returned to personal mode";
	return status.phase;
}

export function ConversionGroup({ reload = () => window.location.assign("/") }: { readonly reload?: () => void }) {
	const [result, setResult] = useState<ApiReadResult<{ conversion: ConversionStatus | null }> | null>(null);
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const session = useSession();
	const solo = session.kind === "signed-in" && session.whoami?.organization.solo === true;
	const load = useCallback(() => {
		void getJSONResult<{ conversion: ConversionStatus | null }>("/api/org/convert").then((next) => {
			setResult(next);
			const status = next.data?.conversion;
			if (status && !conversionSettled(status) && status.phase !== "reverted" && (status.labeling.failed ?? 0) === 0)
				timer.current = setTimeout(load, POLL_MS);
		});
	}, []);
	useEffect(() => {
		load();
		return () => {
			if (timer.current) clearTimeout(timer.current);
		};
	}, [load]);
	const status = result?.data?.conversion ?? null;
	if (result === null || (result.data && !status) || status?.phase === "reverted") return null;
	if (!status && !solo) return null;
	if (status && conversionSettled(status) && !status.revertAvailable) return null;
	if (!status)
		return (
			<SettingsGroup title="Personal mode">
				<SettingRow
					title="Return to personal mode"
					desc="If this Signet was converted from a personal workspace and you are still its only user, revert it from the dashboard on the machine that runs Signet, or with this command there."
				>
					<div className="flex items-center gap-1">
						<code className="ui-value settings-control">{REVERT_COMMAND}</code>
						<CopyButton value={REVERT_COMMAND} label="Command" />
					</div>
				</SettingRow>
			</SettingsGroup>
		);
	const retry = async () => {
		setBusy(true);
		const retried = await sendConversion(`/api/org/convert/${encodeURIComponent(status.jobId)}/labeling/retry`, {});
		setBusy(false);
		setError(retried.error);
		load();
	};
	const revert = async () => {
		setBusy(true);
		setError(null);
		const reverted = await sendConversion(`/api/org/convert/${encodeURIComponent(status.jobId)}/revert`, {});
		setBusy(false);
		if (reverted.error) {
			setConfirming(false);
			setError(reverted.error);
			return;
		}
		reload();
	};
	return (
		<SettingsGroup title="Conversion">
			<SettingRow
				title="Converted from a personal Signet"
				desc={status.snapshot ? `Snapshot: ${status.snapshot}` : undefined}
			>
				<span className="settings-row-description">{phaseText(status)}</span>
			</SettingRow>
			{!conversionSettled(status) && <LabelingRows status={status} onRetry={() => void retry()} retrying={busy} />}
			{status.revertAvailable && (
				<SettingRow
					title="Return to personal mode"
					desc="Possible until someone else joins. Private labels are removed and everything captured since converting stays."
				>
					<Button size="compact" variant="outline" disabled={busy} onClick={() => setConfirming(true)}>
						Return to personal mode
					</Button>
				</SettingRow>
			)}
			{error && (
				<p role="alert" className="m-0 pb-2 text-small text-destructive">
					{error}
				</p>
			)}
			<ConfirmationDialog
				open={confirming}
				onOpenChange={setConfirming}
				title="Return to personal mode?"
				description="Signet switches back to personal mode while it keeps running. Your sign-in ends and the dashboard reloads without one."
				actions={
					<>
						<Button variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
							Cancel
						</Button>
						<Button variant="destructive" disabled={busy} onClick={() => void revert()}>
							{busy ? "Reverting…" : "Return to personal mode"}
						</Button>
					</>
				}
			/>
		</SettingsGroup>
	);
}
