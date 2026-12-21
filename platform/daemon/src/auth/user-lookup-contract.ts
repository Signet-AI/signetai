import { z } from "zod";

const text = z.string().trim().min(1).max(128);

export const userLookupInput = z
	.object({ q: text.min(2), limit: z.coerce.number().int().min(1).max(50).default(20), cursor: text.optional() })
	.strict();
