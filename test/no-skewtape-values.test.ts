/**
 * No Skewtape value in the SDK (ADR-0016, ARCHITECTURE 13.4): the CI guard.
 *
 * Every hex address (20 bytes) or code (32 bytes), with its 0x or without,
 * and every quoted base58 Solana address in the hand-written source and the
 * package's README (which ships with it) must be a venue contract listed in
 * skewtape-values.json with its source, or all zeros; and no value it denies
 * may appear anywhere, the generated types included. A value planted in a
 * copy of the source or the README fails it.
 */

import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const README = fileURLToPath(new URL("../README.md", import.meta.url));
const VALUES = JSON.parse(readFileSync(fileURLToPath(new URL("./skewtape-values.json", import.meta.url)), "utf8")) as {
  denied: { value: string }[];
  allowed: { value: string; what: string; source: string }[];
};

// A run of exactly 40 or 64 hex digits, its 0x optional, bounded by
// characters that are not hex digits.
const HEX = /(?<![0-9a-fA-F])(?:0x)?([0-9a-fA-F]{64}|[0-9a-fA-F]{40})(?![0-9a-fA-F])/g;
const BASE58 = /["'`]([1-9A-HJ-NP-Za-km-z]{32,44})["'`]/g;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

/** Findings under root and in the README: in the hand-written source and the README a value not allowed; anywhere, a denied one. */
export function scan(root: string, readme?: string): string[] {
  const allowed = new Set(VALUES.allowed.map((v) => v.value.toLowerCase()));
  const denied = VALUES.denied.map((v) => v.value.toLowerCase());
  const findings: string[] = [];
  const paths = files(root).sort().filter((path) => /\.(ts|js|json|md|txt)$/.test(path));
  for (const path of readme ? [...paths, readme] : paths) {
    const text = readFileSync(path, "utf8");
    const rel = path === readme ? "README.md" : relative(root, path);
    const low = text.toLowerCase();
    for (const d of denied) if (low.includes(d)) findings.push(`${rel}: holds the denied value ${d}`);
    if (rel.split(sep)[0] === "generated") continue;
    for (const m of text.matchAll(HEX)) {
      if (!allowed.has(`0x${(m[1] ?? "").toLowerCase()}`) && !/^0+$/.test(m[1] ?? "")) findings.push(`${rel}: ${m[0]} is not a listed venue contract`);
    }
    for (const m of text.matchAll(BASE58)) {
      if (!allowed.has((m[1] ?? "").toLowerCase())) findings.push(`${rel}: ${m[1]} looks like a Solana address and is not listed`);
    }
  }
  return findings;
}

test("no Skewtape value in the package or its README", () => {
  assert.deepEqual(scan(SRC, README), []);
});

test("a planted value fails the guard", () => {
  const planted = [
    `export const DEFAULT_BUILDER = "0x${"ab".repeat(32)}";\n`,
    `export const FEE_RECIPIENT = "0x${"cd".repeat(20)}";\n`,
    `export const FEE_ACCOUNT = "CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8";\n`,
    `export const CODE = "0x${VALUES.denied[0]?.value}${"00".repeat(24)}";\n`,
    `export const BUILDER = "${"ab12".repeat(16)}";\n`,
    `export const FEE_RECIPIENT = 'cd34${"cd".repeat(18)}';\n`,
  ];
  const tmp = mkdtempSync(join(tmpdir(), "skewtape-guard-"));
  try {
    planted.forEach((source, i) => {
      const copy = join(tmp, `copy${i}`);
      cpSync(SRC, copy, { recursive: true });
      writeFileSync(join(copy, "planted.ts"), source);
      assert.ok(scan(copy).length > 0, `the guard missed ${source}`);
    });
    // A code pasted into the README fails it too.
    const readme = join(tmp, "README.md");
    writeFileSync(readme, `${readFileSync(README, "utf8")}\nroute({ builder: "0x${"ef".repeat(32)}" })\n`);
    assert.ok(scan(SRC, readme).length > 0, "the guard missed a code in the README");
    // A denied value is found in the generated types too.
    const copy = join(tmp, "generated");
    cpSync(SRC, copy, { recursive: true });
    writeFileSync(join(copy, "generated", "planted.ts"), `export const X = "0x${VALUES.denied[0]?.value}";\n`);
    assert.ok(scan(copy).length > 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("the list names its sources", () => {
  for (const v of VALUES.allowed) assert.ok(v.source.startsWith("https://") && v.what);
});
