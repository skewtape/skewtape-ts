import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ChecksumError, SkewtapeError, downloadFile, verifyChecksums } from "../src/index.js";
import { MockAPI, sha256 } from "./mock.js";

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** A temporary folder for one test, removed afterwards. */
async function inTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "skewtape-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("download verifies the sha256 and resumes a partial file", () =>
  inTempDir(async (dir) => {
    const api = new MockAPI();
    const content = new Uint8Array(256 * 40).map((_, i) => i % 256);
    api.files["/files/fills.parquet"] = content;
    const dest = join(dir, "fills.parquet");
    await writeFile(`${dest}.part`, content.slice(0, 3000));
    const got = await downloadFile("https://files.example/files/fills.parquet", dest, { sha256: sha256(content), fetch: api.fetch });
    assert.equal(got, dest);
    assert.deepEqual(new Uint8Array(await readFile(dest)), content);
    assert.equal(await exists(`${dest}.part`), false);
    assert.equal(api.requests.at(-1)!.headers.get("range"), "bytes=3000-");
    const before = api.requests.length;
    await downloadFile("https://files.example/files/fills.parquet", dest, { sha256: sha256(content), fetch: api.fetch });
    assert.equal(api.requests.length, before, "already there with the right digest: no request");
  }));

test("download rejects a bad checksum and keeps nothing", () =>
  inTempDir(async (dir) => {
    const api = new MockAPI();
    api.files["/files/x.bin"] = new TextEncoder().encode("hello");
    const dest = join(dir, "x.bin");
    await assert.rejects(downloadFile("https://files.example/files/x.bin", dest, { sha256: "00".repeat(32), fetch: api.fetch }), (err: unknown) => {
      assert.ok(err instanceof ChecksumError);
      assert.equal(err.actual, sha256("hello"));
      return true;
    });
    assert.equal(await exists(dest), false);
    assert.equal(await exists(`${dest}.part`), false);
  }));

test("a complete .part is accepted when the host answers 416 to the range", () =>
  inTempDir(async (dir) => {
    const api = new MockAPI();
    const content = new Uint8Array(256 * 20).map((_, i) => i % 256);
    api.files["/files/a.bin"] = content;
    const dest = join(dir, "a.bin");
    // A crash after the last write: the .part is whole.
    await writeFile(`${dest}.part`, content);
    const got = await downloadFile("https://files.example/files/a.bin", dest, { sha256: sha256(content), fetch: api.fetch });
    assert.equal(got, dest);
    assert.deepEqual(new Uint8Array(await readFile(dest)), content);
    assert.equal(await exists(`${dest}.part`), false);
    assert.equal(api.requests.at(-1)!.headers.get("range"), `bytes=${content.length}-`);
    // Without a digest the whole .part is taken as is.
    api.files["/files/c.bin"] = content;
    await writeFile(join(dir, "c.bin.part"), content);
    await downloadFile("https://files.example/files/c.bin", join(dir, "c.bin"), { fetch: api.fetch });
    assert.deepEqual(new Uint8Array(await readFile(join(dir, "c.bin"))), content);
    // A whole .part with the wrong bytes fails the check and is removed.
    api.files["/files/b.bin"] = new TextEncoder().encode("right");
    await writeFile(join(dir, "b.bin.part"), "wrong");
    await assert.rejects(downloadFile("https://files.example/files/b.bin", join(dir, "b.bin"), { sha256: sha256("right"), fetch: api.fetch }), ChecksumError);
    assert.equal(await exists(join(dir, "b.bin.part")), false);
    assert.equal(await exists(join(dir, "b.bin")), false);
  }));

test("verifyChecksums reads CHECKSUMS.sha256", () =>
  inTempDir(async (dir) => {
    await writeFile(join(dir, "markets.parquet"), "m");
    await writeFile(join(dir, "manifest.json"), "{}");
    await writeFile(join(dir, "CHECKSUMS.sha256"), `${sha256("m")}  markets.parquet\n${sha256("{}")}  manifest.json\n`);
    const checked = await verifyChecksums(dir);
    assert.deepEqual(checked.map((p) => p.slice(dir.length + 1)), ["markets.parquet", "manifest.json"]);
    await writeFile(join(dir, "markets.parquet"), "changed");
    await assert.rejects(verifyChecksums(dir), (err: unknown) => err instanceof ChecksumError && err.path.endsWith("markets.parquet"));
    await writeFile(join(dir, "CHECKSUMS.sha256"), `${sha256("x")}  missing.parquet\n`);
    await assert.rejects(verifyChecksums(dir), (err: unknown) => err instanceof SkewtapeError && /missing/.test(err.message));
  }));

test("verifyChecksums refuses a path that leaves the folder", () =>
  inTempDir(async (dir) => {
    await writeFile(join(dir, "CHECKSUMS.sha256"), `${sha256("x")}  ../outside.parquet\n`);
    await assert.rejects(verifyChecksums(dir), (err: unknown) => err instanceof SkewtapeError && /outside the folder/.test(err.message));
    await writeFile(join(dir, "CHECKSUMS.sha256"), `${sha256("x")}  /etc/hosts\n`);
    await assert.rejects(verifyChecksums(dir), (err: unknown) => err instanceof SkewtapeError && /outside the folder/.test(err.message));
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "a.parquet"), "x");
    await writeFile(join(dir, "CHECKSUMS.sha256"), `${sha256("x")}  sub/a.parquet\n`);
    assert.deepEqual((await verifyChecksums(dir)).map((p) => p.slice(dir.length + 1)), [join("sub", "a.parquet")]);
  }));
