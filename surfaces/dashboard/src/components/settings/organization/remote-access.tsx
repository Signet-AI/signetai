import { useCallback, useEffect, useState } from "react";
import { StatusLabel } from "@/components/dashboard/heading";
import { SettingRow, SettingsGroup } from "@/components/settings/controls";
import { Button } from "@/components/ui/button";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import { Input } from "@/components/ui/field";
import type { ApiReadResult } from "@/lib/api";
import { HostCommand } from "./operations";
import { sendJSON } from "./shared";

export const REMOTE_ENABLE_COMMAND = "signet remote enable";

export interface RemoteStatus {
	readonly enabled: boolean;
	readonly publicUrl: string | null;
	readonly publicUrlInvalid: boolean;
	readonly tailscale:
		| {
				readonly available: true;
				readonly host: string;
				readonly funnel: boolean;
				readonly handler: "signet" | "absent" | "foreign";
				readonly proxy: string | null;
		  }
		| { readonly available: false; readonly reason: string; readonly error: string };
}

function tailscaleText(status: RemoteStatus): { tone: "ok" | "warn" | "neutral"; text: string; detail?: string } {
	const tailscale = status.tailscale;
	if (!tailscale.available) return { tone: "neutral", text: "Not available", detail: tailscale.error };
	if (tailscale.funnel)
		return {
			tone: "warn",
			text: "Funnel is on",
			detail: `Funnel publishes ${tailscale.host} to the internet. Signet won't run behind it; turn it off with tailscale funnel --https=443 off.`,
		};
	if (tailscale.handler === "foreign")
		return {
			tone: "warn",
			text: "Used by another app",
			detail: `tailscale serve already sends https://${tailscale.host}/ to ${tailscale.proxy}. Signet won't replace another app's handler; use your own HTTPS proxy below or remove that handler.`,
		};
	if (tailscale.handler === "signet") return { tone: "ok", text: `Serving ${tailscale.host}` };
	return { tone: "neutral", text: `Ready on ${tailscale.host}` };
}

export function RemoteAccessContent({
	result,
	refresh,
}: {
	readonly result: ApiReadResult<RemoteStatus>;
	readonly refresh: () => void;
}) {
	const [publicUrl, setPublicUrl] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [confirming, setConfirming] = useState(false);
	if (!result.data)
		return (
			<SettingsGroup title="Remote access">
				<SettingRow
					title="Use Signet from your other devices"
					desc={
						result.status === 403
							? "Remote access is turned on and off on the machine that runs Signet: open this dashboard there, or run this command there."
							: (result.error ?? "Remote access status is unavailable.")
					}
				>
					<HostCommand command={REMOTE_ENABLE_COMMAND} label="Command" />
				</SettingRow>
			</SettingsGroup>
		);
	const status = result.data;
	const tailscale = tailscaleText(status);
	const act = async (label: string, path: string, body: object) => {
		setBusy(label);
		setError(null);
		const response = await sendJSON(path, "POST", body);
		setBusy(null);
		setConfirming(false);
		if (response.error) setError(response.error);
		refresh();
	};
	const tailscaleReady =
		status.tailscale.available && !status.tailscale.funnel && status.tailscale.handler !== "foreign";
	return (
		<SettingsGroup title="Remote access">
			<SettingRow
				title="Status"
				desc={
					status.enabled ? "Other devices sign in with signet setup --join." : "Only this machine can reach Signet."
				}
			>
				<StatusLabel tone={status.enabled ? "ok" : status.publicUrlInvalid ? "warn" : "neutral"}>
					{status.enabled
						? `On at ${status.publicUrl}`
						: status.publicUrlInvalid
							? "Off: public URL not set (stored value invalid)"
							: "Off"}
				</StatusLabel>
			</SettingRow>
			<SettingRow title="Tailscale" desc={tailscale.detail}>
				<StatusLabel tone={tailscale.tone}>{tailscale.text}</StatusLabel>
			</SettingRow>
			{status.enabled && status.publicUrl ? (
				<>
					<SettingRow title="Join from another device" desc="Run this there, then approve the sign-in.">
						<HostCommand command={`signet setup --join ${status.publicUrl}`} label="Join command" />
					</SettingRow>
					<SettingRow
						title="Turn off remote access"
						desc="Removes Signet's tailscale serve handler and clears the public URL. Signed-in devices keep their sessions until you revoke them above."
					>
						<Button size="compact" variant="outline" disabled={busy !== null} onClick={() => setConfirming(true)}>
							Turn off
						</Button>
					</SettingRow>
				</>
			) : (
				<>
					{status.publicUrlInvalid && (
						<SettingRow
							title="Clear the stored public URL"
							desc="Signet ignores the stored value because it is not a valid public URL. Clearing it does what signet remote disable does."
						>
							<Button
								size="compact"
								variant="outline"
								disabled={busy !== null}
								onClick={() => void act("clear", "/api/org/remote/disable", {})}
							>
								{busy === "clear" ? "Clearing…" : "Clear"}
							</Button>
						</SettingRow>
					)}
					<SettingRow
						title="Share over your tailnet"
						desc="Runs tailscale serve for this Signet on HTTPS and checks that it answers before saving."
					>
						<Button
							size="compact"
							disabled={busy !== null || !tailscaleReady}
							onClick={() => void act("tailscale", "/api/org/remote/enable", {})}
						>
							{busy === "tailscale" ? "Turning on…" : "Turn on"}
						</Button>
					</SettingRow>
					<SettingRow
						title="Use your own HTTPS proxy"
						desc="The proxy must forward to this machine's Signet and set X-Forwarded-Proto and X-Forwarded-Host."
					>
						<form
							className="flex items-center gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								void act("proxy", "/api/org/remote/enable", { publicUrl: publicUrl.trim() });
							}}
						>
							<Input
								aria-label="Public URL"
								className="w-64"
								placeholder="https://signet.example.com"
								value={publicUrl}
								onChange={(event) => setPublicUrl(event.target.value)}
							/>
							<Button type="submit" size="compact" variant="outline" disabled={busy !== null || !publicUrl.trim()}>
								{busy === "proxy" ? "Checking…" : "Use"}
							</Button>
						</form>
					</SettingRow>
				</>
			)}
			{error && (
				<p role="alert" className="m-0 pb-2 text-small text-destructive">
					{error}
				</p>
			)}
			<ConfirmationDialog
				open={confirming}
				onOpenChange={setConfirming}
				title="Turn off remote access?"
				description="Other devices can no longer reach this Signet until you turn it on again."
				actions={
					<>
						<Button variant="ghost" onClick={() => setConfirming(false)}>
							Cancel
						</Button>
						<Button variant="destructive" onClick={() => void act("disable", "/api/org/remote/disable", {})}>
							{busy === "disable" ? "Turning off…" : "Turn off"}
						</Button>
					</>
				}
			/>
		</SettingsGroup>
	);
}

export function RemoteAccessGroup() {
	const [result, setResult] = useState<ApiReadResult<RemoteStatus> | null>(null);
	const load = useCallback(() => {
		void sendJSON<RemoteStatus>("/api/org/remote", "GET").then(setResult);
	}, []);
	useEffect(load, [load]);
	if (!result) return null;
	return <RemoteAccessContent result={result} refresh={load} />;
}
