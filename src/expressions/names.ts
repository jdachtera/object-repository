/**
 * What the nodes of a serialized filter, sort, value or patch name, told from the data they hold: a compared
 * object may itself have a `type` and a `path`, and is no node for it.
 */

/** Where each node of a filter or patch holds a value: data of the application's, whatever its keys are called. */
const VALUES = new Map<string, readonly string[]>([
  ...["compare", "contains", "textmatch", "lit", "set"].map((kind): [string, string[]] => [kind, ["value"]]),
  ...["in", "nin", "push", "addToSet", "pull"].map((kind): [string, string[]] => [kind, ["values"]]),
  ["between", ["lowerEnd", "upperEnd"]]
]);

/** Whether `key` of `node` (a filter's, a value expression's, or a patch op) holds data, not another node. */
export function holdsData(node: { type?: unknown; kind?: unknown }, key: string): boolean {
  return VALUES.get(String(node.type ?? node.kind))?.includes(key) ?? false;
}

/**
 * The field paths a filter or a sort names: every `property` and `path` key, outside an `any` element
 * predicate (whose paths are relative to the element, under the `any`'s own property).
 */
export function namedPaths(node: unknown): string[] {
  const paths: string[] = [];
  const walk = (value: unknown, inElement: boolean): void => {
    if (Array.isArray(value)) return value.forEach((item) => walk(item, inElement));
    if (typeof value !== "object" || value === null) return;
    const source = value as Record<string, unknown>;
    for (const [key, child] of Object.entries(source)) {
      if (holdsData(source, key)) continue;
      if (!inElement && (key === "property" || key === "path" || key === "field") && typeof child === "string") paths.push(child);
      else walk(child, inElement || (source.type === "any" && key === "predicate"));
    }
  };
  walk(node, false);
  return paths;
}

/** Whether `node`, or one beneath it, is of type `type`. */
export function hasNode(node: unknown, type: string): boolean {
  if (Array.isArray(node)) return node.some((item) => hasNode(item, type));
  if (typeof node !== "object" || node === null) return false;
  const source = node as Record<string, unknown>;
  return source.type === type || Object.entries(source).some(([key, child]) => !holdsData(source, key) && hasNode(child, type));
}
