import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { attemptAsync, execFileHidden, launchdDaemonLabel, launchdDaemonPlistPath } from "@signet/core";
import { z } from "zod";
import { type Principal, unrestrictedAdministratorSession } from "../../auth/principal";
import { requireAdmin } from "../../auth/organization-operations";
import { IdentityError } from "../../auth/organization-store";
import {
	beginSupervisedRestart,
	settleSupervisedRestart,
	completeSupervisedRestart,
} from "../../auth/organization-admin";
import { operatorActor, operatorRequest } from "./jobs";
import { logger } from "../logging/logger";
import { DaemonRestartRefusedError, releaseDaemonRestart, requestDaemonLifecycle } from "../shutdown/lifecycle";
const execute = promisify(execFileHidden);
const RESTART_HOLD_MS = 5 * 60_000;
async function command(file: string, args: readonly string[]) {
	const result = await execute(file, [...args], {
		encoding: "utf8",
		timeout: 2000,
		maxBuffer: 16384,
		windowsHide: true,
	});
	return result.stdout;
}
interface Supervisor {
	readonly kind: "systemd" | "launchd";
	readonly id: string;
	readonly verify: () => Promise<boolean>;
	readonly restart: () => Promise<void>;
}
let supervisor: Supervisor | null = null;
export function operatorRestartCapabilities() {
	return { supervisor: supervisor ? { kind: supervisor.kind } : null, restart: supervisor !== null };
}
export async function initializeOperatorRestart(agentsDir: string, shutdown: () => void) {
	supervisor = null;
	if (process.platform === "linux") {
		const cgroup = await attemptAsync(() =>
			readFile("/proc/self/cgroup", { encoding: "utf8", signal: AbortSignal.timeout(2000) }),
		);
		const path = cgroup
			?.split("\n")
			.find((line) => line.startsWith("0::"))
			?.slice(3);
		const unit = path?.split("/").at(-1);
		if (unit && path && /^[a-zA-Z0-9_.@\\-]{1,200}\.service$/.test(unit) && !unit.startsWith("user@")) {
			const args = path.startsWith("/user.slice/") ? ["--user"] : [];
			const verify = async () => {
				const text = await command("systemctl", [...args, "show", unit, "--property=MainPID,ControlGroup,ActiveState"]);
				const properties = Object.fromEntries(
					text
						.trim()
						.split("\n")
						.map((line) => {
							const i = line.indexOf("=");
							return [line.slice(0, i), line.slice(i + 1)];
						}),
				);
				return (
					properties.MainPID === String(process.pid) &&
					properties.ControlGroup === path &&
					properties.ActiveState === "active"
				);
			};
			if (await attemptAsync(verify))
				supervisor = {
					kind: "systemd",
					id: `systemd:${args.length ? "user" : "system"}:${unit}`,
					verify,
					restart: async () => {
						await command("systemctl", [...args, "--no-block", "restart", unit]);
					},
				};
		}
	} else if (
		process.platform === "darwin" &&
		process.env.SIGNET_DAEMON_SERVICE === "launchd" &&
		typeof process.getuid === "function"
	) {
		const label = launchdDaemonLabel(agentsDir),
			target = `gui/${process.getuid()}/${label}`,
			plist = launchdDaemonPlistPath(agentsDir);
		const verify = async () => {
			const state = await command("/bin/launchctl", ["print", target]);
			const settings = z
				.object({ Label: z.string(), KeepAlive: z.boolean() })
				.parse(JSON.parse(await command("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist])));
			return settings.Label === label && settings.KeepAlive && new RegExp(`\\bpid = ${process.pid}\\b`).test(state);
		};
		if (await attemptAsync(verify))
			supervisor = {
				kind: "launchd",
				id: `launchd:${target}`,
				verify,
				restart: async () => {
					shutdown();
				},
			};
	}
}
export async function reconcileSupervisedRestart() {
	if (supervisor) await completeSupervisedRestart(supervisor.id);
}
export async function restartOrganization(p: Principal) {
	requireAdmin(p);
	if (!unrestrictedAdministratorSession(p))
		throw new IdentityError(403, "permission", "Restart requires an unrestricted administrator session");
	const actor = operatorActor(p);
	await operatorRequest({ op: "authorize-global", actor });
	const control = supervisor;
	if (!control || !(await attemptAsync(control.verify)))
		throw new IdentityError(
			409,
			"supervisor_required",
			"This daemon has no verified supervisor. Restart it on the instance host.",
		);
	const job: { id?: string } = {};
	try {
		await requestDaemonLifecycle("restart", "operator_restart", async () => {
			job.id = await beginSupervisedRestart(p, control.id);
		});
	} catch (error) {
		if (error instanceof DaemonRestartRefusedError) throw new IdentityError(409, "restart_refused", error.message);
		throw error;
	}
	const jobId = job.id;
	if (!jobId) throw new IdentityError(409, "restart_pending");
	let settlement: Promise<void> | null = null;
	const settleUnconfirmed = () => {
		settlement ??= attemptAsync(async () => {
			await settleSupervisedRestart(jobId, "incomplete", p);
			return true;
		}).then((settled) => {
			if (!settled) logger.error("daemon", "Supervised restart settlement failed", undefined, { jobId });
		});
		return settlement;
	};
	const confirmation = setTimeout(settleUnconfirmed, 30_000);
	confirmation.unref?.();
	const hold = setTimeout(releaseDaemonRestart, RESTART_HOLD_MS);
	hold.unref?.();
	const dispatch = async () => {
		let requested = false;
		try {
			await operatorRequest({ op: "authorize-global", actor });
			if (!(await control.verify())) throw new Error("supervisor_changed");
			await settleSupervisedRestart(jobId, "running", p);
			if (settlement) throw new Error("restart_unconfirmed");
			requested = true;
			await control.restart();
		} catch (error) {
			logger.warn("daemon", "Supervised restart dispatch failed", {
				jobId,
				error: error instanceof Error ? error.message : String(error),
			});
			if (requested && error instanceof Error && "killed" in error && error.killed === true) return;
			clearTimeout(confirmation);
			clearTimeout(hold);
			await settleUnconfirmed();
			releaseDaemonRestart();
		}
	};
	setTimeout(dispatch, 250);
	return { accepted: true, jobId, status: "pending", supervisor: { kind: control.kind } };
}
