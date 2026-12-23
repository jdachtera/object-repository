/**
 * How far the texts a value expression makes can outgrow what it is made of. A few hundred bytes can ask for a text
 * without end, for every record: `replaceAll` eight deep, each of an "a" by ten of them, makes a hundred million
 * characters of one, and a field joined to itself a thousand times as much of a longer one. Judged from the
 * expression alone, before any store computes it.
 */
import type { ValueNode } from "../core/QueryPlan.ts";

/** From how many times over on it doesn't matter how many. */
const ENDLESS = 1_000;
/** The most characters of one that NFKD makes: `fold` of "ﷺ" has 18. */
const FOLD_GROWTH = 18;

/** How often, at most, a text holds each field it is made of, by path; and, under "", a text the expression spells out. */
type Held = Map<string, number>;

/**
 * How many times as long as what it is made of a text may get that `node` makes, on the way to its value too: 1 for a
 * full name, six for a text escaped for HTML.
 */
export function textGrowth(node: ValueNode): number {
  let most = 1;
  const times = (held: Held, factor: number): Held => {
    if (factor <= 1) return held;
    for (const [source, count] of held) {
      held.set(source, count * factor);
      most = Math.max(most, count * factor);
    }
    return held;
  };
  // Into the largest of them, which is nobody else's: one of thousands of fields isn't written out again at each level around it.
  const either = (texts: Held[], join: (a: number, b: number) => number = Math.max): Held => {
    const all = texts.reduce((largest, held) => (held.size > largest.size ? held : largest), new Map() as Held);
    for (const held of texts) {
      if (held === all) continue;
      for (const [source, count] of held) {
        // What is spelled out is as long as the expression is: joined, it is no longer.
        const joined = (source === "" ? Math.max : join)(all.get(source) ?? 0, count);
        all.set(source, joined);
        most = Math.max(most, joined);
      }
    }
    return all;
  };
  const textOf = (value: ValueNode): Held => {
    if (most > ENDLESS) return new Map();
    switch (value.type) {
      case "field":
        return new Map([[value.path, 1]]);
      case "concat":
        return either(value.operands.map(textOf), (a, b) => a + b);
      case "coalesce":
        return either(value.operands.map(textOf));
      case "cond":
        textOf(value.test);
        return either([textOf(value.then), textOf(value.otherwise)]);
      case "switch":
        for (const branch of value.branches) textOf(branch.when);
        return either([...value.branches.map((branch) => textOf(branch.then)), textOf(value.otherwise)]);
      case "fn": {
        const steps: Array<[find: string, by: string]> = [];
        let operand: ValueNode = value;
        for (; operand.type === "fn" && operand.fn === "replaceAll"; operand = operand.operand) {
          steps.unshift(operand.args as [string, string]);
        }
        if (steps.length) return times(textOf(operand), replacing(steps));
        const held = textOf(value.operand);
        if (value.fn === "fold") return times(held, FOLD_GROWTH);
        if (value.fn === "lower" || value.fn === "upper" || value.fn === "substr") return held;
        break;
      }
      case "vcompare":
        textOf(value.left);
        textOf(value.right);
        break;
      case "arith":
      case "vand":
      case "vor":
        value.operands.forEach(textOf);
        break;
      case "neg":
      case "vnot":
      case "datepart":
      case "datestring":
        textOf(value.operand);
        break;
      default: // reads nothing it could make longer
    }
    return new Map([["", 1]]);
  };
  textOf(node);
  return most;
}

/** How many texts of a record, and how much text of the request, a store may be asked to make for each record or group. */
const MAX_COPIES = 20;
const MAX_SPELLED = 10_000;

/**
 * Whether these texts, made for every record or group, could take far more than what they are made of: one that the request
 * spells out again and again, or one of the record two hundred times over. A driver puts an answer of them together in this
 * process before anything here can count it, so a store isn't asked for them: computed here, they are counted one by one.
 */
export function swells(texts: readonly ValueNode[]): boolean {
  const total = (of: (node: ValueNode) => number) => texts.reduce((sum, node) => sum + of(node), 0);
  return total(spelledOut) > MAX_SPELLED || total(textGrowth) > MAX_COPIES;
}

/** The length of what the expression itself spells out of the text `node` gives. */
function spelledOut(node: ValueNode): number {
  switch (node.type) {
    case "lit":
      return typeof node.value === "string" ? node.value.length : 0;
    case "concat":
      return node.operands.reduce((sum, operand) => sum + spelledOut(operand), 0);
    case "coalesce":
      return node.operands.reduce((most, operand) => Math.max(most, spelledOut(operand)), 0);
    case "cond":
      return Math.max(spelledOut(node.then), spelledOut(node.otherwise));
    case "switch":
      return node.branches.reduce((most, branch) => Math.max(most, spelledOut(branch.then)), spelledOut(node.otherwise));
    case "datestring":
      return node.format.length;
    case "fn":
      return spelledOut(node.operand) + (node.fn === "replaceAll" ? String(node.args?.[1] ?? "").length : 0);
    default:
      return 0;
  }
}

/**
 * How many times longer `steps`, one `replaceAll` after another, can make a text. One that looks for a single
 * character makes the same of it wherever it stands, so a row of them is known by what it makes of each character they
 * look for: the five that escape HTML make six of one at most, not the product of what each makes.
 */
function replacing(steps: ReadonlyArray<readonly [find: string, by: string]>): number {
  const single = [...new Set(steps.flatMap(([find]) => (find.length === 1 ? [find] : [])))];
  let before = 1;
  let made = single;
  const longest = () => made.reduce((most, text) => Math.max(most, text.length), 1);
  for (const [find, by] of steps) {
    if (find.length > 1) {
      before *= longest() * Math.max(1, by.length / find.length);
      made = single;
      continue;
    }
    const next: string[] = [];
    for (const text of made) {
      const pieces = text.split(find);
      if (before * (text.length + (pieces.length - 1) * (by.length - 1)) > ENDLESS) return Infinity;
      next.push(pieces.join(by));
    }
    made = next;
  }
  return before * longest();
}
