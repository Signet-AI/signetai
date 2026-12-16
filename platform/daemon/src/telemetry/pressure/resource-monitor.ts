import type { ptr } from "bun:ffi";
import { createRequire } from "node:module";
import { readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
	establishEventLoopHeartbeatBaseline,
	getEventLoopLiveness,
	recordEventLoopHeartbeat,
	recordEventLoopLag,
} from "../../db/observability/observability";
import { logger } from "../../runtime/logging/logger";
import { reportEventLoopLag, tickPressureState } from "./system-pressure";

const requireFfi: (id: string) => typeof import("bun:ffi") = createRequire(import.meta.url);

const pid = process.pid;
const fdDir = `/proc/${pid}/fd`;
const BYTES_PER_MIB = 1024 * 1024;
const RUSAGE_INFO_V4 = 4;
const PROC_PIDLISTFDS = 1;
const PROC_FDINFO_SIZE = 8;
const PROC_FDTYPE_SOCKET = 2;
const PROC_FDTYPE_PIPE = 6;
const INITIAL_MACOS_FD_BUFFER_SIZE = 4096;
const MAX_MACOS_FD_BUFFER_SIZE = 1024 * 1024;
const MACOS_ERRNO_EPERM = 1;
const MACOS_ERRNO_ESRCH = 3;
const MACOS_ERRNO_EINTR = 4;
const MACOS_ERRNO_ENOMEM = 12;
const MACOS_ERRNO_EACCES = 13;
const MACOS_ERRNO_EINVAL = 22;
const MACOS_ERRNO_ENOTSUP = 45;
const RUSAGE_INFO_V4_SIZE = 296;
const RUSAGE_INFO_PHYS_FOOTPRINT_OFFSET = 72;
const RUSAGE_INFO_PEAK_PHYS_FOOTPRINT_OFFSET = 240;

export interface PhysicalMemoryUsage {
	readonly current: number;
	readonly peak: number;
}

type PhysicalMemoryReader = () => PhysicalMemoryUsage | null;

interface LibprocHandle {
	readonly symbols: {
		readonly proc_pid_rusage: (pid: number, flavor: number, buffer: ReturnType<typeof ptr>) => number;
		readonly proc_pidinfo: (
			pid: number,
			flavor: number,
			arg: number,
			buffer: ReturnType<typeof ptr>,
			bufferSize: number,
		) => number;
	};
}

interface LibSystemHandle {
	readonly symbols: {
		readonly __error: () => ReturnType<typeof ptr>;
		readonly memset: (destination: ReturnType<typeof ptr>, value: number, size: number) => ReturnType<typeof ptr>;
	};
}

interface FileDescriptorUsage {
	readonly total: number | null;
	readonly memoryMd: number | null;
	readonly sockets: number | null;
	readonly inotify: number | null;
	readonly pipes: number | null;
	readonly db: number | null;
	readonly other: number | null;
}

let libprocHandle: LibprocHandle | null | undefined;
let libSystemHandle: LibSystemHandle | null | undefined;

function loadLibproc(): LibprocHandle | null {
	if (libprocHandle !== undefined) return libprocHandle;
	try {
		libprocHandle = requireFfi("bun:ffi").dlopen("/usr/lib/libproc.dylib", {
			proc_pid_rusage: {
				args: ["i32", "i32", "ptr"],
				returns: "i32",
			},
			proc_pidinfo: {
				args: ["i32", "i32", "u64", "ptr", "i32"],
				returns: "i32",
			},
		}) as LibprocHandle;
	} catch {
		libprocHandle = null;
	}
	return libprocHandle;
}

function loadLibSystem(): LibSystemHandle | null {
	if (libSystemHandle !== undefined) return libSystemHandle;
	try {
		libSystemHandle = requireFfi("bun:ffi").dlopen("/usr/lib/libSystem.B.dylib", {
			__error: {
				args: [],
				returns: "ptr",
			},
			memset: {
				args: ["ptr", "i32", "u64"],
				returns: "ptr",
			},
		}) as LibSystemHandle;
	} catch {
		libSystemHandle = null;
	}
	return libSystemHandle;
}

