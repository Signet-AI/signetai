export type ProjectionOpen = "directory" | "read" | "create";

export interface ProjectionFileInfo {
	readonly stamp: string;
	readonly size: number;
	readonly regular: boolean;
}

export interface RetainedFile {
	info(): Promise<ProjectionFileInfo>;
	read(bytes: Buffer, offset: number): Promise<number>;
	close(): Promise<void>;
}

export interface RetainedDirectory {
	entries(): AsyncIterable<string>;
	open(name: string): Promise<RetainedFile | null>;
	unlink(name: string, expected: string, beforeUnlink: () => void): Promise<void>;
	sync(): Promise<void>;
}

export interface ProjectionFilesystem {
	root(path: string): number;
	open(parent: number, name: string, mode: ProjectionOpen): number | null;
	mkdir(parent: number, name: string): void;
	info(handle: number): ProjectionFileInfo;
	read(handle: number, bytes: Buffer, offset: number): number;
	write(handle: number, bytes: Buffer): void;
	syncFile(handle: number): void;
	syncDirectory?: (handle: number) => void;
	flushRenamedFileWithoutDirectorySync?: (handle: number) => void;
	replace(parent: number, handle: number, temporary: string, name: string): void;
	discard(parent: number, handle: number, name: string): void;
	close(handle: number): void;
}
