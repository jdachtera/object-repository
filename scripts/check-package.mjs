#!/usr/bin/env node
/**
 * Check the package as a consumer gets it: pack it, install the tarball into a scratch project, and
 * for every subpath in `exports`, type-check an import of it (TypeScript's `node16` and `bundler`
 * resolution) and import it at run time in Node. Catches a broken `exports` map, a missing `.d.ts`,
 * or a build that left a subpath out — before a release, not after.
 *
 * Run after `pnpm build`: `node scripts/check-package.mjs`.
 *
 * `@types/node` is installed: the `transport` entry's declarations name `node:http` (its server half),
 * so a browser-only consumer type-checking its dependencies needs `skipLibCheck` (see the roadmap).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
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

  // And every subpath loads at run time.
  writeFileSync(join(work, "load.mjs"), specifiers.map((specifier) => `await import("${specifier}");`).join("\n") + "\nconsole.log('loads');\n");
  process.stdout.write(run("node", ["load.mjs"], work));
  console.log("package check: ok");
} finally {
  rmSync(work, { recursive: true, force: true });
}