function unavailableFileDescriptorUsage(): FileDescriptorUsage {
	return {
		total: null,
		memoryMd: null,
		sockets: null,
		inotify: null,
		pipes: null,
		db: null,
		other: null,
	};
}
export function parseMacOsFdInfo(raw: Uint8Array): FileDescriptorUsage {
	if (raw.byteLength % PROC_FDINFO_SIZE !== 0) return unavailableFileDescriptorUsage();

	const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
	let sockets = 0;
	let pipes = 0;
	let other = 0;
	for (let offset = 0; offset < raw.byteLength; offset += PROC_FDINFO_SIZE) {
		const type = view.getUint32(offset + 4, true);
		if (type === PROC_FDTYPE_SOCKET) sockets++;
		else if (type === PROC_FDTYPE_PIPE) pipes++;
		else other++;
	}

	return {
		total: sockets + pipes + other,
		memoryMd: null,
		sockets,
		inotify: null,
		pipes,
		db: null,
		other,
	};
}

type MacOsProcPidInfoResult =
	| { readonly kind: "success"; readonly bytes: number }
	| { readonly kind: "retry" }
	| { readonly kind: "grow" }
	| {
			readonly kind: "unavailable";
			readonly reason: "process-gone" | "permission-denied" | "invalid-request" | "unsupported" | "unknown";
	  };
export function classifyMacOsProcPidInfoResult(bytes: number, errno: number | null): MacOsProcPidInfoResult {
	if (bytes > 0) return { kind: "success", bytes };
	if (bytes < 0) return { kind: "unavailable", reason: "unknown" };
	if (errno === null) return { kind: "unavailable", reason: "unknown" };
	if (errno === 0) return { kind: "success", bytes: 0 };
	if (errno === MACOS_ERRNO_EINTR) return { kind: "retry" };
	if (errno === MACOS_ERRNO_ENOMEM) return { kind: "grow" };
	if (errno === MACOS_ERRNO_ESRCH) return { kind: "unavailable", reason: "process-gone" };
	if (errno === MACOS_ERRNO_EPERM || errno === MACOS_ERRNO_EACCES) {
		return { kind: "unavailable", reason: "permission-denied" };
	}
	if (errno === MACOS_ERRNO_EINVAL) return { kind: "unavailable", reason: "invalid-request" };
	if (errno === MACOS_ERRNO_ENOTSUP) return { kind: "unavailable", reason: "unsupported" };
	return { kind: "unavailable", reason: "unknown" };
}

function readMacOsFileDescriptors(): FileDescriptorUsage {
	if (process.platform !== "darwin") return unavailableFileDescriptorUsage();
	const libproc = loadLibproc();
	const libSystem = loadLibSystem();
	if (!libproc || !libSystem) return unavailableFileDescriptorUsage();
	const errnoPointer = libSystem.symbols.__error();
	if (!errnoPointer) return unavailableFileDescriptorUsage();

	let interruptedAttempts = 0;
	for (let bufferSize = INITIAL_MACOS_FD_BUFFER_SIZE; bufferSize <= MAX_MACOS_FD_BUFFER_SIZE; ) {
		const raw = new Uint8Array(bufferSize);
		libSystem.symbols.memset(errnoPointer, 0, 4);
		const bytes = libproc.symbols.proc_pidinfo(pid, PROC_PIDLISTFDS, 0, requireFfi("bun:ffi").ptr(raw), bufferSize);
		const result = classifyMacOsProcPidInfoResult(bytes, requireFfi("bun:ffi").read.i32(errnoPointer, 0));
		if (result.kind === "retry") {
			if (interruptedAttempts++ >= 2) return unavailableFileDescriptorUsage();
			continue;
		}
		if (result.kind === "grow") {
			bufferSize *= 2;
			continue;
		}
		if (result.kind === "unavailable") return unavailableFileDescriptorUsage();
		if (result.bytes < bufferSize) return parseMacOsFdInfo(raw.subarray(0, result.bytes));
		bufferSize *= 2;
	}
	return unavailableFileDescriptorUsage();
}

