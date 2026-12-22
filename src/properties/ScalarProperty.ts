import type { StandardSchemaV1 } from "../core/standardSchema.ts";
import type { JsonValue } from "../core/types.ts";
import { copyStored } from "../core/copy.ts";
import type { Codec } from "./types.ts";
import { validateSync, validateAsync, ValidationError, jsonNulIssue, NUL_MESSAGE, UNSAFE_INTEGER_MESSAGE } from "./schema.ts";

/**
 * What every store can hold alike, by stored type, checked on the stored form whatever the schema
 * (see `ScalarProperty.validate`). A string the stored form isn't (a codec's own choice) passes.
 *
 * `json()` is left out: its stored form is JSON text, where `JSON.stringify` has already escaped NUL,
 * and every engine keeps that text as it is. A custom `scalar()` is left out too: its stored form is
 * the codec's own, and running a user codec a second time on every write is not free.
 */
const STORED_CHECKS: ReadonlyMap<string, (stored: unknown) => string | null> = new Map([
  ["text", (stored: unknown) => (typeof stored === "string" && stored.includes("\u0000") ? NUL_MESSAGE : null)],
  ["integer", (stored: unknown) => (typeof stored === "number" && Number.isInteger(stored) && !Number.isSafeInteger(stored) ? UNSAFE_INTEGER_MESSAGE : null)],
  ["array", jsonNulIssue],
  ["embedded", jsonNulIssue]
]);

/**
 * The types whose stored form can be the runtime value itself, or hold part of it: what is stored natively,
 * and a custom `scalar()`, whose codec may pass its value through. Every other codec makes a new value.
 */
const SHARING: ReadonlySet<string> = new Set(["array", "embedded", "scalar"]);

export interface ScalarPropertyConfig<Runtime, Stored extends JsonValue> {
  schema: StandardSchemaV1<unknown, Runtime>;
  codec: Codec<Runtime, Stored>;
  unique?: boolean;
  index?: boolean;
  /** Reject a write when absent/null (after any `default`). */
  required?: boolean;
  /** Value or per-instance factory used to fill an absent (`undefined`) field. */
  default?: Runtime | (() => Runtime);
  /** Advisory max length for text-like columns; surfaced to DDL generation. */
  length?: number;
  /** A stable tag for the stored type (`text`/`integer`/…); used for introspection + schema fingerprints. */
  type?: string;
  /** Schema version at which this field stopped being canonical (see `ScalarOptions.deprecatedSince`). */
  deprecatedSince?: number;
  /** The property this one shadows while a rename's compatibility window is open. */
  mirrors?: string;
  /** `null` is a value of this field (see `nullable()`). */
  nullable?: boolean;
  /** Set on a `vector()` field: how many numbers its value has. */
  dimensions?: number;
}

/**
 * An attribute (non-relation) property (ARCHITECTURE.md §5).
 *
 * Carries three things: a Standard Schema validator (runtime checks), a codec (runtime ↔
 * stored JSON), and storage metadata (unique/index/length). `Runtime` is what a model
 * instance holds; `Stored` is the JSON shape that crosses the backend boundary. The model's
 * static type is inferred from `Runtime`, not from the validator (see `InferModel`).
 */
export class ScalarProperty<Runtime, Stored extends JsonValue = JsonValue> {
  readonly kind = "scalar" as const;
  readonly schema: StandardSchemaV1<unknown, Runtime>;
  readonly codec: Codec<Runtime, Stored>;
  readonly unique: boolean;
  readonly index: boolean;
  readonly required: boolean;
  readonly hasDefault: boolean;
  private readonly defaultSpec: Runtime | (() => Runtime) | undefined;
  readonly length: number | undefined;
  readonly type: string;
  readonly deprecatedSince: number | undefined;
  readonly mirrors: string | undefined;
  /** `null` is a value of this field: validated, stored and read back as `null` on every engine. */
  readonly nullable: boolean;
  /** How many numbers a `vector()` field's value has; undefined for any other field. */
  readonly dimensions: number | undefined;
  /** What this property was built from, so `nullable()` can build the same one taking `null`. */
  readonly config: ScalarPropertyConfig<Runtime, Stored>;

  constructor(config: ScalarPropertyConfig<Runtime, Stored>) {
    this.config = config;
    this.nullable = config.nullable ?? false;
    if (this.nullable && config.required) {
      throw new Error("A field can't be both nullable and required: required refuses null.");
    }
    this.schema = config.schema;
    this.codec = config.codec;
    this.unique = config.unique ?? false;
    this.index = config.index ?? false;
    this.required = config.required ?? false;
    this.defaultSpec = config.default;
    this.hasDefault = config.default !== undefined;
    this.length = config.length;
    this.type = config.type ?? "scalar";
    this.deprecatedSince = config.deprecatedSince;
    this.mirrors = config.mirrors;
    this.dimensions = config.dimensions;
  }

  /**
   * Produce this property's default (calling the factory if it is one) and validate it. A literal array or
   * object is copied, so that no two records hold (and edit) the same one.
   */
  makeDefault(): Runtime {
    const spec = this.defaultSpec;
    if (typeof spec === "function") return this.validate((spec as () => Runtime)());
    const literal = Array.isArray(spec) || (typeof spec === "object" && spec !== null && Object.getPrototypeOf(spec) === Object.prototype);
    return this.validate(literal ? copyStored(spec) : spec);
  }

  /**
   * Validate a candidate value, returning the typed runtime value (throws on failure).
   *
   * After the property's own schema, the value's *stored* form is held to what every store can keep
   * alike (`storedIssue`), so a custom schema (`text({ schema: z.string() })`) or codec can't let
   * through what the built-in validators refuse: a `text` with U+0000, an `integer` past 2^53, an
   * `array`/`embedded` value with U+0000 in a string or key.
   */
  validate(value: unknown): Runtime {
    if (value === null && this.nullable) return null as Runtime;
    return this.checkStored(validateSync(this.schema, value));
  }

  /** Async counterpart of `validate`, for validators that resolve asynchronously. */
  async validateAsync(value: unknown): Promise<Runtime> {
    if (value === null && this.nullable) return null as Runtime;
    return this.checkStored(await validateAsync(this.schema, value));
  }

  private checkStored(value: Runtime): Runtime {
    // (A vector's text is its codec's own: digits and commas.)
    if (value === null || value === undefined || this.dimensions !== undefined || !STORED_CHECKS.has(this.type)) return value;
    const issue = STORED_CHECKS.get(this.type)!(this.codec.encode(value));
    if (issue) throw new ValidationError([{ message: issue }]);
    return value;
  }

  /**
   * Encode a runtime value to its stored JSON form (for writing to a backend). The two share nothing: a
   * value edited in place later doesn't change the record as it was saved.
   */
  encode(value: Runtime): Stored {
    if (value === null && this.nullable) return null as Stored;
    const stored = this.codec.encode(value);
    return SHARING.has(this.type) ? copyStored(stored) : stored;
  }

  /**
   * Decode a stored JSON value back to its runtime form (for reading from a backend), sharing nothing with
   * it: an instance edited in place differs from the stored record it is compared with on `save`.
   */
  decode(stored: Stored): Runtime {
    if (stored === null && this.nullable) return null as Runtime;
    return this.codec.decode(SHARING.has(this.type) ? copyStored(stored) : stored);
  }
}
