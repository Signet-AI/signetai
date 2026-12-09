import { closure, finish, metadata, type Metadata } from "./core-guardrails.ts";

const networkCrates = new Set([
	"hyper",
	"hyper-util",
	"reqwest",
	"ureq",
	"rustls",
	"rustls-pki-types",
	"rustls-webpki",
	"native-tls",
	"openssl",
	"openssl-sys",
	"openssl-probe",
	"mio",
	"socket2",
	"h2",
	"curl",
	"curl-sys",
	"isahc",
	"surf",
	"attohttpc",
	"tiny_http",
	"async-net",
	"async-io",
	"smol",
	"quinn",
	"quinn-proto",
	"s2n-quic",
	"tungstenite",
	"tokio-tungstenite",
	"tokio-native-tls",
	"tokio-rustls",
	"async-std",
	"trust-dns-resolver",
	"hickory-resolver",
]);

export function auditCoreNetwork(data: Metadata): readonly string[] {
	const violations: string[] = [];
	for (const owner of data.packages.filter((pkg) => ["signet-core", "signet-core-sqlite"].includes(pkg.name))) {
		const dependencies = closure(data, owner.id);
		for (const dependency of data.packages.filter((pkg) => dependencies.has(pkg.id))) {
			const features = data.resolve.nodes.find((node) => node.id === dependency.id)?.features ?? [];
			if (
				networkCrates.has(dependency.name) ||
				(dependency.name === "tokio" && features.some((feature) => ["net", "full"].includes(feature)))
			) {
				violations.push(`${owner.name} depends on network crate ${dependency.name}`);
			}
		}
	}
	return violations;
}

if (import.meta.main) finish(auditCoreNetwork(metadata()));
