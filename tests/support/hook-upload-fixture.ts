import { randomUUID } from "node:crypto";

export class HookUploadFixture {
	readonly uploadId = randomUUID();
	readonly declarations: unknown[] = [];
	private readonly chunks: Buffer[] = [];
	constructor(private readonly mode: "local" | "team" = "team") {}
	get transcript(): string {
		return Buffer.concat(this.chunks).toString("utf8");
	}
	async handle(request: Request): Promise<Response | undefined> {
		const path = new URL(request.url).pathname;
		if (request.method === "HEAD" && path === "/") return new Response(null);
		if (request.method === "GET" && path === "/api/auth/methods") return Response.json({ mode: this.mode });
		if (request.method === "POST" && path === "/api/hooks/session-end/uploads") {
			this.declarations.push(await request.json());
			return Response.json({ uploadId: this.uploadId, receivedBytes: 0, chunkBytes: 65536 });
		}
		if (path !== `/api/hooks/session-end/uploads/${this.uploadId}`) return undefined;
		if (request.method === "PATCH") this.chunks.push(Buffer.from(await request.arrayBuffer()));
		else if (request.method !== "GET") return new Response(null, { status: 405 });
		return Response.json({
			uploadId: this.uploadId,
			receivedBytes: Buffer.concat(this.chunks).length,
			chunkBytes: 65536,
		});
	}
}
