import { expect, test } from "bun:test";
import { loopbackPeer, refuseOutsideLocalAuthority } from "./local-authority";

const peer = (remoteAddress: string | undefined) => ({ incoming: { socket: { remoteAddress } } });

test("local authority answers only direct loopback peers", () => {
	for (const address of ["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1"]) expect(loopbackPeer(address)).toBe(true);
	for (const address of ["10.0.0.10", "100.100.7.8", "::", "0.0.0.0", "::ffff:10.0.0.1", "fd7a:115c:a1e0::1", ""])
		expect(loopbackPeer(address)).toBe(false);
	expect(loopbackPeer(null)).toBe(false);
});

test("local mode refuses remote peers and forwarded requests; other modes defer to authentication", async () => {
	const plain = new Request("http://127.0.0.1/api/memories");
	expect(refuseOutsideLocalAuthority(plain, peer("127.0.0.1"), "local")).toBeNull();
	const remote = refuseOutsideLocalAuthority(plain, peer("10.0.0.10"), "local");
	expect(remote?.status).toBe(403);
	expect(await remote?.json()).toMatchObject({ reason: "local_mode_loopback_only" });
	expect(refuseOutsideLocalAuthority(plain, {}, "local")?.status).toBe(403);
	for (const header of ["x-forwarded-for", "forwarded", "x-real-ip", "tailscale-user-login"]) {
		const forwarded = new Request("http://127.0.0.1/health", { headers: { [header]: "100.100.7.8" } });
		expect(refuseOutsideLocalAuthority(forwarded, peer("127.0.0.1"), "local")?.status, header).toBe(403);
		expect(refuseOutsideLocalAuthority(forwarded, peer("10.0.0.10"), "team"), header).toBeNull();
		expect(refuseOutsideLocalAuthority(forwarded, peer("10.0.0.10"), "hybrid"), header).toBeNull();
	}
});
