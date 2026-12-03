import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const [state = "", log = "", host = "", ...args] = process.argv.slice(2);
const line = args.join(" ");
appendFileSync(log, `${line}\n`);
const fail = `${state}.fail`;
if (existsSync(fail) && line.startsWith(readFileSync(fail, "utf8").trim())) {
	process.stderr.write(`injected failure: ${line}\n`);
	process.exit(1);
}

type Config = {
	TCP?: Record<string, unknown>;
	Web?: Record<string, unknown>;
	AllowFunnel?: Record<string, unknown>;
};

const read = (): Config => (existsSync(state) ? JSON.parse(readFileSync(state, "utf8") || "{}") : {});
const save = (config: Config) => writeFileSync(state, JSON.stringify(config));
const https = args.find((arg) => arg.startsWith("--https="))?.slice(8);

if (line === "status --json") {
	process.stdout.write(JSON.stringify({ BackendState: "Running", Self: { DNSName: `${host}.` } }));
} else if (line === "serve status --json" || line === "funnel status --json") {
	process.stdout.write(JSON.stringify(read()));
} else if (args[0] === "serve" && args[1] === "--bg" && https && args.length === 4) {
	const config = read();
	config.TCP = { ...config.TCP, [https]: { HTTPS: true } };
	config.Web = { ...config.Web, [`${host}:${https}`]: { Handlers: { "/": { Proxy: args[3] } } } };
	save(config);
} else if (args[0] === "serve" && https && args[2] === "off" && args.length === 3) {
	const config = read();
	if (config.TCP) delete config.TCP[https];
	if (config.Web) delete config.Web[`${host}:${https}`];
	if (config.AllowFunnel) delete config.AllowFunnel[`${host}:${https}`];
	save(config);
} else {
	process.stderr.write(`unexpected tailscale ${line}\n`);
	process.exit(9);
}
