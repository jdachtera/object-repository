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

/**
 * A Map that long texts don't slow down as keys, for one that lives on and gives its keys up again (`TextKeys` remembers
 * every part it has seen): a long text is filed under its first part, in a map of what comes after it.
 */
export class TextMap<K, V> {
  private readonly values = new Map<K, V>();
  private longer: Map<string, TextMap<string, V>> | undefined;

  get(key: K): V | undefined {
    if (!isLong(key)) return this.values.get(key);
    return this.longer?.get(key.slice(0, PART))?.get(key.slice(PART));
  }

  has(key: K): boolean {
    if (!isLong(key)) return this.values.has(key);
    return this.longer?.get(key.slice(0, PART))?.has(key.slice(PART)) ?? false;
  }

  set(key: K, value: V): this {
    if (!isLong(key)) {
      this.values.set(key, value);
      return this;
    }
    const first = key.slice(0, PART);
    let rest = (this.longer ??= new Map()).get(first);
    if (!rest) this.longer.set(first, (rest = new TextMap<string, V>()));
    rest.set(key.slice(PART), value);
    return this;
  }

  delete(key: K): boolean {
    if (!isLong(key)) return this.values.delete(key);
    const first = key.slice(0, PART);
    const rest = this.longer?.get(first);
    const held = rest?.delete(key.slice(PART)) ?? false;
    if (rest?.values.size === 0 && !rest.longer?.size) this.longer!.delete(first);
    return held;
  }
}

const isLong = (key: unknown): key is string => typeof key === "string" && key.length > PART;
