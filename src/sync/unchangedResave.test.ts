/**
 * A save that changes nothing in the record still says something to a sync layer whose server hasn't got the
 * record as it is here (`Backend.resave`), and has to reach it through whatever wraps it. Based mode keeps a refused
 * edit on its client, held, until the record is saved again: "keep mine" is such a save. And a record that was in
 * the store before the sync was goes to the server by being saved.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { multiWriteBackend } from "../backends/decorators/MultiWriteBackend.js";
import { observe } from "../backends/decorators/ObservabilityBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import type { Backend } from "../core/Backend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import { MODES, NOTE, open, serve, settle } from "./replicas.testutil.js";

describe("a save of a record held in a conflict, as it is", () => {
  /** An application over `backend`, as `open`'s. */
  const app = (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    return { orm, notes: orm.define({ name: "Note", properties: NOTE }) };
  };
  const over: Record<string, (backend: Backend) => Backend> = {
    "the sync layer": (backend) => backend,
    "a policy": (backend) => new PolicyBackend(backend, { write: () => true }),
    "hooks": (backend) => new HooksBackend(backend, {}),
    "observe()": (backend) => observe(backend),
    "a second store": (backend) => multiWriteBackend({ primary: backend, secondaries: [new InMemoryBackend()] })
  };

  for (const [name, wrap] of Object.entries(over)) {
    it(`settles it in its favour, through ${name}`, async () => {
      const { remote } = serve("based");
      const [a, b] = [open(remote, "A", "based"), open(remote, "B", "based")];
      await a.notes.create({ uuid: "n1", title: "t", body: "b" });
      await settle([a, b], 1);
      const clash = async (title: string) => {
        await a.edit("n1", { title: `A's ${title}` });
        await b.edit("n1", { title: `B's ${title}` });
        await settle([a, b], 2);
        expect(b.heard.splice(0)).toEqual(["conflict n1"]);
      };
      const settled = async (title: string) => {
        await settle([b, a], 1);
        for (const replica of [a, b]) expect((await replica.rows())[0]).toMatchObject({ title: `B's ${title}` });
        expect([...a.heard, ...b.heard]).toEqual([]);
      };

      const { orm, notes } = app(wrap(b.backend));
      await clash("one");
      const held = (await notes.get("n1"))!;
      await notes.save(held).persist();
      await settled("one");

      await clash("two");
      await orm.transaction(async () => void notes.save((await notes.get("n1"))!));
      await settled("two");

      await clash("three"); // and after a restart
      const again = app(wrap(open(remote, "B", "based", { local: b.local }).backend));
      await again.notes.save((await again.notes.get("n1"))!).persist();
      await settled("three");

      // Settled, it is a record like any other: a save that changes nothing pushes nothing.
      expect(await b.outbox()).toEqual([]);
      await notes.save((await notes.get("n1"))!).persist();
      expect(await b.outbox()).toEqual([]);
    });
  }
});

describe("a save of a record that was here before the sync was", () => {
  for (const mode of MODES) {
    it(`pushes it, once [${mode}]`, async () => {
      const { remote } = serve(mode);
      const local = new InMemoryBackend();
      local.save("Note", { uuid: "n1", title: "old", body: "b" }, ctx);
      await local.persist(ctx);
      const [a, b] = [open(remote, "A", mode, { local }), open(remote, "B", mode)];
      await a.edit("n1", {});
      await settle([a, b], 1);
      expect(await b.rows()).toEqual([{ uuid: "n1", title: "old", body: "b" }]);
      await a.edit("n1", {});
      expect(await a.outbox()).toEqual([]);
      // Nor does one of a record that another has removed, unknown here, bring that back.
      await b.remove("n1");
      await b.sync();
      await a.edit("n1", {});
      await settle([a, b], 1);
      expect([await a.rows(), await b.rows()]).toEqual([[], []]);
    });
  }
});
