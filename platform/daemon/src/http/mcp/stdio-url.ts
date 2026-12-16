import { resolveSignetDaemonUrl } from "@signet/core/daemon-url";

export function resolveMcpDaemonUrl(env: Record<string, string | undefined> = process.env): string {
	return resolveSignetDaemonUrl({ env });
}
