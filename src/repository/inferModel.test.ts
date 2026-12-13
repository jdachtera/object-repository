import { describe, it, expect, expectTypeOf } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import type { Model } from "./Repository.js";
import { text, integer, boolean } from "../properties/factories.js";

describe("Model<> type extraction (the z.infer of this ORM)", () => {
  it("infers the model type from a define() call, no manual interface", () => {
    const orm = new RepositoryManager();
    const users = orm.define({ name: "User", properties: { name: text(), age: integer(), active: boolean() } });

    type User = Model<typeof users>;
    expectTypeOf<User["uuid"]>().toEqualTypeOf<string>();
    expectTypeOf<User["name"]>().toEqualTypeOf<string>();
    expectTypeOf<User["age"]>().toEqualTypeOf<number>();
    expectTypeOf<User["active"]>().toEqualTypeOf<boolean>();

    // createInstance / query results are already typed by the same inference
    const u = users.createInstance({ name: "Ada", age: 36, active: true });
    expectTypeOf(u.age).toEqualTypeOf<number>();
  });
});

describe("Model<> of a repository define() adds properties to", () => {
  // The injected marker types must be type aliases (`P &` an interface is no PropertyMap, making
  // Model<> `never`), and the soft-delete marker is typed under the name `{ field }` gives it.
  it("is the row type with timestamps, softDelete, and a renamed marker", async () => {
    const orm = new RepositoryManager();
    const stamped = orm.define({ name: "Stamped", timestamps: true, properties: { title: text() } });
    const soft = orm.define({ name: "Soft", softDelete: true, properties: { title: text() } });
    const renamed = orm.define({ name: "Renamed", softDelete: { field: "deleted_at" }, properties: { title: text() } });
    const both = orm.define({ name: "Both", timestamps: true, softDelete: { field: "trashed_at" }, properties: { title: text() } });

    expectTypeOf<Model<typeof stamped>>().toEqualTypeOf<{ title: string; createdAt: Date; updatedAt: Date; uuid: string }>();
    expectTypeOf<Model<typeof soft>>().toEqualTypeOf<{ title: string; deletedAt: Date | null; uuid: string }>();
    expectTypeOf<Model<typeof renamed>>().toEqualTypeOf<{ title: string; deleted_at: Date | null; uuid: string }>();
    expectTypeOf<Model<typeof both>>().toEqualTypeOf<{ title: string; createdAt: Date; updatedAt: Date; trashed_at: Date | null; uuid: string }>();

    // The runtime agrees with the type: the marker lives under its configured name.
    const row: Model<typeof renamed> = renamed.createInstance({ uuid: "1", title: "x" });
    renamed.save(row);
    renamed.remove(row);
    await renamed.persist();
    const [gone] = await renamed.all().includeDeleted().list();
    expect(gone!.deleted_at).toBeInstanceOf(Date);
    expect("deletedAt" in gone!).toBe(false);
  });

  it("keeps a declared property under an injected name, as the runtime does", () => {
    const orm = new RepositoryManager();
    const own = orm.define({ name: "Own", timestamps: true, properties: { createdAt: integer(), title: text() } });
    expectTypeOf<Model<typeof own>["createdAt"]>().toEqualTypeOf<number>();
    expect(own.createInstance({ createdAt: 5, title: "x" }).createdAt).toBe(5);
  });
});
