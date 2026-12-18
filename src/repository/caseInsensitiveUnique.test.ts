/**
 * Case-insensitive unique keys (`IndexField.caseInsensitive`): a unique index over a text field that folds
 * A–Z to a–z, the reference's answer on every engine. ASCII only — "Jörg" and "JÖRG" stay distinct, as
 * `lower()` folds — through every write path (save, patch, computed patch, upsert), compound keys, partial
 * keys, and an index a migration adds over existing rows.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { field, concat } from "../expressions/values.js";
import { set } from "./patch.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import type { Backend } from "../core/Backend.js";
import type { Migration } from "../migrations/types.js";

const engines = useEngines("ciu_");

/** Whether `write` was refused — engines differ in the error they raise for a duplicate key. */
async function refused(write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
    return false;
  } catch {
    return true;
  }
}

async function accounts(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const users = orm.define({
    name: "ciu_users",
    properties: {
      email: text(),
      tenant: text(),
      login: text(),
      status: text()
    },
    indexes: [
      {
        name: "email",
        fields: [{ path: "email", caseInsensitive: true }],
        unique: true
      },
      {
        name: "tenant_login",
        fields: ["tenant", { path: "login", caseInsensitive: true }],
        unique: true
      },
      {
        name: "live_nick",
        fields: [{ path: "status", caseInsensitive: true }],
        unique: true,
        where: eq("tenant", "nick")
      }
    ]
  });
  await orm.ready();
  return users;
}

const writePaths = async (backend: Backend) => {
  const users = await accounts(backend);
  const add = async (row: Record<string, string>) => {
    users.save(users.createInstance(row as never));
    await users.persist();
  };
  await add({
    uuid: "u1",
    email: "Ann@Example.com",
    tenant: "t1",
    login: "Ann"
  });
  const outcomes = {
    sameCase: await refused(() => add({ uuid: "u2", email: "Ann@Example.com" })),
    otherCase: await refused(() => add({ uuid: "u3", email: "ann@example.COM" })),
    unicodeDistinct:
      (await refused(() => add({ uuid: "u4", email: "jörg@x" }))) || (await refused(() => add({ uuid: "u5", email: "JÖRG@x" }))),
    unicodeFolded: await refused(() => add({ uuid: "u6", email: "jÖrg@X" })), // ö ≠ Ö, so not jörg@x — but it folds to JÖRG@x's key
    ownRecase: await refused(() => add({ uuid: "u1", email: "ANN@example.com", tenant: "t1", login: "Ann" })),
    compoundOtherTenant: await refused(() => add({ uuid: "u7", email: "b@x", tenant: "t2", login: "ANN" })),
    compoundSameTenant: await refused(() => add({ uuid: "u8", email: "c@x", tenant: "t1", login: "aNN" })),
    patchClash: await refused(() => users.patch("u7", { email: set("ann@EXAMPLE.com") })),
    computedClash: await refused(() =>
      users.patchWhere(eq("uuid", "u7"), {
        email: concat("ANN@", "example.com")
      })
    ),
    computedFine: await refused(() =>
      users.patchWhere(eq("uuid", "u7"), {
        email: concat(field("email"), ".org")
      })
    ),
    upsertClash: await refused(() =>
      users.upsert(eq("uuid", "u9"), {
        set: { email: "JöRG@X" },
        setOnInsert: { tenant: "t9" }
      })
    )
  };
  const stored = (await users.all().sort("uuid").list()).map((u) => ({ ...u }));
  return { outcomes, stored };
};

const partialKey = async (backend: Backend) => {
  const users = await accounts(backend);
  const add = async (row: Record<string, string>) => {
    users.save(users.createInstance(row as never));
    await users.persist();
  };
  await add({ uuid: "n1", email: "n1@x", tenant: "nick", status: "Live" });
  return {
    inScope: await refused(() => add({ uuid: "n2", email: "n2@x", tenant: "nick", status: "LIVE" })),
    outOfScope: await refused(() => add({ uuid: "n3", email: "n3@x", tenant: "other", status: "LIVE" })),
    read: (await users.get("n1")) && Object.keys({ ...(await users.get("n1"))! }).sort(),
    found: (await users.all().filter(eq("status", "Live")).list()).map((u) => u.uuid)
  };
};

const migrationIndex = async (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const tags = orm.define({ name: "ciu_tags", properties: { name: text() } });
  await orm.ready();
  for (const [uuid, name] of [
    ["t1", "Red"],
    ["t2", "blue"],
    ["t3", "RED"]
  ])
    tags.save(tags.createInstance({ uuid, name }));
  await tags.persist();
  const addIndex: Migration = {
    name: "0001_ci_tags",
    up: (m) =>
      m.addIndex("ciu_tags", {
        name: "name",
        fields: [{ path: "name", caseInsensitive: true }],
        unique: true
      })
  };
  const blocked = await refused(() => orm.migrate([addIndex]));
  tags.remove((await tags.get("t3"))!);
  await tags.persist();
  const report = await orm.migrate([addIndex]);
  tags.save(tags.createInstance({ uuid: "t4", name: "BLUE" }));
  return {
    blocked,
    applied: report.applied,
    after: await refused(() => tags.persist())
  };
};

describe("case-insensitive unique keys", () => {
  onEveryEngine(engines, "refuse a value that differs only in ASCII case, on every write path", writePaths);

  onEveryEngine(engines, "a partial key, and reads that never show the folded copy", partialKey);

  onEveryEngine(engines, "an index a migration adds over existing rows", migrationIndex);

  it("the reference's answers", async () => {
    const reference = engines.reference();
    expect(await writePaths(reference)).toEqual({
      outcomes: {
        sameCase: true,
        otherCase: true,
        unicodeDistinct: false,
        unicodeFolded: true,
        ownRecase: false,
        compoundOtherTenant: false,
        compoundSameTenant: true,
        patchClash: true,
        computedClash: true,
        computedFine: false,
        upsertClash: true
      },
      stored: [
        { uuid: "u1", email: "ANN@example.com", tenant: "t1", login: "Ann" },
        { uuid: "u4", email: "jörg@x" },
        { uuid: "u5", email: "JÖRG@x" },
        { uuid: "u7", email: "b@x.org", tenant: "t2", login: "ANN" }
      ]
    });
    expect(await partialKey(engines.reference())).toEqual({ inScope: true, outOfScope: false, read: ["email", "status", "tenant", "uuid"], found: ["n1"] });
    expect(await migrationIndex(engines.reference())).toEqual({ blocked: true, applied: ["0001_ci_tags"], after: true });
  });

  it("registration refuses a case-insensitive field that isn't top-level text", async () => {
    const orm = new RepositoryManager({
      backend: new InMemoryBackend(),
      onProvisionError: () => {}
    });
    orm.define({
      name: "bad",
      properties: { n: text() },
      indexes: [{ fields: [{ path: "nope", caseInsensitive: true }], unique: true }]
    });
    await expect(orm.ready()).rejects.toThrow(/caseInsensitive: it must be a top-level text\(\) property/);
  });
});

