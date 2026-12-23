import type { JsonValue } from "../core/types.ts";

/** Well below the 16,383 characters from which on V8 hashes a text by its length alone. */
const PART = 10_000;

/**
 * Keys by which a Map or a Set tells values apart: the same for equal values only (their JSON), and never a long text.
 * V8 hashes one by nothing but its length, so that a thousand texts of 56 KB with one beginning, which a request makes
 * of a thousand small records (`concat(<56 KB>, uuid)`), were each compared with every other for their whole length.
 * A long value is known here by the parts it is made of, each of which has a hash.
 */
export class TextKeys {
  private readonly parts = new Map<string, number>();

  of(value: JsonValue | undefined): string {
    const isText = typeof value === "string";
    if (isText && value.length <= PART) return JSON.stringify(value);
    const text = isText ? value : JSON.stringify(value ?? null);
    if (text.length <= PART) return text;
    let key = isText ? "text" : "json"; // (no JSON begins with either)
    for (let at = 0; at < text.length; at += PART) {
      const part = text.slice(at, at + PART);
      let known = this.parts.get(part);
      if (known === undefined) this.parts.set(part, (known = this.parts.size));
      key += `:${known}`;
    }
    return key;
  }
}
