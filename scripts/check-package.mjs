#!/usr/bin/env node
/**
 * Check the package as a consumer gets it: pack it, install the tarball into a scratch project, and
 * for every subpath in `exports`, type-check an import of it (TypeScript's `node16` and `bundler`
 * resolution) and import it at run time in Node. Catches a broken `exports` map, a missing `.d.ts`,
 * or a build that left a subpath out — before a release, not after.
 *
 * Run after `pnpm build`: `node scripts/check-package.mjs`.
 *
 * `@types/node` is installed for the server entries. The entries a browser app imports are then
 * type-checked again without it (`types: []`, the DOM lib), so a `node:` type leaking into one of them
 * fails here instead of in a consumer's build.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
/** What a browser app imports: these must not need `@types/node` to type-check. */
const BROWSER_SUBPATHS = [".", "./indexeddb", "./decorators", "./sync", "./transport", "./embedded"];
const subpaths = Object.keys(pkg.exports).filter((key) => key !== "./package.json");
const work = mkdtempSync(join(tmpdir(), "package-check-"));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });

try {
  run("pnpm", ["pack", "--pack-destination", work], root);
  const tarball = readdirSync(work).find((file) => file.endsWith(".tgz"));
  const specifiers = subpaths.map((subpath) => (subpath === "." ? pkg.name : `${pkg.name}/${subpath.slice(2)}`));

  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", join(work, tarball), `typescript@${pkg.devDependencies.typescript}`, `@types/node@${pkg.devDependencies["@types/node"]}`], work);

  // Every subpath type-checks under both resolution modes a consumer is likely to use.
  writeFileSync(join(work, "consumer.ts"), specifiers.map((specifier, i) => `import * as m${i} from "${specifier}";\nvoid m${i};`).join("\n") + "\n");
  for (const moduleResolution of ["node16", "bundler"]) {
    const module = moduleResolution === "node16" ? "node16" : "esnext";
    writeFileSync(
      join(work, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module, moduleResolution, target: "es2022", skipLibCheck: false, types: ["node"] }, files: ["consumer.ts"] })
    );
    run(join(work, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.json"], work);
    console.log(`types resolve (${moduleResolution}): ${specifiers.length} subpaths`);
  }

  // The browser-facing entries type-check with no Node types at all.
  const browserSpecifiers = BROWSER_SUBPATHS.map((subpath) => (subpath === "." ? pkg.name : `${pkg.name}/${subpath.slice(2)}`));
  writeFileSync(join(work, "browser.ts"), browserSpecifiers.map((specifier, i) => `import * as b${i} from "${specifier}";\nvoid b${i};`).join("\n") + "\n");
  writeFileSync(
    join(work, "tsconfig.browser.json"),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: "esnext", moduleResolution: "bundler", target: "es2022", lib: ["es2022", "dom"], skipLibCheck: false, types: [] }, files: ["browser.ts"] })
  );
  run(join(work, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.browser.json"], work);
  console.log(`types resolve without @types/node: ${browserSpecifiers.join(", ")}`);

  // And every subpath loads at run time.
  writeFileSync(join(work, "load.mjs"), specifiers.map((specifier) => `await import("${specifier}");`).join("\n") + "\nconsole.log('loads');\n");
  process.stdout.write(run("node", ["load.mjs"], work));
  console.log("package check: ok");
} finally {
  rmSync(work, { recursive: true, force: true });
}
