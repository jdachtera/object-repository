/**
 * What transactions, those inside them and everybody else leave of some records, told by a plain model (`nestedHistories.test.ts`):
 * the records that are committed, over them what each open transaction has written, and what the application has changed on the
 * instances it holds. It knows nothing of how the library goes about it. The rules:
 *
 *  - A transaction reads the records as they are now, with its own writes over them, field by field.
 *  - What its patches compute from is each record as the first of them read it, and the commit holds them to that.
 *  - A save writes what the application has changed on the instance, and nothing else.
 *  - One that is taken back never ran: what the application has changed on an instance and saved in it is a change that isn't saved.
 */
import { isDeepStrictEqual } from "node:util";

export interface Row {
  n: number;
  m: number;
  j: number;
  /** A record it references, and several of them: people. */
  owner: string | null;
  friends: string[];
  /** The number in a street, a record that is embedded. */
  house: number | null;
  /** Removed softly. */
  gone: boolean;
}
export type Field = Exclude<keyof Row, "gone">;
export const NUMBERS = ["n", "m", "j"] as const;
export const FIELDS: readonly Field[] = [...NUMBERS, "owner", "friends", "house"];
export type Shown = Pick<Row, Field>;
export type Edits = Partial<Shown>;
type Table = Map<string, Row>;

export const rowOf = (values: Partial<Row>): Row => ({ n: 0, m: 0, j: 0, owner: null, friends: [], house: null, gone: false, ...values });
const shownOf = ({ n, m, j, owner, friends, house }: Row): Shown => ({ n, m, j, owner, friends, house });
const copyOf = (row: Row): Row => ({ ...row, friends: [...row.friends] });

type Change = { uuid: string } & ({ set: Partial<Row> } | { make: Row } | { remove: true });
/** What patches of a transaction went by: the record as it was then (`undefined`: none), and which of its fields. */
interface Relied {
  uuid: string;
  was: Row | undefined;
  fields: ReadonlyArray<keyof Row>;
}
export interface Layer {
  changes: Change[];
  relied: Relied[];
  /** The number of each person that it has written. */
  people: Map<string, number>;
}

/** An instance the application holds. */
export interface Held<Item> {
  item: Item;
  uuid: string;
  /** Whose identity map it is in: a manager's, or that of an open transaction's layer; none where that isn't known (any more). */
  home: object | undefined;
  /** The open transaction that it was obtained in, or in one inside it that is over. */
  within?: Layer;
  /** What the application has changed on it and not saved. */
  edits: Edits;
  /**
   * What it has saved of that in transactions that are open, each with the layer that has it. `isGiven`: a call was given that, and made
   * it.
   */
  saved: Array<{ layer: Layer; edits: Edits; isGiven?: boolean }>;
  /** Made here and stored by nobody yet: what it was made with. */
  made?: Row;
  /** Of one that was made here: the layer that stores it. */
  storedIn?: Layer;
  /** Its record was removed, in this layer: it is nobody's instance, unless that is taken back. */
  droppedIn?: Layer;
}

const copied = (table: Table): Table => new Map([...table].map(([uuid, row]) => [uuid, copyOf(row)]));

export class World<Item extends object> {
  committed: Table = new Map();
  /** The number of each person, a record that others reference. */
  readonly people = new Map<string, number>();
  readonly layers: Layer[] = [];
  readonly held = new Map<Item, Held<Item>>();

  /** `isSoft`: a removal only marks the record. `timestamps`: each save writes one, though nothing else has changed. */
  constructor(readonly isSoft: boolean, readonly timestamps: boolean) {}

  /** The records as the innermost open transaction has them. */
  view(): Table {
    const table = copied(this.committed);
    for (const { changes } of this.layers) for (const change of changes) apply(table, change);
    return table;
  }

  /** The record, if there is one that isn't removed. */
  live(uuid: string, table = this.view()): Row | null {
    const row = table.get(uuid);
    return row && !row.gone ? row : null;
  }

  /** What the person's number is: to the innermost transaction or, `isOutside`, to everybody else. */
  numberOf(person: string, isOutside = false): number | undefined {
    const written = isOutside ? undefined : [...this.layers].reverse().find(({ people }) => people.has(person));
    return (written?.people ?? this.people).get(person);
  }

  setNumber(person: string, number: number): void {
    (this.layers.at(-1)?.people ?? this.people).set(person, number);
  }

  /** Which fields of the record an open transaction has written; all of them where it has made it, or removed it. */
  own(uuid: string): Set<keyof Row> | "all" {
    let own: Set<keyof Row> | "all" = new Set();
    for (const { changes } of this.layers) {
      for (const change of changes) {
        if (change.uuid !== uuid) continue;
        if (!("set" in change)) own = "all";
        else if (own !== "all") for (const field of Object.keys(change.set)) own.add(field as keyof Row);
      }
    }
    return own;
  }

