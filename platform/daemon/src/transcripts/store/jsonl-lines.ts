import { createReadStream } from "node:fs";

export async function* jsonlLines(path: string): AsyncGenerator<string> {
	const stream = createReadStream(path, { encoding: "utf8" });
	let rest = "";
	try {
		for await (const chunk of stream) {
			const text = rest + String(chunk);
			let start = 0;
			for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
				yield stripCr(text.slice(start, end));
				start = end + 1;
			}
			rest = text.slice(start);
		}
		if (rest.length > 0) yield stripCr(rest);
	} finally {
		stream.destroy();
	}
}

function stripCr(line: string): string {
	return line.endsWith("\r") ? line.slice(0, -1) : line;
}
