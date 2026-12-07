// DOCS-6 verify: the redmine-4 pin (src/fixtures/redmine/bugs.test.ts:142) must FAIL whenever Mongo's
// write gate (persist awaiting the model's index build) is gone. Run the pin body with the gate removed:
// a sound pin gives "accepted" every time (so the pin goes red). Today the outcome is a race.
import { it, expect } from "vitest";
import { MongoClient } from "mongodb";
import { MongoBackend } from "../backends/mongo/MongoBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer } from "../properties/factories.js";

it("DOCS-6: redmine-4 pin body detects a removed write gate on every run", async () => {
  const client = new MongoClient(process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017");
  await client.connect();
  const outcomes: string[] = [];
  try {
    for (let i = 0; i < 10; i++) {
      const db = client.db(`zzdv6_rm4_${i}`);
      await db.dropDatabase();
      const backend = new MongoBackend(db as never);
      (backend as unknown as { ensureAll: () => Promise<void> }).ensureAll = () => Promise.resolve(); // pre-fix: persist ungated
      const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
      const members = orm.define({
        name: "rm_members",
        properties: { user_id: integer(), project_id: integer() },
        indexes: [{ name: "members_user_project", fields: ["user_id", "project_id"], unique: true }]
      });
      members.save(members.createInstance({ uuid: "1", user_id: 2, project_id: 1 }));
      members.save(members.createInstance({ uuid: "2", user_id: 2, project_id: 1 }));
      let outcome = "accepted"; // the pin body, verbatim
      let why = "";
      try {
        await members.persist();
      } catch (e) {
        outcome = "rejected";
        why = (e as Error).constructor.name;
      }
      await orm.ready().catch(() => {});
      const idx = (await db.collection("rm_members").indexes()).some((x) => x.name === "members_user_project");
      outcomes.push(`${outcome}${why ? `(${why})` : ""}/index=${idx}`);
      await db.dropDatabase();
    }
  } finally {
    await client.close();
  }
  console.log("DOCS-6 ungated outcomes:", outcomes.join(" "));
  expect(outcomes.filter((o) => o.startsWith("rejected"))).toEqual([]);
}, 120_000);