  /** Whether an open transaction goes by something of the record. */
  isRelied(uuid: string): boolean {
    return this.layers.some(({ relied }) => relied.some((one) => one.uuid === uuid));
  }

  /** The record as a patch reads it. */
  private asPatched(uuid: string): Row | undefined {
    const known = this.layers.flatMap(({ relied }) => relied).find((one) => one.uuid === uuid && one.was)?.was;
    const table: Table = new Map();
    const stored = known ?? this.committed.get(uuid);
    if (stored) table.set(uuid, copyOf(stored));
    for (const { changes } of this.layers) for (const change of changes) if (change.uuid === uuid) apply(table, change);
    return table.get(uuid);
  }

  /** A write, by the innermost open transaction, or by itself. */
  private write(change: Change): void {
    const layer = this.layers.at(-1);
    if (layer) layer.changes.push(change);
    else this.store(change, true);
    if (!("set" in change) ? "remove" in change : change.set.gone) this.drop(change.uuid, layer);
  }

  private store(change: Change, isStrangers = false): void {
    apply(this.committed, change);
    // One that was made under this uuid isn't remembered any more by who made it, unless it is what is stored.
    for (const held of this.held.values()) {
      if (held.uuid === change.uuid && (held.made || (isStrangers && held.storedIn))) held.home = undefined;
    }
  }

  /** The record is removed: the instances of it are nobody's. */
  private drop(uuid: string, layer: Layer | undefined): void {
    for (const [item, held] of this.held) {
      if (held.uuid !== uuid || held.made || (layer && held.droppedIn)) continue;
      if (layer) held.droppedIn = layer;
      else this.held.delete(item);
    }
  }

  /**
   * `change` the record `uuid` where it `matches`: a patch, which goes by the fields `by` of it (by all of them, for `everything`). Returns
   * it before and after.
   */
  patch(
    uuid: string, by: ReadonlyArray<keyof Row>, change: (row: Row) => Partial<Row>, matches: (row: Row) => boolean = () => true,
    everything = false
  ): { before: Row; after: Row } | null {
    const before = this.asPatched(uuid);
    if (!before || !matches(before)) return null;
    this.rely(uuid, everything ? [...FIELDS, "gone"] : by);
    this.write({ uuid, set: change(before) });
    return { before, after: this.asPatched(uuid)! };
  }

  private rely(uuid: string, fields: ReadonlyArray<keyof Row>): void {
    const own = this.own(uuid);
    const layer = this.layers.at(-1);
    if (!layer || own === "all") return;
    const known = this.layers.flatMap(({ relied }) => relied).find((one) => one.uuid === uuid && one.was)?.was;
    layer.relied.push({ uuid, was: known ?? copyOf(this.committed.get(uuid)!), fields: fields.filter((field) => !own.has(field)) });
  }

  /** `create()`, which leaves one that is there alone. */
  create(uuid: string, row: Row): boolean {
    if (this.asPatched(uuid)) return false;
    this.relyOnNone(uuid);
    this.write({ uuid, make: row });
    return true;
  }

  private relyOnNone(uuid: string): void {
    const layer = this.layers.at(-1);
    if (layer && this.own(uuid) !== "all") layer.relied.push({ uuid, was: undefined, fields: [] });
  }

  /** `upsert()`: whether it has made the record. What it sets is that on the record's instance too, whatever has been changed there. */
  upsert(uuid: string, set: Edits, make: Row, item?: Item): boolean {
    const held = item && this.held.get(item);
    if (held && !held.made) for (const field of Object.keys(set)) delete held.edits[field as Field];
    if (this.patch(uuid, [], () => set)) return false;
    this.relyOnNone(uuid);
    this.write({ uuid, make });
    return true;
  }

  /** `removeWhere()`: whether it was there. */
  removeWhere(uuid: string): boolean {
    if (this.isSoft) return !!this.patch(uuid, ["gone"], () => ({ gone: true }), (row) => !row.gone);
    if (!this.asPatched(uuid)) return false;
    this.rely(uuid, []);
    this.write({ uuid, remove: true });
    return true;
  }

  /** `remove()` of the instance: softly it is a save, with what has been changed on it. */
  remove(uuid: string, item: Item): void {
    const held = this.held.get(item);
    if (this.isSoft) this.write({ uuid, set: { ...held?.edits, gone: true } });
    else this.write({ uuid, remove: true });
    if (held && this.isSoft) this.saved(held);
  }

  restore(uuid: string): void {
    this.write({ uuid, set: { gone: false } });
  }

  /** `save()` of the instance. `home`: whose instance one is from now on that was nobody's. */
  save(held: Held<Item>, home?: object): void {
    const layer = this.layers.at(-1);
    if (held.made) {
      const row = { ...held.made, ...held.edits };
      this.write({ uuid: held.uuid, make: row });
      held.home ??= home;
      this.madeIn(held, row, layer);
      return;
    }
    if (this.timestamps || Object.keys(held.edits).length) this.write({ uuid: held.uuid, set: { ...held.edits } });
    this.saved(held);
  }

