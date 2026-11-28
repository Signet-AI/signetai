import { createAdaptorServer } from "@hono/node-server";

type AdaptorServerOptions = Parameters<typeof createAdaptorServer>[0];

export type SignetHttpServerOptions = AdaptorServerOptions;

export function createSignetHttpServer(opts: SignetHttpServerOptions): ReturnType<typeof createAdaptorServer> {
	const options: AdaptorServerOptions = {
		...opts,
		overrideGlobalObjects: false,
		fetch: (request, env) => {
			const bodyless = request.method === "GET" || request.method === "HEAD";
			const native = new Request(request.url, {
				method: request.method,
				headers: request.headers,
				signal: request.signal,
				...(bodyless ? {} : { body: request.body, duplex: "half" }),
			});
			return opts.fetch(native, env);
		},
	};
	return createAdaptorServer(options);
}