function readLinuxFileDescriptors(): FileDescriptorUsage {
	const usage = {
		total: 0,
		memoryMd: 0,
		sockets: 0,
		inotify: 0,
		pipes: 0,
		db: 0,
		other: 0,
	};

	try {
		const entries = readdirSync(fdDir);
		usage.total = entries.length;

		for (const fd of entries) {
			try {
				const target = readlinkSync(join(fdDir, fd));
				if ((target.includes("/memory/") || target.includes("/transcripts/")) && target.endsWith(".md"))
					usage.memoryMd++;
				else if (target.startsWith("socket:")) usage.sockets++;
				else if (target.includes("inotify")) usage.inotify++;
				else if (target.startsWith("pipe:")) usage.pipes++;
				else if (target.includes("memories.db") || target.includes("signet.db")) usage.db++;
				else usage.other++;
			} catch {
				usage.other++;
			}
		}
	} catch {
		return unavailableFileDescriptorUsage();
	}

	return usage;
}

function readFileDescriptors(): FileDescriptorUsage {
	if (process.platform === "linux") return readLinuxFileDescriptors();
	if (process.platform === "darwin") return readMacOsFileDescriptors();
	return unavailableFileDescriptorUsage();
}
function readMacOsPhysicalMemory(): PhysicalMemoryUsage | null {
	if (process.platform !== "darwin") return null;
	const libproc = loadLibproc();
	if (!libproc) return null;

	const raw = new Uint8Array(RUSAGE_INFO_V4_SIZE);
	if (libproc.symbols.proc_pid_rusage(pid, RUSAGE_INFO_V4, requireFfi("bun:ffi").ptr(raw)) !== 0) return null;

	const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
	return {
		current: Math.round(Number(view.getBigUint64(RUSAGE_INFO_PHYS_FOOTPRINT_OFFSET, true)) / BYTES_PER_MIB),
		peak: Math.round(Number(view.getBigUint64(RUSAGE_INFO_PEAK_PHYS_FOOTPRINT_OFFSET, true)) / BYTES_PER_MIB),
	};
}

export interface ResourceSnapshot {
	total: number | null;
	memoryMd: number | null;
	sockets: number | null;
	inotify: number | null;
	pipes: number | null;
	db: number | null;
	other: number | null;
	rss: number;
	heapUsed: number;
	physicalFootprint: number | null;
	peakPhysicalFootprint: number | null;
	cpuPercent: number | null;
}

function processOnlyResourceSnapshot(): ResourceSnapshot {
	const mem = process.memoryUsage();
	return {
		total: null,
		memoryMd: null,
		sockets: null,
		inotify: null,
		pipes: null,
		db: null,
		other: null,
		rss: Math.round(mem.rss / 1024 / 1024),
		heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
		physicalFootprint: null,
		peakPhysicalFootprint: null,
		cpuPercent: null,
	};
}
let cachedResourceSnapshot: ResourceSnapshot = processOnlyResourceSnapshot();

let lastCpuUsage: NodeJS.CpuUsage | null = null;
let lastCpuSampleAt: number | null = null;

function readCpuPercent(): number | null {
	try {
		const now = performance.now();
		const usage = process.cpuUsage();
		const previous = lastCpuUsage;
		const previousAt = lastCpuSampleAt;
		lastCpuUsage = usage;
		lastCpuSampleAt = now;
		if (!previous || previousAt === null) return null;
		const elapsedMs = now - previousAt;
		if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return null;
		const cpuMicros = Math.max(0, usage.user - previous.user) + Math.max(0, usage.system - previous.system);
		return Math.max(0, Math.min(1000, (cpuMicros / (elapsedMs * 1000)) * 100));
	} catch {
		return null;
	}
}

function snapshotResources(readPhysicalMemory: PhysicalMemoryReader = readMacOsPhysicalMemory): ResourceSnapshot {
	const snap: ResourceSnapshot = {
		total: null,
		memoryMd: null,
		sockets: null,
		inotify: null,
		pipes: null,
		db: null,
		other: null,
		rss: 0,
		heapUsed: 0,
		physicalFootprint: null,
		peakPhysicalFootprint: null,
		cpuPercent: null,
	};

	const fdUsage = readFileDescriptors();
	snap.total = fdUsage.total;
	snap.memoryMd = fdUsage.memoryMd;
	snap.sockets = fdUsage.sockets;
	snap.inotify = fdUsage.inotify;
	snap.pipes = fdUsage.pipes;
	snap.db = fdUsage.db;
	snap.other = fdUsage.other;

	const mem = process.memoryUsage();
	snap.rss = Math.round(mem.rss / 1024 / 1024);
	snap.heapUsed = Math.round(mem.heapUsed / 1024 / 1024);
	const physicalMemory = readPhysicalMemory();
	if (physicalMemory) {
		snap.physicalFootprint = physicalMemory.current;
		snap.peakPhysicalFootprint = physicalMemory.peak;
	}
	snap.cpuPercent = readCpuPercent();

	return snap;
}