  /**
   * The instance is what the record has been made from, in `layer`. If that is taken back, it is as it was made; or, where a call has made
   * it (`isGiven`) of a record that was there before and is again, that one's.
   */
  madeIn(held: Held<Item>, row: Row, layer = this.layers.at(-1), isGiven = false): void {
    if (layer) held.saved.push({ layer, edits: shownOf(row), isGiven });
    Object.assign(held, { made: undefined, storedIn: layer, edits: {} });
  }

  private saved(held: Held<Item>): void {
    const layer = this.layers.at(-1);
    if (layer && Object.keys(held.edits).length) held.saved.push({ layer, edits: held.edits });
    held.edits = {};
  }

  /** Whether the commit of the outermost transaction has to be refused. */
  get isLost(): boolean {
    return this.layers.some(({ relied }) =>
      relied.some(({ uuid, was, fields }) => {
        const now = this.committed.get(uuid);
        return !was || !now ? was !== now : fields.some((field) => !isDeepStrictEqual(was[field], now[field]));
      })
    );
  }

  begin(): void {
    this.layers.push({ changes: [], relied: [], people: new Map() });
  }

  /** The innermost transaction is done: what it has written is the outer one's, or stored. */
  commit(): void {
    const layer = this.layers.pop()!;
    const outer = this.layers.at(-1);
    if (outer) {
      outer.changes.push(...layer.changes);
      outer.relied.push(...layer.relied);
    } else for (const change of layer.changes) this.store(change);
    for (const [person, number] of layer.people) this.setNumber(person, number);
    for (const [item, held] of this.held) {
      if (held.home === layer) held.home = undefined; // that of the one around it, if there was none of the record there
      if (held.within === layer) held.within = outer;
      if (held.storedIn === layer) held.storedIn = outer;
      held.saved = outer ? held.saved.map((one) => (one.layer === layer ? { ...one, layer: outer } : one)) : [];
      if (held.droppedIn !== layer) continue;
      if (outer) held.droppedIn = outer;
      else this.held.delete(item);
    }
  }

  /**
   * It is taken back. Returns the instances that the application has from it, or from one inside it, whose records it had written, and the
   * people whose numbers it had.
   */
  rollback(): { back: Array<Held<Item>>; people: ReadonlyMap<string, number> } {
    const layer = this.layers.pop()!;
    const back: Array<Held<Item>> = [];
    const view = this.view();
    for (const held of this.held.values()) {
      const isOfIt = held.within === layer && layer.changes.some((change) => change.uuid === held.uuid && isWritten(change));
      if (held.home === layer || isOfIt) back.push(held);
      if (held.home === layer) held.home = undefined;
      if (held.within === layer) held.within = this.layers.at(-1);
      if (held.droppedIn === layer) held.droppedIn = undefined;
      const saved = held.saved.filter((one) => one.layer === layer);
      held.saved = held.saved.filter((one) => one.layer !== layer);
      const isTheirs = view.has(held.uuid) && saved.some(({ isGiven }) => isGiven);
      const kept = isTheirs ? saved.filter(({ isGiven }) => !isGiven) : saved;
      const edits: Edits = Object.assign({}, ...kept.map(({ edits }) => edits), held.edits);
      if (isTheirs) Object.assign(held, { storedIn: undefined, edits });
      else if (held.storedIn === layer) Object.assign(held, { storedIn: undefined, made: rowOf(edits), edits: {} });
      else held.edits = edits;
    }
    return { back, people: layer.people };
  }

  /**
   * What an instance of `row` shows: what has been changed on it over that. `isOutside`: to whom the transaction isn't done, that has saved
   * some of it, those are changes too, which nobody has stored.
   */
  shown(item: Item, row: Row, isOutside = false): Shown {
    return Object.assign(shownOf(row), this.changesOf(item, isOutside));
  }

  /** What has been changed on the instance, but for what is stored. */
  changesOf(item: Item, isOutside = false): Edits {
    const held = this.held.get(item);
    const saved = isOutside ? (held?.saved ?? []).map(({ edits }) => edits) : [];
    return Object.assign({}, ...saved, held?.edits) as Edits;
  }
}

/** (A save of nothing writes when it was made, unless that is in the millisecond of the one before.) */
const isWritten = (change: Change): boolean => !("set" in change) || Object.keys(change.set).length > 0;

function apply(table: Table, change: Change): void {
  if ("make" in change) table.set(change.uuid, copyOf(change.make));
  else if ("remove" in change) table.delete(change.uuid);
  else if (table.has(change.uuid)) Object.assign(table.get(change.uuid)!, change.set);
}
