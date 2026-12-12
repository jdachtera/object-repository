import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `object-repository/transport` is loaded inside Cloudflare Workers and Durable Objects (the
 * `DurableObjectSocketHost`), where Node built-ins and Node-only packages do not exist. Walk the
 * runtime import graph from the entry and fail on any `node:` or bare-package import. Type-only
 * imports are erased at build time, so they are allowed.
 */

const here = dirname(fileURLToPath(import.meta.url));
const VALUE_IMPORT = /^(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+"([^"]+)"/gm;

const ANY_IMPORT = /^(?:import|export)\s+(?:type\s+)?[^;]*?\bfrom\s+"([^"]+)"/gm;

/** The import graph from `entry`: value imports only, or with `types` every import a declaration keeps. */
function runtimeImports(entry: string, types = false): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop()!;
    if (graph.has(file)) continue;
    const specifiers = [...readFileSync(file, "utf8").matchAll(types ? ANY_IMPORT : VALUE_IMPORT)].map((m) => m[1]!);
    graph.set(file, specifiers);
    for (const spec of specifiers) if (spec.startsWith(".")) queue.push(resolve(dirname(file), spec));
  }
  return graph;
}

describe("transport entries are Workers-safe", () => {
  // The client runs in Workers as a RemoteBackend; the server entry's DurableObjectSocketHost does too.
  it.each(["index.ts", "server.ts"])("%s imports nothing Node-only at runtime", (entry) => {
    const graph = runtimeImports(resolve(here, entry));
    const offenders = [...graph].flatMap(([file, specs]) =>
      specs.filter((spec) => !spec.startsWith(".")).map((spec) => `${file.slice(here.length)} -> ${spec}`)
    );
    expect(graph.size).toBeGreaterThan(5); // the walk really followed the graph
    expect(offenders).toEqual([]);
  });

  it("the client entry's types name nothing from node:", () => {
    const graph = runtimeImports(resolve(here, "index.ts"), true);
    const offenders = [...graph].flatMap(([file, specs]) => specs.filter((spec) => spec.startsWith("node:")).map((spec) => `${file.slice(here.length)} -> ${spec}`));
    expect(offenders).toEqual([]);
  });
});
