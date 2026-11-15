/**
 * Files from a bundle: a download that resumes and checks its sha256, and the
 * check of a whole folder against its CHECKSUMS.sha256. The History snapshot
 * and the monthly deltas ship behind links that work for an hour: a Builder or
 * Pro key asks for them (sk.download.file and sk.download.bundle, through POST
 * /v1/downloads/{bundle}/url), and the dashboard hands them out too. This
 * module takes the link itself.
 */

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { ChecksumError, SkewtapeError } from "./errors.js";

export interface DownloadOptions {
  /** The expected sha256 (hex); the file is checked after the download and a wrong one is deleted. */
  sha256?: string | undefined;
  /** Called after each chunk with the bytes so far and the total when known. */
  onProgress?: ((done: number, total: number | undefined) => void) | undefined;
  /** The fetch to use (the global one by default). The file host never sees the API key. */
  fetch?: typeof fetch | undefined;
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function sizeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

// The file's size from a 416's Content-Range header, "bytes */N".
function unsatisfiedTotal(resp: Response): number | undefined {
  const range = resp.headers.get("content-range") ?? "";
  if (!range.startsWith("bytes */")) return undefined;
  const n = Number(range.slice("bytes */".length));
  return Number.isFinite(n) ? n : undefined;
}

function totalSize(resp: Response, have: number): number | undefined {
  const range = resp.headers.get("content-range");
  if (range && range.includes("/")) {
    const n = Number(range.slice(range.lastIndexOf("/") + 1));
    return Number.isFinite(n) ? n : undefined;
  }
  const length = resp.headers.get("content-length");
  if (length) {
    const n = Number(length);
    return Number.isFinite(n) ? have + n : undefined;
  }
  return undefined;
}

/** Whether dest already holds the file whose sha256 (hex) is given. */
export async function holds(dest: string, sha256: string): Promise<boolean> {
  return (await exists(dest)) && (await sha256Of(dest)) === sha256.toLowerCase();
}

/**
 * Download url to dest, resuming a partial download (dest plus .part) with a
 * Range request, and verify sha256 when given. A dest that exists with the
 * expected sha256 is not downloaded again; a .part that already holds the
 * whole file (the host answers 416 to the range) goes straight to the check.
 * Returns dest.
 */
export async function downloadFile(url: string, dest: string, options: DownloadOptions = {}): Promise<string> {
  const fetchFn = options.fetch ?? fetch;
  const expected = options.sha256?.toLowerCase();
  if (expected && (await sizeOf(dest)) > 0 && (await sha256Of(dest)) === expected) return dest;
  await mkdir(dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  let have = await sizeOf(part);
  for (let attempt = 0; attempt < 2; attempt++) {
    const resp = await fetchFn(url, { headers: have ? { Range: `bytes=${have}-` } : {} });
    if (have && resp.status === 416) {
      // 416 on a resume: the .part is whole when the file's size (Content-Range: bytes */N)
      // is what it holds; otherwise it is longer than the file or another file's, so start over.
      await resp.body?.cancel();
      if (unsatisfiedTotal(resp) === have) break;
      await unlink(part).catch(() => undefined);
      have = 0;
      continue;
    }
    if (have && resp.status === 200) have = 0; // the server ignored the range: start over
    else if (have && resp.status !== 206) throw new SkewtapeError(`download ${url}: HTTP ${resp.status} on resume`, { status: resp.status });
    else if (!have && resp.status !== 200) throw new SkewtapeError(`download ${url}: HTTP ${resp.status}`, { status: resp.status });
    if (!resp.body) throw new SkewtapeError(`download ${url}: no body`, { status: resp.status });
    const total = totalSize(resp, have);
    let done = have;
    const progress = options.onProgress;
    const counted = Readable.from(countChunks(resp.body, (n) => {
      done += n;
      progress?.(done, total);
    }));
    await pipeline(counted, createWriteStream(part, { flags: have ? "a" : "w" }));
    break;
  }
  if (expected) {
    const actual = await sha256Of(part);
    if (actual !== expected) {
      await unlink(part).catch(() => undefined);
      throw new ChecksumError(dest, expected, actual);
    }
  }
  await rename(part, dest);
  return dest;
}

async function* countChunks(body: ReadableStream<Uint8Array>, onChunk: (n: number) => void): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    onChunk(value.byteLength);
    yield value;
  }
}

/**
 * Check every file a bundle's CHECKSUMS.sha256 lists ("<sha256>  <path>", one
 * per line). Returns the paths checked; throws ChecksumError on the first
 * mismatch and SkewtapeError on a listed file that is missing or on a path
 * that leaves the folder (absolute, or with a .. segment).
 */
export async function verifyChecksums(folder: string, checksums = "CHECKSUMS.sha256"): Promise<string[]> {
  const text = await readFile(join(folder, checksums), "utf8");
  const checked: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const space = line.indexOf(" ");
    const digest = line.slice(0, space).toLowerCase();
    const rel = line.slice(space + 1).trim().replace(/^\*/, "");
    if (isAbsolute(rel) || rel.split(/[\\/]+/).includes("..")) throw new SkewtapeError(`${checksums} names ${rel}, a path outside the folder`);
    const path = join(folder, rel);
    if ((await sizeOf(path)) === 0 && !(await exists(path))) throw new SkewtapeError(`${path}: listed in ${checksums} and missing`);
    const actual = await sha256Of(path);
    if (actual !== digest) throw new ChecksumError(path, digest, actual);
    checked.push(path);
  }
  return checked;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
