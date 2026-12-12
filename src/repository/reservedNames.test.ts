/**
 * `define()` refuses a property name a store keeps for itself, the same way on every engine.
 *
 * A `uuid` property used to be accepted: Postgres, MySQL and pg-mem then listed the column twice and
 * `ready()` rejected ("column "uuid" specified more than once"), while the reference, SQLite, IndexedDB
 * and Mongo silently made it the record identity. `_extra` collides with the SQL overflow column the same
 * way, Mongo drops `_id` (and its own `__ttl` date copies) on read, the sync layer owns `_version`/`_deleted`/`_fieldVersions`, and MySQL
 * compares column names without case. A `.` reads as a path everywhere; Mongo reads a leading `$` as an
 * operator.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text, integer, date } from "../properties/factories.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";

const engines = useEngines("rsv_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

const REFUSED: Array<[string, RegExp]> = [
  ["uuid", /"rsv_members\.uuid": "uuid" is reserved for the record identity/],
  ["UUID", /"UUID" is reserved for the record identity/],
  ["_extra", /overflow column/],
  ["_id", /Mongo's document key/],
  ["__ttl", /TTL fields/],
  ["__TTL", /TTL fields/],
  ["_version", /sync layer/],
  ["_deleted", /sync layer/],
  ["_fieldVersions", /sync layer/],
  ["profile.name", /path into a subdocument/],
  ["$set", /operator/]
];

describe("define() refuses reserved property names", () => {
  for (const engine of every) {
    it(`refuses them before any store sees the model, and keeps a renamed field working [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      try {
        const orm = new RepositoryManager({ backend });
        for (const [name, message] of REFUSED) {
          expect(() => orm.define({ name: "rsv_members", properties: { [name]: text(), email: text() } }), name).toThrow(message);
        }
        // A renamed soft-delete marker or a timestamp is checked too: the check sees the final property map.
        expect(() => orm.define({ name: "rsv_members", softDelete: { field: "_id" }, properties: { email: text() } })).toThrow(/Mongo's document key/);
        // The workaround a port uses: the app's own uuid under another name.
        const members = orm.define({ name: "rsv_members", timestamps: true, properties: { member_uuid: text({ unique: true }), email: text(), n: integer(), seen: date() } });
        await orm.ready();
        members.save(members.createInstance({ uuid: "m1", member_uuid: "8c5f0d0e", email: "zoe@example.org", n: 1 }));
        await members.persist();
        const [row] = await members.all().list();
        expect([row!.uuid, row!.member_uuid, row!.email]).toEqual(["m1", "8c5f0d0e", "zoe@example.org"]);
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    });
  }
});
