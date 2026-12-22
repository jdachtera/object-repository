/**
 * A retype of a float to text or json is several statements on SQLite, which a release before 3.0.0 ran one by
 * one: an interruption between them left the converted column beside the old one, or in its place, under a name of
 * its own, and every later run failed to add it again. Such a table is brought back to where the retype starts.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "../../repository/RepositoryManager.js";
import { float, json, text } from "../../properties/factories.js";
import { FakeD1 } from "../../testing/fakeD1.testutil.js";
import type { StoredType } from "../../migrations/types.js";
import { D1Backend } from "./D1Backend.js";
import { SQLiteBackend } from "./SQLiteBackend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const STEPS = [
  `ALTER TABLE "item" ADD COLUMN "__retype_price" TEXT`,
  `UPDATE "item" SET "__retype_price" = "price"`,
  `ALTER TABLE "item" DROP COLUMN "price"`
];
const STOPPED: Array<[string, statements: string[]]> = [
  ["before it converted a value", STEPS.slice(0, 1)],
  ["before it dropped the old column", STEPS.slice(0, 2)],
  ["before it renamed the new column", STEPS],
  // An application that starts adds each column its model has and the table lacks.
  ["before it renamed the new column, and an application added the old one again", [...STEPS, `ALTER TABLE "item" ADD COLUMN "price" TEXT`]],
  ["there, and that application wrote a record", [...STEPS, `ALTER TABLE "item" ADD COLUMN "price" TEXT`, `INSERT INTO "item" ("uuid", "price") VALUES ('new', '3.5')`]]
];

for (const [engine, open] of [["SQLite", (db: never) => new SQLiteBackend(db)], ["D1", (db: never) => new D1Backend(new FakeD1(db))]] as const) {
  describe(`a retype stopped half-way by an earlier release, on ${engine}`, () => {
    for (const [stopped, statements] of STOPPED) {
      for (const to of ["text", "json"] as StoredType[]) {
        it(`${stopped}, to ${to}: the next run finishes it`, async () => {
          const db = new DatabaseSync(":memory:");
          const property = (type: string) => (type === "float" ? float() : type === "text" ? text() : json<number>());
          const define = async (type: string) => {
            const orm = new RepositoryManager({ backend: open(db as never) });
            const items = orm.define({ name: "item", properties: { price: property(type) }, indexes: [{ name: "by_price", fields: ["price"] }] } as never) as any;
            await orm.ready();
            return { orm, items };
          };
          const old = await define("float");
          for (const record of [{ uuid: "a", price: 9.99 }, { uuid: "b", price: 1e-7 }, { uuid: "c" }]) await old.items.create(record);
          db.exec(`DROP INDEX "item_by_price"`); // the first thing a retype of an indexed column did
          for (const sql of statements) db.exec(sql);

          const orm = new RepositoryManager({ backend: open(db as never) });
          orm.define({ name: "item", properties: { price: property(to) } } as never);
          await orm.migrate([{ name: "0001", up: (m) => m.retypeField("item", "price", "float", to) }]);
          const { items } = await define(to);
          const prices = (await items.all().sort("uuid").list()).map((item: any) => [item.uuid, item.price ?? null]);
          const want = to === "text" ? ["9.99", "1e-7"] : [9.99, 1e-7];
          expect(prices).toEqual([["a", want[0]], ["b", want[1]], ["c", null], ...(statements.length > 4 ? [["new", to === "text" ? "3.5" : 3.5]] : [])]);
          expect(db.prepare(`SELECT name FROM pragma_table_info('item')`).all().map((column) => column.name)).not.toContain("__retype_price");
        });
      }
    }
  });
}
