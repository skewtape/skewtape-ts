// The package as npm installs it, loaded both ways (npm run test:pack, after
// npm run build). It packs this package, or takes a packed tarball as its
// argument, and installs it into a new project with no network: the tarball
// unpacked as node_modules/skewtape, the runtime dependencies copied from
// this package's node_modules. Then, on the Node running it:
//   - require("skewtape") gives the CommonJS build (dist/cjs) and
//     import "skewtape" the ESM build (dist/esm);
//   - both give the same export names, the package's VERSION, a client, and
//     their own error classes (instanceof holds within each);
//   - tsc, under module nodenext, type-checks a CommonJS consumer (.cts)
//     against dist/cjs's declarations and an ESM consumer (.mts) against
//     dist/esm's.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const work = mkdtempSync(join(tmpdir(), "skewtape-pack-"));
try {
  let tarball = process.argv[2] ? resolve(process.argv[2]) : "";
  if (!tarball) {
    const out = execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", work], { cwd: root, encoding: "utf8" });
    tarball = join(work, out.trim().split("\n").pop());
  }
  const app = join(work, "app");
  const modules = join(app, "node_modules");
  mkdirSync(join(modules, "skewtape"), { recursive: true });
  execFileSync("tar", ["-xzf", tarball, "-C", join(modules, "skewtape"), "--strip-components=1"]);
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    cpSync(join(root, "node_modules", dep), join(modules, dep), { recursive: true });
  }
  writeFileSync(join(app, "package.json"), `${JSON.stringify({ name: "app", private: true, dependencies: { skewtape: pkg.version } })}\n`);

  // Each way of loading, in its own process, with no key in the environment.
  const env = { ...process.env };
  delete env.SKEWTAPE_API_KEY;
  const run = (args) => JSON.parse(execFileSync(process.execPath, args, { cwd: app, env, encoding: "utf8" }));
  const probe = (m, file) => `JSON.stringify({
    keys: Object.keys(${m}).sort(),
    version: ${m}.VERSION,
    file: ${file},
    client: typeof new ${m}.Skewtape({ apiKey: "st_live_pack_check" }).events,
    own: (() => { try { new ${m}.Skewtape(); return "no error"; } catch (e) { return e instanceof ${m}.ConfigurationError && e instanceof ${m}.SkewtapeError ? "instanceof" : String(e); } })(),
  })`;
  const cjs = run(["-e", `const m = require("skewtape"); console.log(${probe("m", 'require.resolve("skewtape")')});`]);
  const esm = run(["--input-type=module", "-e", `import * as m from "skewtape"; console.log(${probe("m", 'import.meta.resolve("skewtape")')});`]);

  assert.match(cjs.file, /[/\\]dist[/\\]cjs[/\\]index\.js$/, "require gives the CommonJS build");
  assert.match(esm.file, /\/dist\/esm\/index\.js$/, "import gives the ESM build");
  assert.ok(cjs.keys.length > 0);
  assert.deepEqual(cjs.keys, esm.keys, "the same exports both ways");
  for (const [name, got] of [["require", cjs], ["import", esm]]) {
    assert.equal(got.version, pkg.version, `${name}: VERSION is package.json's`);
    assert.equal(got.client, "function", `${name}: a client with its methods`);
    assert.equal(got.own, "instanceof", `${name}: its errors are its own classes`);
  }

  // The declarations each condition names, as TypeScript resolves them.
  writeFileSync(join(app, "use.cts"), [
    'import { Skewtape, VERSION, type MatchedEvent } from "skewtape";',
    'const sk: Skewtape = new Skewtape({ apiKey: "st_live_pack_check" });',
    "const first: (e: MatchedEvent) => string = (e) => e.event_id;",
    "export const used = [sk, first, VERSION.length];",
    "",
  ].join("\n"));
  writeFileSync(join(app, "use.mts"), [
    'import { Skewtape, VERSION, type MatchedEvent } from "skewtape";',
    'const sk: Skewtape = new Skewtape({ apiKey: "st_live_pack_check" });',
    "const first: (e: MatchedEvent) => string = (e) => e.event_id;",
    "export const used = [sk, first, VERSION.length];",
    "",
  ].join("\n"));
  writeFileSync(join(app, "tsconfig.json"), `${JSON.stringify({
    compilerOptions: { module: "nodenext", moduleResolution: "nodenext", target: "ES2022", lib: ["ES2022", "DOM"], strict: true, noEmit: true, skipLibCheck: true, types: [] },
    files: ["use.cts", "use.mts"],
  })}\n`);
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  const files = execFileSync(process.execPath, [tsc, "-p", "tsconfig.json", "--listFiles"], { cwd: app, encoding: "utf8" }).split("\n");
  const has = (part) => files.some((f) => f.replaceAll("\\", "/").endsWith(`node_modules/skewtape/dist/${part}/index.d.ts`));
  assert.ok(has("cjs"), "use.cts takes dist/cjs's declarations");
  assert.ok(has("esm"), "use.mts takes dist/esm's declarations");

  console.log(`pack-check: ${tarball.split(/[/\\]/).pop()} on Node ${process.versions.node}: require and import load their own builds, ${cjs.keys.length} exports each, and both declarations type-check`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
