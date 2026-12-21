/**
 * What the release workflow (.github/workflows/release.yml) asks about the version in package.json.
 *
 *   node scripts/release.mjs plan             whether this run releases it: `version`, `release` and
 *                                             `dist-tag` as step outputs. On `main`, a prerelease npm
 *                                             doesn't have yet; on a tag, the tagged version.
 *   node scripts/release.mjs published npm    exits 0 where the registry (npm or jsr) has it, 1 where not
 */
import { appendFileSync, readFileSync } from "node:fs";

const json = (file) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
const pkg = json("package.json");
const jsr = json("jsr.json");
const { version } = pkg;

/** Each registry's document on the package, with every version it has. */
const REGISTRIES = {
  npm: { url: "https://registry.npmjs.org/object-repository", name: pkg.name, named: (doc) => doc.name },
  jsr: { url: "https://jsr.io/@jdachtera/object-repository/meta.json", name: jsr.name, named: (doc) => `@${doc.scope}/${doc.name}` }
};

async function published(registry) {
  const { url, name, named } = REGISTRIES[registry];
  const response = await fetch(url);
  // Not found is no "not published": the package is there, so it would be the wrong address.
  if (!response.ok) throw new Error(`${url} answered ${response.status}: can't tell whether ${version} is published.`);
  const doc = await response.json();
  if (named(doc) !== name) throw new Error(`${url} is about ${named(doc)}, not ${name}: update scripts/release.mjs.`);
  return Object.hasOwn(doc.versions, version);
}

async function plan() {
  const prerelease = version.includes("-");
  const outputs = (release) => ({ version, release, "dist-tag": prerelease ? "next" : "latest" });
  if (process.env.GITHUB_REF_TYPE !== "tag") {
    // A stable version goes out to everyone who installs without naming one: that takes a tag.
    if (!prerelease) return [outputs(false), `${version} is a stable version: push the tag v${version} to release it.`];
    // npm is published first. One it has was released by another run, from its own commit: what that run left
    // undone is finished by re-running its failed jobs, not from this commit.
    if (await published("npm")) return [outputs(false), `${version} is on npm already; nothing to release.`];
  } else if (process.env.GITHUB_REF_NAME !== `v${version}`) {
    throw new Error(`The tag ${process.env.GITHUB_REF_NAME} doesn't match package.json's version ${version}.`);
  }
  if (jsr.version !== version) throw new Error(`jsr.json says ${jsr.version}, package.json ${version}.`);
  const section = `## ${version.replace(/-.*/, "")}`;
  if (!readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8").split("\n").some((line) => line === section || line.startsWith(`${section} `))) {
    throw new Error(`CHANGELOG.md has no "${section}" section.`);
  }
  return [outputs(true), `Releasing ${version}.`];
}

const [command, registry] = process.argv.slice(2);
if (command === "plan") {
  const [outputs, note] = await plan();
  const lines = Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`).join("");
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
  console.log(`${lines}::notice::${note}`);
} else if (command === "published" && Object.hasOwn(REGISTRIES, registry ?? "")) {
  process.exitCode = (await published(registry)) ? 0 : 1;
} else {
  console.error("usage: release.mjs plan | published npm|jsr");
  process.exitCode = 2;
}
