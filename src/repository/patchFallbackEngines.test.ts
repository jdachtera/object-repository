/**
 * The read-modify-write path of `patch` / `patchWhere` names the fields it wrote (`Backend.save`'s
 * `dirty`), and a store may write only those. On every engine, with its native patch hidden: the whole
 * change is stored, and the rest of the record is kept.
 */
import { describe, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { unset } from "./patch.js";
import { embedded, integer, relationToOne, text } from "../properties/factories.js";
import { all, eq, inList } from "../expressions/index.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("pfb_");

/** `backend` without its native patch and transactions, so a Repository reads, computes and saves. */
function readModifyWrite(backend: Backend): Backend {
  const hidden = new Set<PropertyKey>(["patch", "patchMany", "queueRewrite", "transaction"]);
  return new Proxy(backend, {
    has: (target, key) => !hidden.has(key) && key in target,
    get: (target, key) => {
      if (hidden.has(key)) return undefined;
      if (key === "capabilities") return { ...target.capabilities, transactions: false };
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

function define(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const notes = orm.define({
    name: "pfb_notes",
    timestamps: true,
    // Keeps the words of each field in a list of its own: a patch of the field has to store that too.
    indexes: [{ name: "words", fields: ["title", "body"], text: true, portable: true }],
    properties: { title: text(), body: text(), n: integer(), meta: embedded<{ a?: number; b?: number }>(), owner: relationToOne({ model: "pfb_owners" }) }
  });
  orm.define({ name: "pfb_owners", properties: { name: text() } });
  return { orm, notes };
}

async function scenario(store: Backend, open: (store: Backend) => Backend) {
  const server = define(store);
  await server.orm.ready();
  for (const uuid of ["a", "b", "c"]) {
    // `extra` and `gone` are fields the model doesn't declare, as another build may have stored.
    store.save("pfb_notes", { uuid, title: "t", __words_title: ["", "t"], body: "keep", __words_body: ["", "keep"], n: 1, meta: { a: 1 }, owner: null, extra: "keep", gone: "x", createdAt: 1, updatedAt: 1 }, SYSTEM_CONTEXT);
  }
  await store.persist(SYSTEM_CONTEXT);
  const { orm, notes } = define(open(store));
  await orm.ready();

  await notes.patch("a", { title: "one", "meta.b": 2, owner: "o1" } as never);
  await notes.patch("a", { gone: unset() } as never);
  await notes.patch("a", {});
  await notes.patchWhere(inList("uuid", ["b", "c"]), { body: unset(), n: 5, late: "new" } as never);
  await orm.transaction((tx) => tx.repository<typeof notes>("pfb_notes").patch("c", { title: "in tx" }));

  const rows = await store.query({ model: "pfb_notes", where: all().serialize(), order: [], paging: { start: 0 } }, SYSTEM_CONTEXT);
  return rows
    .map((row) => ({
      ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null).sort(([x], [y]) => (x < y ? -1 : 1))),
      updatedAt: (row.updatedAt as number) > 1
    }))
    .sort((x, y) => (String((x as { uuid?: unknown }).uuid) < String((y as { uuid?: unknown }).uuid) ? -1 : 1));
}

describe("a patch of nothing", () => {
  onEveryEngine(engines, "changes nothing, and tells what it would have changed", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const owners = orm.define({ name: "pfb_owners", properties: { name: text() } });
    await orm.ready();
    for (const uuid of ["a", "b"]) await owners.create({ uuid, name: uuid });
    const answers = [
      await owners.patchWhere(all(), {}),
      await owners.patchWhere(eq("name", "a"), { name: undefined }),
      (await owners.patch("a", {}))?.name,
      (await owners.patch("a", {}, { where: eq("name", "a") }))?.name,
      await owners.patch("a", {}, { where: eq("name", "b") }),
      await owners.patch("none", {}, { where: all() })
    ];
    expect(answers).toEqual([2, 1, "a", "a", null, null]);
    return answers;
  });
});

describe("the patch fallback stores the whole change", () => {
  onEveryEngine(engines, "directly", (backend) => scenario(backend, readModifyWrite));
  onEveryEngine(engines, "through a server that checks writes against its models", (backend) =>
    scenario(backend, (store) => {
      const models = define(store).orm;
      return readModifyWrite(new RemoteBackend(new InProcessTransport(new BackendAdapter({ backend: store, models })), store.capabilities));
    })
  );
});