export function getResourceSnapshot(readPhysicalMemory?: PhysicalMemoryReader): ResourceSnapshot {
	const snapshot = snapshotResources(readPhysicalMemory);
	if (readPhysicalMemory === undefined) cachedResourceSnapshot = snapshot;
	return snapshot;
}
export function getCachedResourceSnapshot(): ResourceSnapshot {
	return cachedResourceSnapshot;
}

export function logFdSnapshot(stage: string): ResourceSnapshot {
	const snap = snapshotResources();
	cachedResourceSnapshot = snap;
	logger.info("resources", `[${stage}]`, {
		total: snap.total,
		memoryMd: snap.memoryMd,
		sockets: snap.sockets,
		inotify: snap.inotify,
		pipes: snap.pipes,
		db: snap.db,
		other: snap.other,
		rss: `${snap.rss}MB`,
		heap: `${snap.heapUsed}MB`,
		...(snap.physicalFootprint !== null ? { physicalFootprint: `${snap.physicalFootprint}MB` } : {}),
		...(snap.cpuPercent !== null ? { cpuPercent: `${Math.round(snap.cpuPercent)}%` } : {}),
	});
	return snap;
}

let eventLoopTimer: ReturnType<typeof setInterval> | null = null;
let fdPollTimer: ReturnType<typeof setInterval> | null = null;
let lastLoggedEventLoopLatchId = 0;
export function startEventLoopMonitor(intervalMs = 2000): void {
	if (eventLoopTimer) {
		clearInterval(eventLoopTimer);
	}
	let lastTick = Date.now();
	lastLoggedEventLoopLatchId = 0;
	establishEventLoopHeartbeatBaseline(lastTick, intervalMs);
	eventLoopTimer = setInterval(() => {
		const now = Date.now();
		const lag = now - lastTick - intervalMs;
		reportEventLoopLag(lag);
		recordEventLoopLag(lag);
		recordEventLoopHeartbeat(now, intervalMs);
		const liveness = getEventLoopLiveness(now);
		if (liveness.status === "wedged" && liveness.latchId !== lastLoggedEventLoopLatchId) {
			lastLoggedEventLoopLatchId = liveness.latchId;
			logger.error("resources", "Event-loop stall latched", undefined, {
				stallMs: liveness.stallMs,
				syncDbCallSites: liveness.syncDbCallSites,
			});
		}
		tickPressureState();
		lastTick = now;
	}, intervalMs);
	if (eventLoopTimer.unref) eventLoopTimer.unref();
}
export function startFdPollMonitor(intervalMs = 30_000): void {
	if (fdPollTimer) {
		clearInterval(fdPollTimer);
	}
	let prev: ResourceSnapshot | null = snapshotResources();
	cachedResourceSnapshot = prev;
	fdPollTimer = setInterval(() => {
		const snap = snapshotResources();
		cachedResourceSnapshot = snap;
		const delta = prev
			? {
					total: snap.total !== null && prev.total !== null ? snap.total - prev.total : null,
					memoryMd: snap.memoryMd !== null && prev.memoryMd !== null ? snap.memoryMd - prev.memoryMd : null,
					sockets: snap.sockets !== null && prev.sockets !== null ? snap.sockets - prev.sockets : null,
				}
			: null;
		logger.debug("resources", "[periodic]", {
			total: snap.total,
			memoryMd: snap.memoryMd,
			sockets: snap.sockets,
			db: snap.db,
			rss: `${snap.rss}MB`,
			...(delta?.total !== null && delta?.total !== undefined ? { delta_total: delta.total } : {}),
			...(delta?.memoryMd !== null && delta?.memoryMd !== undefined ? { delta_memoryMd: delta.memoryMd } : {}),
		});
		prev = snap;
	}, intervalMs);
	if (fdPollTimer.unref) fdPollTimer.unref();
}

export function stopResourceMonitors(): void {
	if (eventLoopTimer) {
		clearInterval(eventLoopTimer);
		eventLoopTimer = null;
	}
	if (fdPollTimer) {
		clearInterval(fdPollTimer);
		fdPollTimer = null;
	}
}
