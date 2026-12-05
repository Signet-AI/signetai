import { isIP } from "node:net";

const FORWARDING_HEADERS = [
	"forwarded",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"x-real-ip",
	"tailscale-user-login",
	"tailscale-user-name",
	"tailscale-user-profile-pic",
	"tailscale-app-capabilities",
];

function peerAddress(env: unknown): string | null {
	const incoming: unknown = typeof env === "object" && env !== null ? Reflect.get(env, "incoming") : undefined;
	const socket: unknown =
		typeof incoming === "object" && incoming !== null ? Reflect.get(incoming, "socket") : undefined;
	const address: unknown =
		typeof socket === "object" && socket !== null ? Reflect.get(socket, "remoteAddress") : undefined;
	return typeof address === "string" ? address : null;
}

export function loopbackPeer(address: string | null): boolean {
	if (address === null) return false;
	const plain = address.toLowerCase().startsWith("::ffff:") ? address.slice(7) : address;
	if (isIP(plain) === 4) return plain.split(".")[0] === "127";
	return isIP(plain) === 6 && plain === "::1";
}

export function refuseOutsideLocalAuthority(request: Request, env: unknown, mode: string): Response | null {
	if (mode !== "local") return null;
	if (loopbackPeer(peerAddress(env)) && !FORWARDING_HEADERS.some((name) => request.headers.has(name))) return null;
	return Response.json(
		{
			error:
				"This Signet runs in local mode and only answers programs on this machine directly. Requests through a proxy, Tailscale, or another device are refused.",
			reason: "local_mode_loopback_only",
		},
		{ status: 403 },
	);
}
