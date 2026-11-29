declare module "node:fs/promises" {
  export interface Dirent {
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
  }

  export interface Stats {
    size: number;
    isDirectory(): boolean;
    isFile(): boolean;
  }

  export interface FileHandle {
    read(buffer: Uint8Array, offset: number, length: number, position: number | null): Promise<{ bytesRead: number; buffer: Uint8Array }>;
    stat(): Promise<Stats>;
    close(): Promise<void>;
  }

  export function open(path: string, flags?: string): Promise<FileHandle>;
  export function stat(path: string): Promise<Stats>;
  export function readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>;
  export function readdir(path: string): Promise<string[]>;
  export function readFile(path: string, encoding: BufferEncoding): Promise<string>;
  export function readFile(path: string): Promise<Buffer>;
  export function writeFile(path: string, data: string | Uint8Array, encoding?: BufferEncoding): Promise<void>;
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>;
  export function mkdtemp(prefix: string): Promise<string>;
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  export function rename(oldPath: string, newPath: string): Promise<void>;
  export function cp(src: string, dest: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
}

declare module "node:path" {
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  export function dirname(path: string): string;
  export function basename(path: string): string;
  export function relative(from: string, to: string): string;
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
  export function pathToFileURL(path: string): URL;
}

declare module "node:os" {
  export function tmpdir(): string;
}

declare module "node:child_process" {
  export function execFileSync(
    file: string,
    args?: readonly string[],
    options?: { cwd?: string; stdio?: "inherit" | "pipe" | "ignore"; encoding?: BufferEncoding },
  ): string | Buffer;
}

declare module "node:crypto" {
  export interface Hash {
    update(data: string | Uint8Array, inputEncoding?: BufferEncoding): Hash;
    digest(encoding: "hex"): string;
    digest(): Buffer;
  }
  export function createHash(algorithm: "sha256"): Hash;
  export function randomBytes(size: number): Buffer;
}

type BufferEncoding = "utf8" | "utf-8" | "hex" | "base64" | "latin1";

interface Buffer extends Uint8Array {
  toString(encoding?: BufferEncoding, start?: number, end?: number): string;
  readUInt8(offset?: number): number;
  readUInt16LE(offset?: number): number;
  readUInt32LE(offset?: number): number;
  readBigUInt64LE(offset?: number): bigint;
  subarray(start?: number, end?: number): Buffer;
  copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
  equals(otherBuffer: Uint8Array): boolean;
}

declare var Buffer: {
  from(data: string | Uint8Array | readonly number[], encoding?: BufferEncoding): Buffer;
  alloc(size: number): Buffer;
  allocUnsafe(size: number): Buffer;
  byteLength(string: string, encoding?: BufferEncoding): number;
  concat(list: readonly Uint8Array[], totalLength?: number): Buffer;
  isBuffer(obj: unknown): obj is Buffer;
};

declare var process: {
  argv: string[];
  execPath: string;
  exitCode?: number;
  exit(code?: number): never;
  stdout: { write(chunk: string): boolean };
  stderr: { write(chunk: string): boolean };
};
