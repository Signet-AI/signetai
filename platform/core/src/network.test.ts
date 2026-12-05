import { describe, expect, test } from "bun:test";
import { isTailnetAddress, normalizePublicUrl, planListenAddresses } from "./network";

const interfaces = {
	lo: [
		{ address: "127.0.0.1", internal: true },
		{ address: "::1", internal: true },
	],
	eth0: [
		{ address: "192.168.1.5", internal: false },
		{ address: "fde5:38f2:fd5e:4163::1", internal: false },
	],
	tailscale0: [
		{ address: "100.119.174.58", internal: false },
		{ address: "fd7a:115c:a1e0::6801:ae3f", internal: false },
		{ address: "fe80::361a:74df:c37e:4d84", internal: false },
	],
};

describe("listen address planning", () => {
	test("recognizes only tailnet ranges", () => {
		expect(isTailnetAddress("100.64.0.1")).toBe(true);
		expect(isTailnetAddress("100.127.255.254")).toBe(true);
		expect(isTailnetAddress("100.128.0.1")).toBe(false);
		expect(isTailnetAddress("fd7a:115c:a1e0:ab12::1")).toBe(true);
		expect(isTailnetAddress("fd7a:115c:a1e1::1")).toBe(false);
		expect(isTailnetAddress("0.0.0.0")).toBe(false);
		expect(isTailnetAddress("not-an-ip")).toBe(false);
	});

	test("team-mode tailscale binds loopback and tailnet addresses, never the wildcard", () => {
		const plan = planListenAddresses({ mode: "tailscale", bind: null, authMode: "team", interfaces });
		expect(plan).toEqual({
			addresses: ["127.0.0.1", "100.119.174.58", "fd7a:115c:a1e0::6801:ae3f"],
			status: "tailnet",
			reason: null,
		});
		expect(plan.addresses).not.toContain("0.0.0.0");
		expect(plan.addresses).not.toContain("192.168.1.5");
	});

	test("team-mode tailscale without a tailnet interface stays on loopback and says so", () => {
		expect(planListenAddresses({ mode: "tailscale", bind: null, authMode: "team", interfaces: { lo: [] } })).toEqual({
			addresses: ["127.0.0.1"],
			status: "unavailable",
			reason: "no_tailnet_address",
		});
	});

	test("localhost mode and loopback binds stay on loopback", () => {
		expect(planListenAddresses({ mode: "localhost", bind: null, authMode: "local", interfaces })).toEqual({
			addresses: ["127.0.0.1"],
			status: "loopback",
			reason: null,
		});
		expect(planListenAddresses({ mode: "tailscale", bind: "localhost", authMode: "local", interfaces }).status).toBe(
			"loopback",
		);
	});

	test("outside team mode a non-loopback bind is refused and stays on loopback", () => {
		for (const authMode of ["local", "hybrid"])
			for (const [mode, bind] of [
				["tailscale", null],
				["localhost", "0.0.0.0"],
				["localhost", "192.168.1.5"],
				["tailscale", "100.119.174.58"],
			] as const)
				expect(planListenAddresses({ mode, bind, authMode, interfaces })).toEqual({
					addresses: ["127.0.0.1"],
					status: "refused",
					reason: `auth_mode_${authMode}`,
				});
	});

	test("an explicit bind in team mode is honored and reported as open", () => {
		expect(planListenAddresses({ mode: "localhost", bind: "0.0.0.0", authMode: "team", interfaces })).toEqual({
			addresses: ["0.0.0.0"],
			status: "open",
			reason: null,
		});
	});
});

describe("public URL rule", () => {
	test("refuses port 0 and any control character before parsing", () => {
		for (const raw of [
			"https://a.com:0",
			"https://a.com:00",
			"http://127.0.0.1:0",
			"https://a.com\0",
			"https://a.com/\0",
			"\0https://a.com",
			"https://a.\0com",
			"https://a.com\t",
			"https://a.c\tom",
			"https://a.com\n",
			"https://a.com\r\n",
			"https://a.com\x7f",
			"https://a.com\x1f",
		])
			expect(normalizePublicUrl(raw), JSON.stringify(raw)).toBeNull();
	});
	test("keeps real ports and normalizes the origin", () => {
		expect(normalizePublicUrl("https://a.com:8443/")).toBe("https://a.com:8443");
		expect(normalizePublicUrl("https://a.com:443")).toBe("https://a.com");
		expect(normalizePublicUrl("http://127.0.0.1:1")).toBe("http://127.0.0.1:1");
		expect(normalizePublicUrl("HTTPS://Pub.Example.test/")).toBe("https://pub.example.test");
	});
});
