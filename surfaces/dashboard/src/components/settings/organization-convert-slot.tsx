import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { SettingRow, SettingsGroup } from "./controls";

export const CONVERT_COMMAND = "signet org convert";

const STEPS = [
	"Takes a snapshot of this workspace first.",
	"Creates your administrator account and a new, empty organization memory.",
	"Keeps everything you already have private to you. Nobody you invite later can see it unless you share it.",
	"Keeps your connected harnesses capturing as you, without reinstalling them.",
	"Restarts Signet in organization mode.",
];

export const ORGANIZATION_CONVERT_AVAILABLE = true;

export function OrganizationConvertSlot() {
	return (
		<div className="flex flex-col gap-3">
			<SettingsGroup title="Turn this Signet into an organization">
				<SettingRow
					title="What changes"
					desc="Invite people to share an organization memory while your own memory stays private."
				>
					<span className="settings-row-description">Runs on this machine</span>
				</SettingRow>
				<ol className="m-0 flex list-decimal flex-col gap-1 pl-5 text-small text-muted-foreground">
					{STEPS.map((step) => (
						<li key={step}>{step}</li>
					))}
				</ol>
				<SettingRow
					title="Start the conversion"
					desc="For your safety the browser cannot convert this workspace. Run this command in a terminal on this machine; it asks for your new password."
				>
					<div className="flex items-center gap-2">
						<code className="ui-value settings-control">{CONVERT_COMMAND}</code>
						<Button
							variant="outline"
							size="sm"
							onClick={() =>
								void navigator.clipboard.writeText(CONVERT_COMMAND).then(
									() => toast.success("Command copied"),
									() => toast.error("Could not copy. Select the command and copy it manually."),
								)
							}
						>
							Copy
						</Button>
					</div>
				</SettingRow>
				<SettingRow
					title="Changed your mind?"
					desc="While you are still the only person in the organization, signet org convert --revert returns this Signet to personal mode with all of its memory, including anything captured after the conversion."
				>
					<code className="ui-value settings-control">signet org convert --revert</code>
				</SettingRow>
			</SettingsGroup>
		</div>
	);
}
