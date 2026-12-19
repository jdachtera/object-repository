/**
 * Sequences (`RepositoryManager.sequence`): numbers handed out once each, across processes — the
 * portable AUTO_INCREMENT / `nextval`. Each is a row of the reserved `_object_repository_sequences` model
 * holding the last number handed out, advanced by an increment-and-return (`patchReturning`), so two
 * callers anywhere never get the same number.
 *
 * Like a database sequence it is not transactional: a number is taken when `next()` resolves, even
 * inside `orm.transaction`, and not given back if the transaction rolls back (so numbers can have gaps,
 * never repeats). Reserve a block with `reserve(n)` to take several in one step.
 */
import type { Backend, FieldSpec } from "../core/Backend.ts";
import { RESERVED_MODEL_PREFIX, isSchemaAware, isUpserting } from "../core/Backend.ts";
import type { ExpressionNode } from "../core/QueryPlan.ts";
import type { Context } from "../core/types.ts";
import { patchReturning } from "./returning.ts";

/** The reserved model holding every sequence's last number, one row per sequence (uuid = its name). */
export const SEQUENCE_MODEL = `${RESERVED_MODEL_PREFIX}sequences`;
const SEQUENCE_FIELDS: FieldSpec[] = [{ name: "value", type: "integer" }];

export interface SequenceOptions {
  /** The first number handed out (default 1). Read when the sequence is first used in a store. */
  start?: number;
  /** The difference between two numbers in a row (default 1; negative counts down). */
  step?: number;
}

/** The sequences model registered on a backend once. */
const registered = new WeakMap<Backend, Promise<void>>();

export class Sequence {
  private readonly start: number;
  private readonly step: number;

  constructor(
    private readonly backend: Backend,
    private readonly ctx: Context,
    readonly name: string,
    options: SequenceOptions = {}
  ) {
    if (typeof name !== "string" || name.length === 0 || name.includes("\u0000")) throw new TypeError(`A sequence's name must be a non-empty string without U+0000.`);
    this.start = options.start ?? 1;
    this.step = options.step ?? 1;
    if (!Number.isSafeInteger(this.start)) throw new RangeError(`sequence("${name}"): start must be a safe integer, not ${this.start}.`);
    if (!Number.isSafeInteger(this.step) || this.step === 0) throw new RangeError(`sequence("${name}"): step must be a non-zero safe integer, not ${this.step}.`);
  }

  /** The next number. */
  async next(): Promise<number> {
    return (await this.reserve(1))[0]!;
  }

  /** The next `count` numbers, taken in one step (a block no other caller gets any of). */
  async reserve(count: number): Promise<number[]> {
    if (!Number.isSafeInteger(count) || count < 1) throw new RangeError(`sequence("${this.name}").reserve(${count}): count must be a positive integer.`);
    await this.ensureModel();
    const advance = this.step * count;
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await patchReturning(this.backend, this.ctx, SEQUENCE_MODEL, this.where(), (row) => {
        const last = typeof row.value === "number" ? row.value : this.start - this.step;
        const next = last + advance;
        if (!Number.isSafeInteger(next)) throw new RangeError(`sequence("${this.name}") is exhausted: ${last} + ${advance} is past the safe-integer range.`);
        return { ...row, value: next };
      });
      if (result) {
        const last = typeof result.before.value === "number" ? result.before.value : this.start - this.step;
        return Array.from({ length: count }, (_, i) => last + this.step * (i + 1));
      }
      // First use in this store: create the row (insert-if-absent: a concurrent first use wins), then advance it.
      await this.create();
    }
    throw new Error(`sequence("${this.name}"): its row could not be created.`);
  }

  /** The last number handed out, or `null` before the first. */
  async current(): Promise<number | null> {
    await this.ensureModel();
    const [row] = await this.backend.query({ model: SEQUENCE_MODEL, where: this.where(), order: [], paging: { start: 0, end: 1 } }, this.ctx);
    return row && typeof row.value === "number" && row.value !== this.start - this.step ? row.value : null;
  }

  private where(): ExpressionNode {
    return { type: "compare", property: "uuid", comparator: "=", value: this.name };
  }

  private ensureModel(): Promise<void> {
    if (!isSchemaAware(this.backend)) return Promise.resolve();
    const backend = this.backend;
    let done = registered.get(backend);
    if (!done) {
      const registering = Promise.resolve(backend.registerModel(SEQUENCE_MODEL, [], SEQUENCE_FIELDS));
      registered.set(backend, registering);
      registering.catch(() => registered.delete(backend));
      done = registering;
    }
    return done;
  }

  /** Insert the sequence's row (its value one step before `start`) unless it exists. */
  private async create(): Promise<void> {
    const record = { uuid: this.name, value: this.start - this.step };
    if (this.backend.capabilities.insertOnly) {
      // Only this write: what other callers queued and haven't persisted stays queued (`takePending`).
      const others = this.backend.takePending?.();
      let flushing: Promise<unknown>;
      try {
        this.backend.save(SEQUENCE_MODEL, record, this.ctx, undefined, "ignore");
        flushing = this.backend.persist(this.ctx);
      } finally {
        if (others !== undefined) this.backend.restorePending?.(others);
      }
      await flushing;
      return;
    }
    if (isUpserting(this.backend)) {
      await this.backend.upsert(SEQUENCE_MODEL, this.where(), {}, record, this.ctx);
      return;
    }
    throw new Error(`sequence("${this.name}") needs a backend with insert-only writes or an atomic upsert to create its row.`);
  }
}
