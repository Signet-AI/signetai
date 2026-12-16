import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { pack, unpack } from "msgpackr";

test("C handle close is idempotent and concurrent calls never use freed memory", () => {
	const core = resolve(import.meta.dir, "../..");
	const configured = process.env.CARGO_TARGET_DIR;
	const target =
		configured === undefined ? join(core, "target") : isAbsolute(configured) ? configured : resolve(core, configured);
	const name =
		process.platform === "win32"
			? "signet_core_ffi.dll"
			: process.platform === "darwin"
				? "libsignet_core_ffi.dylib"
				: "libsignet_core_ffi.so";
	const library = process.env.SIGNET_CORE_FFI_PATH ?? join(target, "release", name);
	const directory = mkdtempSync(join(tmpdir(), "core-ffi-"));
	const request = Buffer.from(
		pack({
			path: join(directory, "signet.db"),
			options: { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" },
		}),
	).toString("base64");
	const status = Buffer.from(pack({ op: "status", payload: {} })).toString("base64");
	const script = `import ctypes,base64,json,sys,concurrent.futures
lib=ctypes.CDLL(sys.argv[1])
class Buffer(ctypes.Structure):
 _fields_=[("data",ctypes.c_void_p),("len",ctypes.c_size_t)]
lib.signet_core_open.argtypes=[ctypes.c_void_p,ctypes.c_size_t,ctypes.POINTER(Buffer)]
lib.signet_core_open.restype=ctypes.c_void_p
lib.signet_core_call.argtypes=[ctypes.c_void_p,ctypes.c_void_p,ctypes.c_size_t,ctypes.POINTER(Buffer)]
lib.signet_core_call.restype=ctypes.c_int
lib.signet_core_close.argtypes=[ctypes.c_void_p]
lib.signet_core_buffer_free.argtypes=[Buffer]
def take(out):
 result=base64.b64encode(ctypes.string_at(out.data,out.len)).decode()
 lib.signet_core_buffer_free(out)
 return result
req=base64.b64decode(sys.argv[2]);out=Buffer();handle=lib.signet_core_open(req,len(req),ctypes.byref(out));opened=take(out)
if not handle: raise RuntimeError(opened)
status=base64.b64decode(sys.argv[3])
def call(_):
 out=Buffer();code=lib.signet_core_call(handle,status,len(status),ctypes.byref(out));return [code,take(out)]
with concurrent.futures.ThreadPoolExecutor(4) as pool: live=list(pool.map(call,range(16)))
lib.signet_core_close(handle)
lib.signet_core_close(handle)
closed=call(0)
with concurrent.futures.ThreadPoolExecutor(4) as pool: after=list(pool.map(call,range(16)))
print(json.dumps({"opened":opened,"live":live,"closed":closed,"after":after}))
`;
	try {
		const result = spawnSync("python", ["-c", script, library, request, status], { encoding: "utf8", timeout: 30000 });
		assert.equal(result.status, 0, result.stderr);
		const parsed: unknown = JSON.parse(result.stdout);
		assert.ok(
			typeof parsed === "object" && parsed !== null && "live" in parsed && "closed" in parsed && "after" in parsed,
		);
		assert.ok(Array.isArray(parsed.live));
		assert.ok(Array.isArray(parsed.after));
		assert.ok(Array.isArray(parsed.closed));
		for (const response of parsed.live) {
			assert.ok(Array.isArray(response));
			assert.equal(response[0], 0);
			const decoded: unknown = unpack(Buffer.from(String(response[1]), "base64"));
			assert.ok(typeof decoded === "object" && decoded !== null && "ok" in decoded);
		}
		for (const response of [parsed.closed, ...parsed.after]) {
			assert.ok(Array.isArray(response));
			assert.equal(response[0], -1);
			const decoded: unknown = unpack(Buffer.from(String(response[1]), "base64"));
			assert.ok(typeof decoded === "object" && decoded !== null && "error" in decoded);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
