import type {
  AggregatingBackend,
  CountingBackend,
  JoiningBackend,
  MigrationObservingBackend,
  RawQueryable,
  RecursingBackend,
  RelatedPushdownBackend,
  TextSearchingBackend,
  VectorSearchingBackend,
  WindowingBackend
} from "../../core/Backend.ts";
import type { Context } from "../../core/types.ts";

/** What a decorator that leaves reads alone passes on: the optional reads of `core/Backend.ts`. */
export type OptionalReads = CountingBackend &
  AggregatingBackend &
  WindowingBackend &
  RelatedPushdownBackend &
  JoiningBackend &
  RecursingBackend &
  TextSearchingBackend &
  VectorSearchingBackend &
  RawQueryable &
  FieldHiding;

/** The fields an access policy beneath hides (`PolicyBackend.hiddenFields`), for a `BackendAdapter` or a repository above. */
export interface FieldHiding {
  hiddenFields(model: string, ctx: Context): ReadonlySet<string> | null;
}

export const OPTIONAL_READS = [
  "count",
  "aggregate",
  "window",
  "compilesRelated",
  "join",
  "recurse",
  "textSearch",
  "textScoresSpanTable",
  "vectorSearch",
  "raw",
  "hiddenFields"
] as const satisfies ReadonlyArray<keyof OptionalReads>;

/**
 * Give `decorator` each of the optional members `names` that `inner` has; the others stay `undefined`, as
 * they are asked for (`isTextSearching` and its like). Looked up at each use, not now: a `RemoteBackend`
 * takes some of them up with its handshake, and is wrapped before that. `wrap` stands in for a method.
 */
export function passOn<Names extends keyof (OptionalReads & MigrationObservingBackend) | (string & {})>(
  decorator: object,
  inner: object,
  names: readonly Names[],
  wrap: (name: Names, method: (...args: never[]) => unknown) => unknown = (_name, method) => method
): void {
  for (const name of names) {
    let last: { from: unknown; to: unknown } | undefined;
    Object.defineProperty(decorator, name, {
      configurable: true,
      enumerable: true,
      get() {
        const from = (inner as Record<string, unknown>)[name];
        if (typeof from !== "function") return from;
        if (last?.from !== from) last = { from, to: wrap(name, (from as (...args: never[]) => unknown).bind(inner)) };
        return last!.to;
      }
    });
  }
}
