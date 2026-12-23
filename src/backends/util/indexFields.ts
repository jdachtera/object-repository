/** The fields an index is over: its keys and what a partial one's `where` compares. */
import type { IndexSpec } from "../../core/Backend.ts";

/** An index spec with field `from` (and paths under it) read as `to`, in its key and its predicate. */
export function renameInIndex(index: IndexSpec, from: string, to: string): IndexSpec {
  const renamed = (path: string) => (path === from ? to : path.startsWith(`${from}.`) ? to + path.slice(from.length) : path);
  const walk = (node: unknown, inElement: boolean): unknown => {
    if (Array.isArray(node)) return node.map((item) => walk(item, inElement));
    if (typeof node !== "object" || node === null) return node;
    const source = node as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(source).map(([key, value]) => {
        if (!inElement && (key === "property" || key === "path") && typeof value === "string") return [key, renamed(value)];
        // `any(items, pred)`: the predicate names fields of each element, not of this model.
        return [key, walk(value, inElement || (source.type === "any" && key === "predicate"))];
      })
    );
  };
  return {
    ...index,
    fields: index.fields.map((field) => ({ ...field, path: renamed(field.path) })),
    ...(index.where !== undefined ? { where: walk(index.where, false) as IndexSpec["where"] } : {})
  };
}

/** The field paths a predicate names (its `property` / `path` keys, outside an `any` element predicate). */
export function fieldPathsOf(node: unknown): string[] {
  const paths: string[] = [];
  const walk = (value: unknown, inElement: boolean): void => {
    if (Array.isArray(value)) return value.forEach((item) => walk(item, inElement));
    if (typeof value !== "object" || value === null) return;
    const source = value as Record<string, unknown>;
    for (const [key, child] of Object.entries(source)) {
      if (!inElement && (key === "property" || key === "path") && typeof child === "string") paths.push(child);
      else walk(child, inElement || (source.type === "any" && key === "predicate"));
    }
  };
  walk(node, false);
  return paths;
}

/** Whether `index` is over `field`, or a path into it. */
export const isOver = (index: IndexSpec, field: string): boolean =>
  [...index.fields.map(({ path }) => path), ...fieldPathsOf(index.where)].some((path) => path.split(".")[0] === field);
