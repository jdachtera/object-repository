# Upgrading

What changes for an existing application when it moves to a newer release. Each section lists the
behaviour changes since a published version: what an engine did before, what it does now, and what to
run or change, if anything, on an existing deployment. Most of the new API can be ignored until you use
it (see [New, opt-in](#new-opt-in)); every other entry affects code that already works today. Before the
first production run of a migration, read
[Running a migration safely](MIGRATIONS.md#running-a-migration-safely).

## Unreleased (since 2.1.0)

### Repositories

- **A save keeps fields the model doesn't declare.** A record loaded with a field the model doesn't
  declare is saved with that field. That field may have been written by a newer build, or by an older
  one during a rolling deploy. Before, the next save dropped it. So deleting a property from a model no
  longer purges its values on the next save. Remove stored data with a migration
  (`m.dropField("User", "ssn")`), which also tells every repository to stop carrying the field.
- **Writes are refused while the manager migrates.** While `orm.migrate()` or `orm.rollback()` runs,
  `save`, `remove`, `persist`, `patch`, `patchWhere`, `upsert` and `transaction` on the same manager's
  repositories throw. The runner shares their backend's write queue. Persist pending writes before
  migrating.
- **SQL emits one change event for repeated saves.** On every SQL store, two saves of the same record
  before one `persist` now produce one change event and one `saved` entry, not two.

### Transactions and the identity map

- **`orm.transaction()` gives each transaction its own unit of work on in-memory, IndexedDB, SQLite/D1
  and Mongo.** Writes made through `tx.repository(…)` are held until the callback returns, then committed
  in one flush. A throw drops them, and concurrent transactions no longer flush or discard each other's
  writes. `persist()` on a `tx` repository inside the callback now writes nothing, so a query inside the
  transaction no longer sees those writes. Before, `persist()` committed at once and survived a rollback.
- **`orm.transaction` over a SQL executor with no transaction hook batches.** A `SqlBackend` whose
  executor has no `transaction` (a bare `{ query }` MySQL shim) declares `transactions: false`; the
  manager now holds the transaction's writes and drops them if the callback throws, instead of
  committing them immediately. Calling such a backend's `transaction()` directly also drops what the
  callback queued when it throws.
- **SQLite and D1 batch; they don't run interactive transactions.** The docs said SQLite had real
  transactions, but `SQLiteBackend` never implemented `transaction()`. `patch`, `patchWhere`, `upsert`
  and `create` inside `orm.transaction` stay refused there, as before. Use Postgres or MySQL if you need
  read-your-writes inside a transaction.
- **SQLite runs one operation at a time on its connection.** `persist()` (and so each
  `orm.transaction` commit), `upsert`, `patch`, `patchWhere`, leases, migration DDL and every read now
  queue on the backend and run one after another. Before, a persist or upsert kept its `BEGIN … COMMIT`
  open across `await`s, and anything else issued in that window joined it: a second persist, transaction
  commit or upsert failed with "cannot start a transaction within a transaction" and lost its rows, a
  patch that had resolved (and emitted its `saved` event) was undone by the other call's `ROLLBACK`, and
  a read saw uncommitted rows. Concurrent work on one `SQLiteBackend` no longer overlaps, so one slow
  operation delays the ones behind it. D1 is unchanged: its persist is one `batch()` and it keeps no
  transaction open, so it does not queue.
- **A layer that checks writes as they are queued sees batched transaction writes at commit.** For a
  `PolicyBackend` write rule or a `HooksBackend` `beforeSave`, a refused `tx` write now fails the whole
  transaction (nothing is stored) instead of throwing at the `save()` call.
- **A transaction covers the code inside its callback, not the whole manager.** The callback runs in an
  `AsyncLocalStorage` context, followed through every `await`. Writes made through the *outer*
  repositories inside it join the transaction, as if made through `tx.repository()`: they commit with it
  or roll back with it, and an outer `persist()` there writes nothing until the transaction ends on the
  batching engines (on Postgres/MySQL it writes on the transaction's connection). Reads through the outer
  repositories still see only committed data. Code outside the callback is untouched:
  - a throwing transaction no longer discards writes another request (or the same caller, before the
    transaction) queued and hasn't persisted. Before, it dropped the backend's whole queue, and the
    other request's `persist()` then resolved as if its writes were stored;
  - a commit on the batching engines flushes the transaction's own writes only. Writes other callers
    queued and haven't persisted (through any repository, another manager, or the backend directly) are
    taken off the queue as they are for the flush and put back in their order (`Backend.takePending`),
    so they go out with their own `persist()`; no hook or policy check runs on them again. A backend
    that can't move its queue that way still flushes them with the transaction;
  - `patch()`, `patchWhere()`, `upsert()` and `create()` from other requests run while a transaction is
    open. Before, any open transaction made them throw on every request. Inside the callback they are
    still refused on outer repositories: call them on `tx.repository()`;
  - work the callback starts and leaves running (a timer, a fire-and-forget write) is no longer inside
    the transaction once the callback has returned or thrown: its writes go to the outer queue as usual.
    A `tx.repository()` used after the transaction has ended throws, rather than writing to a unit of
    work that is gone or, on Postgres/MySQL, to a connection back in the pool.

  `AsyncLocalStorage` is found at run time through `process.getBuiltinModule` (Node 20.16+, 22.3+; Deno
  and Bun provide it too) or a global `AsyncLocalStorage`. Without it (a browser, an older Node), the
  transaction can't tell its own code from a concurrent caller's, so it treats every write as part of
  it: outer writes go on the shared queue and commit with the transaction, a throw discards that queue,
  and outer `patch()`/`upsert()`/`create()` are refused while it is open.
- **Postgres and MySQL interactive transactions hold their change events until commit.** Outer
  repositories, `liveQuery` listeners and `BackendAdapter` subscribers hear about writes made inside the
  transaction only once it commits, and never if it rolls back. Before, they heard at the mid-callback
  `persist()`.
- **A failed `persist()` drops every instance that flush carried from the identity map.** This covers
  inserts and updates, from every model in the batch. `get(uuid)` then returns `null` for a refused
  insert and re-reads the stored row for a refused update. A reference you hold keeps its values but is
  no longer the identity-map instance until you `save()` it again. The same applies to outer instances
  queued inside a transaction that throws.
- **Cached instances follow writes committed through another Repository object.** That covers
  `tx.repository()`, a second manager on the same backend, sync, and the native `patch`/`patchWhere`/
  `upsert` of SQLite and Mongo, which now emit change events (see [SQLite / D1](#sqlite--d1) and
  [Mongo](#mongo)). The fields you haven't edited locally take the committed values, in place. Code that
  kept a loaded instance as an unchanging "before" snapshot across such a write should copy it.
- **`patch()` and `patchWhere()` update the cached instance in place, and a patch that writes nothing
  keeps it.** They used to drop it from the identity map and hand back a fresh one, so an instance
  reached through a relation (or held from an earlier read) kept the old values, and saving it wrote
  them back over the patch. Now the record keeps its one instance: it takes the patched values, a field
  you edited and haven't saved keeps your edit, and `patch()` returns that same instance. A guarded
  `patch()` whose guard fails, or one whose computed value is refused, doesn't evict it either: `get()`
  and cached lists keep returning the one object. Code that kept the instance from before a patch as the
  "before" image, or read a field of a `patch()` result after a later patch, sees the newer values: copy
  what you need first. The Mongo compatibility layer's
  `findOneAndUpdate(…, { returnDocument: "before" })` returns a copy.
- **Over Postgres, MySQL and Mongo, `get()` and `list()` read through to the store.** The caches only
  hear this process's writes, so a second app instance on the same database used to keep serving rows
  the first had changed (`list()` its cached result, `get()` its cached instance) for the life of the
  repository. Now every `get()`, `getMany()` and `list()` on those engines asks the store, and the
  records it returns update the cached instances in place: object identity stays, and a field or
  relation edited here and not yet saved keeps the edit. A record with a write queued here and not yet
  persisted (a `save()` before its `persist()`) is served from the cache, and one removed here is not
  served. Records reached through a relation are still served from the identity map once loaded. This
  costs a query per read that used to be a cache hit. `new RepositoryManager({ readThrough: false })`
  keeps the caches (one process only, or staleness you accept); `readThrough: true` reads through on any
  store. A backend opts in with the new `capabilities.sharedStore`.

### Upsert and patch

- **Every engine patches natively now** — the in-memory store in one step, IndexedDB in one readwrite
  transaction, Postgres and MySQL on locked rows — so concurrent `inc`s all count and a `where` guard
  admits one writer. A native patch writes only the patched record: saves queued and not yet persisted
  are no longer flushed with it (as on SQLite and Mongo before). A computed patch into a field with a
  schema of the app's own still reads, checks and writes.
  Behind `multiWriteBackend`, a patch now fans out natively when every store patches (an in-memory or
  IndexedDB secondary included): each store applies it to its own rows, so a secondary that lags the
  primary computes from its own values.
- **`eq(field, null)` on a `nullable()` field is `isNull`** (absent or null, as a SQL store can't tell
  them apart); `inList` with `null` adds the null case, `notInList` with `null` removes it.
- **`upsert()` seeds a new record with the match's equality fields, on every engine.**
  `upsert(eq("k", v), { set })` inserts `k = v`. Before, only Mongo did; the other engines inserted a
  row without `k`, which the same upsert never matched again. Seeded: `eq` on `uuid` or on a declared
  top-level scalar field, an `and()` of those, and a one-value `inList`. `setOnInsert` and then `set`
  take precedence. `eq` on an `array()` field seeds a one-element array. Rows earlier upserts orphaned
  this way still lack the key. Find them before relying on upserts again, where `k` is meant to be
  non-null, and delete or merge them as the application needs:

  ```sql
  -- Postgres / MySQL
  SELECT uuid FROM <table> WHERE <k> IS NULL;
  -- SQLite / D1
  SELECT uuid FROM <table> WHERE json_type(data, '$.<k>') IS NULL;
  ```

  On IndexedDB or the in-memory backend, list them with `filter(isNull("<k>"))` in app code.
- **Mongo: an upsert keyed on a relation, a dotted path or an undeclared field.** A declared relation
  (`upsert(eq("owner", id), …)`) is no longer seeded on Mongo: the new record now names every declared
  field explicitly, so it holds `owner: null` as on the other engines. Put the relation in `setOnInsert`
  (as an instance) to keep such an upsert idempotent.
- **Mongo: an upsert's insert holds only what the record is created with.** Mongo's server seeds an
  inserted document from the filter's equalities too: `contains(tags, "x")` stored the string `"x"` in
  an `array()` field, `isNull(nick)` an explicit null, and a dotted path or an undeclared field its
  value. Where the filter names a path the insert doesn't write, it is now sent beside a clause that
  never matches, so the server seeds nothing and the inserted document holds only what the record is
  created with, as on every other engine (a seeded dotted path no longer collides with a unique index
  either); a duplicate key between two concurrent such upserts is retried once. A filter of written
  paths only — the usual `upsert(eq("email", k), …)` — is sent as before, keeping the server's own
  retry. To have such a field set on insert, put it in `setOnInsert`.
- **Native upsert (SQLite, D1, Mongo) builds the inserted record like `createInstance`.** It keeps a
  `uuid` and `createdAt` given in `setOnInsert`, fills property defaults, and starts relations empty.
  Rows these engines inserted earlier have a generated uuid and lack defaulted fields. An upsert by the
  same match still finds and updates them, but `get(<intended id>)` does not. To backfill a default:

  ```sql
  -- SQLite / D1
  UPDATE <table> SET data = json_set(data, '$.<field>', <default>) WHERE json_type(data, '$.<field>') IS NULL;
  ```

  ```js
  // Mongo
  db.<collection>.updateMany({ <field>: { $exists: false } }, { $set: { <field>: <default> } })
  ```

  To re-key a row to its intended uuid, rewrite its key (SQLite: the `uuid` column and `$.uuid` in
  `data`; Mongo with uuid identity: the `uuid` field), and every row that references it.
- **A field in both `set` and `setOnInsert` inserts `set`'s value, on every engine.** Mongo used to
  refuse such an upsert on both its insert and its update path ("Updating the path 'x' would create a
  conflict at 'x'"), which `timestamps: true` with `createdAt` in `set` also triggered. Both the
  Repository and `MongoBackend` now leave `set`'s paths out of `$setOnInsert`.
- **Native upsert: a missing `required` field or an invalid `setOnInsert` value throws
  `ValidationError` when the upsert inserts**, as on the other engines. Such a call runs
  read-then-write, which is not atomic against a concurrent writer.
- **Computed patches are validated.** `patch`/`patchWhere` with a value expression, `inc` or `mul` throw
  `ValidationError` when the computed value fails the field's schema, on every engine, and write nothing
  (`patchWhere`: no row). Examples: a fraction into `integer()`, a number into `text()`, a value an
  app's own schema refuses, a result past the safe-integer range. Before, the reference, SQLite,
  IndexedDB and Mongo stored the value, MySQL rounded it, and Postgres failed with a database error. For
  integer division write `div(sub(x, mod(x, n)), n)`. Existing fractional values in `integer()` fields
  (Postgres and MySQL could not hold them):

  ```sql
  -- SQLite / D1
  SELECT uuid FROM <table> WHERE json_type(data, '$.<f>') = 'real';
  ```

  ```js
  // Mongo
  db.<collection>.find({ $expr: { $and: [{ $isNumber: "$<f>" }, { $ne: ["$<f>", { $trunc: "$<f>" }] }] } })
  ```

- **SQLite and Mongo: a native computed patch is held to its field's range, and some patches are
  computed in JS.** `inc`/`mul` by an integer into `integer()`, arithmetic into `float()` and text into
  `text()` stay a single native update. Such an update (`inc`, `mul` or `set(expr)` into an `integer()`,
  `float()` or `date()`) carries its field's range in its `WHERE`: the safe-integer range for
  `integer()`, a finite number for `float()`, ±8.64e15 ms from the epoch for `date()`. A row the guard
  leaves out is finished on the checked path, which throws `ValidationError` and writes nothing, as
  every other engine does. Before, only `integer()` was guarded: SQLite and Mongo stored `Infinity` in a
  `float()` (`mul(10)` on 1e308) or an epoch past ±8.64e15 ms in a `date()`, which reads back as Invalid
  Date. A computed patch into a `float()` or `date()` with a custom `patch` spy sees `patchMany` called
  where `patch` used to be.

  These patches read, compute in JS, validate, then write, as Postgres and MySQL always did: a division
  or fraction into `integer()`, any computed write into a field with its own schema, a `boolean()` or
  `json()` field, and a string concatenated with a number. Such a patch is not atomic against a
  concurrent writer, and with `{ where }` its guard is read-then-write too. A computed comparison stored
  into a `boolean()` field is now `true`/`false` on SQLite (was 1/0). A computed write into a `json()`
  field now stores the JSON-encoded string.
- **A computed patch (`setExpr`, `inc`, `mul`) on an undeclared key is computed by the library, on every
  engine, and SQLite and D1 write a dotted patch key literally.** `patch({ "meta.on": setExpr(...) })`
  writes a top-level property literally named `"meta.on"`, as the in-memory reference, Postgres and
  MySQL do; SQLite and D1 used to set the nested path, a comparison as `1`, and now write the literal key
  for every patch op, a plain `set` or `unset` included. Mongo still treats a dotted patch key as a path:
  a plain `set` sets the nested field, and a computed op on it fails with a path conflict when the parent
  field exists. Patch a declared `embedded()` field as a whole to change a nested value portably.

### Queries and aggregates

- **`notInList` across a reference relation now excludes.** `notInList("owner.name", ["Ann"])` used to
  match every row, because the dotted path was never rewritten. It now excludes the rows whose related
  record is in the list; rows with no related record still match.
- **`neq` across a reference relation is the complement of `eq`.** `neq("owner.name", "Ann")` now also
  matches rows with no owner (as `neq` on an absent field and `not(eq(...))` do), and on a to-many
  relation it matches the rows none of whose related records equal the value, where it used to match
  any row with at least one related record that differed.
- **`select()` compares `date()` fields by time.** `cmp(field("day"), "=", field("day2"))` was true for
  any two dates. Two `Date`s are now equal when their times are, and are ordered by time. Any other
  class instance (a `Map`, a `scalar()` runtime class) is equal only to itself. A `date()` field also
  compares with an epoch-milliseconds number, as it does in a filter or an aggregate:
  `cmp(field("due"), "<", Date.now())` was never true in `select()`.
- **`select()` computed fields fetch every field they read**, including those under
  `cond`/`switchExpr`/`cmp`/`allOf`/`anyOf`/`negate` and date parts. Results that were silently null,
  1970 or the `otherwise` branch are now correct.
- **A `Date` operand of a value expression is its epoch ms** (`cmp(field("due"), "<", new Date())`,
  `lit(date)`, `cond(…, date, …)`), as a `date()` field stores it. It used to reach SQL as an ISO string
  (Postgres refused it) and compare as an object elsewhere.
- **`timestamps` takes the field names**:
  `timestamps: { createdAt: "created_at", updatedAt: "updated_at" }` (a name left out keeps its
  default). The model type names them the same; a name only known as `string` adds no key to it. A name
  can't be the soft-delete marker's.
- **A dotted path through a declared `array()` field is refused**, in a filter (value expressions and
  `any(...)`'s own path included), a sort, a group key or a window partition, on every engine:
  `eq("tags.name", …)`, `gt("xs.0", …)`. Mongo matched it against every element (and read `xs.0` as the
  first one) where the other engines matched nothing. Use `any("tags", eq("name", …))` for "some
  element", or compare the whole array. Through an `embedded()` value the path isn't refused and Mongo
  still differs (QUERY_SURFACE.md §4).
- **`scalar()` filters on Postgres, MySQL and pg-mem match.** `eq`/`neq`/`inList`/`notInList` on a
  `scalar()` property compare the JSON encoding the column holds, so lookups that silently returned
  nothing (or everything, for `neq`/`notInList`) now return the right rows, and `patchWhere` over such a
  filter touches the right rows. `lt`/`gt`/`between`, sorts and value expressions over a `scalar()`,
  `array()` or `embedded()` column give the reference's answer by scanning the table in memory instead
  of pushing down: correct, but O(table). A sort or `between` on a field with no column (a to-one
  relation) also scans, where it used to fail with "column does not exist".
- **SQLite and D1 now agree with the reference on five edge cases.** `inList`/`notInList` treat a `null`
  member as an ordinary member (`notInList("s", [null])` keeps every present value and an absent field;
  `inList("v", [null])` matches a stored null). A pre-1970 instant with milliseconds buckets into its
  own second in date parts and `dateToString` (`year(-1 ms)` is 1969). An `integer()` sum past 2^53
  returns a number, not an `ERR_OUT_OF_RANGE` error (an `integer()` sum is now computed as a float
  there, like the reference's). A `groupBy`/`groupByExpr` key over a dotted path into an embedded value
  (`field("doc.flag")`) is a boolean or object, not `1`/`0` or JSON text, on every engine. IndexedDB
  `count()` over an indexed field holding several types counts only the comparand's own type, as
  `list()` does.
- **An empty `and()` matches every record and an empty `or()` none, on Mongo too.** Both used to throw
  "$and/$or argument must be a non-empty array" there, as did a `relationToMany` path filter such as
  `eq("tags.slug", x)` when no target matches; that now returns no rows. `any(field, all())` and
  `any(field, and())` match any non-empty array.
- **A repeated sort key orders by its first occurrence, on Mongo too.** `.sort(x).sort(x, true)` used to
  sort descending on Mongo. Keyset `page()` over a sort that already contains `uuid`
  (`.sort("created_at", true).sort("uuid", true)`) no longer repeats or skips rows there. Cursor strings
  keep their format; one issued under the old, wrong order may resume at a different point once.
- **Long IN lists no longer fail.** `inList`/`notInList`, `getMany`, relation loads and filters across a
  relation work at any length on SQLite (was 32,766 values), D1 (was about 100) and Postgres (was
  65,535). Repeated values are bound once everywhere, which also stops pg-mem returning a row per repeat.
- **groupBy keys have the field's runtime type on every engine.** A push-down engine used to return the
  driver's raw value: on Postgres an `integer()` key was a numeric string; on SQLite and MySQL a
  `boolean()` key or a computed comparison was `1`/`0`; on SQLite, MySQL, Mongo and Postgres a `date()`
  key was the stored epoch (a string on Postgres), and arithmetic keys were numeric strings on Postgres
  and MySQL. Keys now match the in-memory reference: numbers, booleans, a `Date` for a `date()` field
  (also inside `groupByMany`/`groupByExpr` as a bare `field()`), and codec'd fields decoded. Code that
  worked around this with `Number(key)` or `Boolean(key)` keeps working. Code that did arithmetic on a
  date key (`key + 900`) must use `key.getTime()`.
- **`groupByExpr` / `groupByMany` key types admit `Date`.** A bare `date()` field's key was already a
  `Date` at runtime; the declared type (`JsonValue`) now says `JsonValue | Date`, so code that narrowed
  the key as a `JsonValue` needs a `Date` branch.
- **groupBy over a relation returns the related record's uuid, not an instance, on every engine.** The
  in-memory reference and IndexedDB used to return the loaded object, and Postgres, MySQL and pg-mem
  threw "column does not exist". Use `getMany(keys)` to load the records. `groupBy`'s key type is now
  `GroupKey<T[K]>`, which is `string | null` for a to-one relation. A `windowed({ partitionBy })` or
  `countDistinct` over a relation computes in memory on Postgres, MySQL and pg-mem.
- **Grouping or aggregating by a `computed()` field throws.** No store holds it; it used to give a
  silent null key or 0 on push-down engines and a value only on the reference.
- **Aggregates on backends without push-down reduce the stored values.** That means the in-memory
  backend, IndexedDB, and the Policy/Hooks/Sync decorators. `min`/`max`/`sum` over a `date()` now return
  epoch ms instead of 0, `cmp(field("due"), "<", ms)` holds inside `cond`, and a codec'd field (a cents
  codec, say) reduces its stored value, as SQL and Mongo always did.
- **`min`/`max` over very large row sets** no longer throw a `RangeError` on the in-memory paths.
- **`sum`/`avg`/`min`/`max` ignore non-numeric values on every engine**, as the reference always did,
  and return 0 over a group with none. That covers text, `boolean()`, `scalar()`/`json()` fields,
  comparisons, `concat`, and `cond`/`switch`/`coalesce` with a non-numeric branch. Before,
  SQLite/MySQL/pg-mem/Mongo returned NaN, MySQL's `sum` read numeric-looking text such as `'42'` as 42,
  and Postgres threw. On the SQL engines these reductions run in memory over the filtered rows rather
  than in `GROUP BY`; reductions over `integer()`/`float()`/`date()` fields and arithmetic over them
  still push down.
- **Float `sum`/`avg` are compensated** (Kahan–Babuška–Neumaier) on every engine but Mongo, as SQLite
  3.43+ already summed. On Postgres and MySQL a `sum`/`avg` over a `float()` column, an arithmetic
  expression or a `cond`/`switch` with a fractional branch returns each group's values (`array_agg` /
  `JSON_ARRAYAGG`) and is summed in JS, so results can change in the last bits. Transfer grows with
  group size: on MySQL each group's JSON array must fit `max_allowed_packet` (about 20 bytes per value;
  the 64 MB default is about 3M values per group). An `integer()` average on MySQL is now exact (it kept
  four decimals). Mongo's `$sum`/`$avg` are unchanged and can still differ in the last bit on near-tie
  inputs. A SQLite older than 3.43 (an old driver; check D1's version) sums plainly and can differ.
- **`AggregateExpr` no longer has `reduce(rows)`**, which reduced hydrated instances.
  `Queryable.runAggregate` always returns rows (never `null`), and each row's `key` is `unknown[]`. This
  only matters for custom `Queryable` implementations.

#### Value rules

The in-memory reference is the spec for how values compare ([DECISIONS.md](DECISIONS.md) §4), and every
engine now follows it. Each of these changes what an engine returns.

- **A comparand of the wrong JSON type gets the reference's answer.** Examples are `eq("count", "5")`
  or `gt("title", 9)` on a built-in scalar or the uuid. `=`, ordering comparisons and `between` match
  nothing, `!=` matches every row, and mistyped `inList`/`notInList` members are ignored. Postgres,
  pg-mem and MySQL used to coerce such comparands (`'1' = 1`, `'012' = 12`), and SQLite matched every
  string for `gt(text, 9)`. Convert the value first (`eq("count", Number(id))`). This applies to reads
  and to the guards of `patch`, `patchWhere` and `upsert`. It also applies to comparisons written as
  value expressions (`eq(field("n"), "7")`, `cmp(...)` inside `cond`/`switch`, aggregates, group keys,
  windows and `setExpr` patches), to a comparison between two fields whose stored types differ, and to
  a partial unique index's `where`: where one side is a field of a fixed stored type and the other a
  value of another JSON type, `=` and the orderings are false and `!=` is true. Before, Postgres, pg-mem
  and MySQL coerced them (or Postgres refused), and SQLite and Mongo ordered across types. A group key
  folded this way is a constant: it is selected, not grouped by.
- **SQLite compares across types as the reference does.** On a field whose stored type isn't fixed (a
  `scalar()`, a dotted path into an `embedded()`), a comparison or `inList` member matches only values
  of its own JSON type: `gte(x, 1)` no longer matches strings, `eq(x, true)` no longer matches a
  stored `1`. A text match (`startsWith`…) matches strings only, not a number's digits.
- **Arrays and objects compare whole, and have no order.** `eq`/`neq` with an array or subdocument value
  compare by value (exact, ordered, type-exact) on every engine. Before, the reference, IndexedDB,
  pg-mem, Postgres and MySQL never matched (`neq` matched all), while SQLite and Mongo did, and Mongo
  also matched a stored array holding the comparand as an element (`[[1, 2], 3]` for `[1, 2]`): on Mongo
  an `$expr` beside the `$eq` now keeps only the whole match, for `eq`, `neq`, `inList` and `notInList`.
  `contains(xs, [1, 2])` takes an element only; on Mongo it matched `xs` equal to `[1, 2]` itself.
  `inList`/`notInList` on an `array()` field: a scalar member means membership on every engine (it was
  whole-value outside Mongo), and an array member means the whole array.
  `lt`/`lte`/`gt`/`gte`/`between` with an array or object on either side match nothing on every engine.
  The in-memory reference used to order them by their string form (`gt(x, x)` held), SQLite by JSON
  text and IndexedDB element-wise.
- **`not(...)` keeps rows where the field is absent**, on Postgres, MySQL and SQLite as everywhere else,
  in filters and in a partial index's `where`: `not(eq("status", "x"))` now matches a row with no
  status. SQL used to drop it (`NOT NULL` is unknown). A partial unique index an earlier release built
  keeps its old predicate: see [Unique indexes](#unique-indexes). `vnot`/`vand`/`vor` and a
  `cond`/`switch` test read a null or missing value as false, never unknown, and a non-boolean test as
  the reference does (0 is false, every string true); a test whose type isn't known on Postgres/MySQL
  is evaluated in memory.
- **A `null` comparand equals only a stored null, and is unordered.** `neq(x, null)` matches every row
  but a stored null (SQLite kept only rows where x was absent); `lte`/`gte` with `null` match a stored
  null only (Mongo matched a missing field too); `lt`/`gt` with `null` match nothing. On Mongo an array
  holding a null element no longer counts as null, except in a partial index's `where`, which can't say
  so (`$not` isn't allowed there). Test for a missing field with `isNull`/`isNotNull`.
- **A value-expression comparison with a null or missing operand follows the reference.** This covers
  `eq(field("x"), …)`, `lte(field("a"), field("b"))`, and `cmp(...)` inside `cond`/`switch`, patches and
  aggregates. `=`, `<=` and `>=` hold when both sides are null; `!=` is their negation; `<` and `>` are
  false. Results change where code relied on the old engine-specific behaviour: Mongo no longer matches
  a null or missing `qty` in `lte(field("qty"), field("min_qty"))`; `eq(field("x"), null)` now matches
  null and missing everywhere (SQL engines matched nothing, Mongo skipped missing fields);
  `neq(field("x"), 5)` now matches a null `x`. The compiled SQL wraps such a comparison in
  `COALESCE(...)`, so an index cannot serve `eq(field("x"), v)`; the plain `eq("x", v)` form is
  unchanged and indexable.
- **Strings order by code point everywhere.** The reference, IndexedDB and every in-memory fallback
  compared with JavaScript's `<` (UTF-16 code units); they now order as SQLite, MySQL, Mongo and
  Postgres (see [Postgres](#postgres)) do. Only an astral character (emoji) against U+E000–U+FFFF
  changes place.
- **A NUL comparand answers everywhere**: see the uuid entry under
  [Properties, types and `define()`](#properties-types-and-define).

### Properties, types and `define()`

- **A uuid can't hold U+0000 (NUL), and a NUL comparand answers everywhere.** `createInstance` and
  `save` refuse a uuid holding NUL (`ValidationError`), as `text()` already refused NUL in a value:
  Postgres can't store one. A comparison with a NUL string now gets the reference's answer on every
  engine also on a uuid, a relation and in a value expression (`eq(field("label"), "x\0")`, a `cmp` in
  an aggregate): it can't hold, `!=` always does, an ordering goes by the string's NUL-free prefix.
  `get`/`getMany`/`patch`/`restore` of a NUL uuid find nothing. A record a store already holds with a
  NUL uuid (SQLite or Mongo could store one) still reads in a list, but saving it now throws. A NUL
  literal a value expression uses otherwise (`concat(field("label"), "\0")`) is refused, on every
  engine alike: SQLite cut a key at it and Postgres couldn't bind it.
- **`integer()` holds safe integers only** (|n| ≤ 2^53 − 1), on every engine. Larger values throw
  `ValidationError` ("Expected a safe integer …") at `createInstance`/`patch`/`upsert`, also with a
  custom `schema` or codec on an integer-typed property. Before, they were stored by the reference,
  SQLite, IndexedDB and Mongo, and by Postgres/MySQL up to 2^63. A computed patch that would cross the
  limit is refused too, and a migration that retypes or copies to integer throws `CoercionError` for
  such a value. Rows already stored still read, but must be brought into range before they are saved
  again. To find them:

  ```sql
  -- Postgres / MySQL
  SELECT uuid FROM <table> WHERE ABS(<col>) > 9007199254740991;
  -- SQLite / D1
  SELECT uuid FROM <table> WHERE ABS(json_extract(data, '$.<field>')) > 9007199254740991;
  ```

  ```js
  // Mongo
  db.<collection>.find({ $and: [{ <field>: { $type: "number" } },
    { <field>: { $not: { $gte: -9007199254740991, $lte: 9007199254740991 } } }] })
  ```

  A 64-bit id belongs in a zero-padded `text()` key.
- **`text()` refuses U+0000 (NUL)** on every engine (`ValidationError`, "Text cannot contain U+0000"),
  with a custom `schema` too. So do strings and object keys inside `array()` and `embedded()` values;
  `json()` and custom `scalar()` are unchanged. Postgres can never have held such a value. Existing rows
  on the other engines still read but can't be saved again until cleaned:

  ```sql
  -- SQLite / D1: a text() field
  SELECT uuid FROM <table> WHERE instr(json_extract(data, '$.<field>'), char(0)) > 0;
  -- SQLite / D1: an array() or embedded() field, stored as JSON text with the \u0000 escape
  SELECT uuid FROM <table> WHERE instr(json_extract(data, '$.<field>'), '\u0000') > 0;
  -- MySQL: a text() column
  SELECT uuid FROM <table> WHERE LOCATE(CHAR(0), <col>) > 0;
  -- MySQL: an array() or embedded() column
  SELECT uuid FROM <table> WHERE LOCATE('\\u0000', <col>) > 0;
  ```

  ```js
  // Mongo: any string field, including strings inside arrays; for an embedded() field name each string's
  // dotted path (e.g. addr.city). The pattern is the four characters \x00, since MongoDB refuses a real NUL
  // in a regular expression.
  db.<collection>.find({ <field>: { $regex: "\\x00" } })
  ```

  A filter whose comparand contains NUL now answers on Postgres instead of failing ("invalid byte
  sequence"): since no stored value can contain NUL, `eq`/`in` with one match nothing.
- **`define()` refuses reserved property names**, case-insensitively: `uuid`, `_extra`, `_id`, `__ttl`,
  `_version`, `_deleted`, `_fieldVersions`, plus any name containing `.` or starting with `$`. Rename the
  field (e.g. `member_uuid`). On SQLite, IndexedDB and Mongo a `uuid` property was the record identity,
  so there is no separate data to migrate; on Postgres/MySQL such a model never provisioned. `__ttl` is
  where the Mongo backend keeps its TTL date copies (see [Mongo](#mongo)), which it strips from every
  read.
- **Types.** `Model<typeof repo>` is the row type for `timestamps`/`softDelete` repositories (it was
  `never`). `softDelete: { field: "deleted_at" }` types the marker as `deleted_at`, no longer as
  `deletedAt`, so code that read `.deletedAt` on a renamed marker (always `undefined` at runtime) now
  fails to compile; use the configured name. Filter builders accept a `Date`
  (`lt("publishedAt", new Date())`; new exported type `Comparand`).

### Unique indexes

- **A persist that moves a unique value between its records is refused when a store would refuse it, on
  every engine.** A persist's saves are now written in the order they were queued, each held to the
  unique indexes against the records as the saves before it left them, and its removals come after all
  of them. So swapping two records' values in one persist, shifting values in the wrong order, or
  reusing a value a removal in the same persist frees, throws `UniqueConstraintError`. Every store
  already refused these; the in-memory backend accepted them, so code tested against it may now see the
  error. To swap, persist through a temporary value (`a.k = tmp`, persist, `b.k = 1`, `a.k = 2`,
  persist). A save that takes a value an earlier save of the same persist gave up still works. The SQL
  store keeps the queue's order when it batches writes; on MySQL a batch `UPDATE` is ordered by it.
- **A migration `copyField` into a uniquely indexed field that would move a value between records is
  refused on every engine**, for the same reason: the reference used to accept it.
- **Partial unique indexes hold their key only on matching rows, on every engine.** An index declared
  as `indexes: [{ fields, unique: true, where }]` now refuses a duplicate only among the records its
  `where` matches. Before, the reference, SQLite, IndexedDB, Postgres and MySQL enforced it over every
  record, so they refused rows they should have accepted (two drafts sharing a slug). Only Mongo
  honoured `where`. SQLite and Postgres build a native `CREATE UNIQUE INDEX … WHERE`; MySQL (8.0.13 or
  later) keys each part on `CASE WHEN <predicate> THEN <part> END`; IndexedDB checks the key inside the
  write transaction.
- **A partial unique index an earlier release built on SQL keeps its old definition.** Provisioning
  never rebuilds an existing index (its name doesn't change with its predicate, and provisioning skips
  an index that exists), so on Postgres, MySQL and SQLite a table that already exists keeps it until you
  replace it:
  - every partial unique index is still full unique, over-strict until replaced. Dropping it only
    relaxes the constraint, so the rebuilt partial index can't fail on data the full one accepted;
  - one whose `where` uses `not(...)` or a comparand of the wrong JSON type keeps SQL's old reading of
    it (see [Value rules](#value-rules)). Drop it before deploying, and let provisioning build it again
    with the reference's scope.

  The portable way is one migration, which runs the right DDL on each engine and checks the rows inside
  the predicate first:

  ```ts
  { name: "0042-partial-published-slug", up: (m) => {
      m.dropIndex("wp_posts", "published_slug");
      m.addIndex("wp_posts", {
        name: "published_slug",
        fields: [{ path: "post_type" }, { path: "post_name" }],
        unique: true,
        where: eq("post_status", "publish").serialize()
      });
  } }
  ```

  By hand:

  ```sql
  -- SQLite / D1: drop it; the next startup builds
  -- CREATE UNIQUE INDEX … WHERE json_extract(data, '$.<field>') = '<value>'
  DROP INDEX "<model>_<index>_idx";

  -- Postgres: drop it and restart, or, without a window, build the new one first
  CREATE UNIQUE INDEX CONCURRENTLY "<model>_<index>_p" ON "<model>" ("<cols>") WHERE <predicate>;
  DROP INDEX CONCURRENTLY "<model>_<index>";
  ALTER INDEX "<model>_<index>_p" RENAME TO "<model>_<index>";

  -- MySQL (8.0.13+): drop it and restart, or in one statement
  ALTER TABLE `<model>` DROP INDEX `<model>_<index>`,
    ADD UNIQUE INDEX `<model>_<index>` ((CASE WHEN <predicate> THEN `<col>` END));
  -- a text() column's key part:
  -- (CAST(UNHEX(SHA2(CASE WHEN <predicate> THEN `<col>` END, 256)) AS BINARY(32)))
  ```

  IndexedDB needs nothing: the next open rebuilds the IndexedDB index as non-unique. Mongo always
  honoured `where` and needs nothing to keep writing: the index an earlier release built is kept and
  reported as a `ProvisionWarning` (see [Mongo](#mongo)).
- **A predicate an engine can't express is refused at startup.** `registerModel` rejects,
  `onProvisionError` fires and `ready()` rejects with `Can't build the partial unique index …`. Before,
  such an index was quietly built as a full unique index. On Postgres and MySQL a predicate is refused
  if it uses `exists`, `size`, `contains`/`any`, a case-insensitive text match, or a comparison with no
  SQL form over the model's columns; rewrite it with `=`, `!=`, `<`, `>`, `in`, `between`, `isNull` and
  `and`/`or`/`not`. Mongo refuses what a `partialFilterExpression` can't hold (see [Mongo](#mongo)). A
  test of a key field's own presence (`exists(k)` or `isNotNull(k)` on a unique index over `k`) is
  implied by holding a key, and builds as a plain unique index everywhere.
- **A unique index over a field with no column is built on Postgres and MySQL.** Such an index was
  skipped, so duplicates were accepted. That covers a unique index naming a `relationToOne` field (kept
  in the `_extra` JSON column), an undeclared field, or a field of an `embedded()` subdocument
  (`"address.city"`). It is now an expression index over the field's JSON value: on Postgres the `jsonb`
  value, NULL for a JSON null or a missing key; on MySQL a SHA-256 of the value's JSON text.
  Provisioning builds it on an existing table at the next start; the build locks the table while it
  runs, and fails where the rows already hold duplicates. A row whose key is missing or JSON null never
  counts as a duplicate. To find them, e.g.:

  ```sql
  -- Postgres
  SELECT _extra::jsonb -> 'term', taxonomy, COUNT(*) FROM wp_term_taxonomy
   WHERE _extra::jsonb ->> 'term' IS NOT NULL AND taxonomy IS NOT NULL
   GROUP BY 1, 2 HAVING COUNT(*) > 1;
  -- MySQL
  SELECT JSON_EXTRACT(_extra, '$.term'), taxonomy, COUNT(*) FROM wp_term_taxonomy
   WHERE JSON_EXTRACT(_extra, '$.term') IS NOT NULL AND JSON_TYPE(JSON_EXTRACT(_extra, '$.term')) <> 'NULL'
     AND taxonomy IS NOT NULL
   GROUP BY 1, 2 HAVING COUNT(*) > 1;
  ```

  A unique index over a path into a `json()`, array or custom-scalar column can't be built and is
  refused. A non-unique index over such a field is still left out, since it would serve no lookup.
  `uniquePreCheck: true` also checks unique keys over top-level `_extra` fields (relations) and over a
  dotted path into an `embedded()` column or `_extra`, so those refuse a duplicate with
  `UniqueConstraintError` instead of the driver's error.
- **A unique index over a dotted path into `embedded()` is enforced by the reference and by IndexedDB's
  partial check.** A key such as `"billing.customerId"` (the README's `paid_billing`) was read as a
  top-level property, which a record never has, so the in-memory reference accepted every duplicate,
  full or partial, and IndexedDB accepted duplicates under a partial one (`where`). Both now read the
  field along its path, as a filter on it does, and refuse the duplicate with `UniqueConstraintError`,
  as every other engine already refused it. A migration's `addIndex` over such a path now checks the
  rows first, so it is refused with `UniqueConstraintError` rather than the store's own error. An
  IndexedDB database written while the check was blind may already hold duplicates inside the
  predicate; a later save of either record is refused until one of them changes its key. Find them with
  a scan, e.g. `(await repo.all().filter(eq("tier", "pro")).list())` grouped by `billing.customerId`.
- **Mongo refuses a unique index that would meet an array**: see [Mongo](#mongo).

### Provisioning

- **Provisioning failures are reported.** A `registerModel` that rejects (failed `CREATE TABLE`/`INDEX`)
  is passed to `RepositoryManager({ onProvisionError })` (default: `console.error`) and rejects
  `orm.ready()`, instead of being swallowed. `ready()` also waits for models that declare a
  compatibility window, which are registered only once the journal has been read. On Postgres, MySQL
  and Mongo a failed provisioning is not remembered: every read and write on that model (every write,
  on Mongo) provisions it again first, and fails with the same error until it succeeds.
- **`ProvisionWarning`.** `onProvisionError` also receives a `ProvisionWarning` (exported from
  `object-repository`): the model is provisioned and its writes go on, but the store holds something to
  act on (on Mongo, an index an earlier deploy or release left, with the `dropIndex` to run). A warning
  does not reject `ready()`. A custom `onProvisionError` that exits the process on any error should let
  `isProvisionWarning(error)` through.
- **`ensureSchema: false` still lets `migrate()` build the schema.** The option stops provisioning *on
  use* only. The runner's own tables (`_object_repository_*`) are created on demand, and a migration's
  `createModel`, `addIndex` and `dropIndex` run their DDL.
- **Postgres and MySQL: nothing runs without the schema.** A failed `CREATE INDEX` or `ADD COLUMN` used
  to be swallowed (`.catch(() => {})`). Now only "already there" is ignored: an index or column of that
  name exists after the error, because another process or an earlier run made it (a catalog read, not
  the driver's errno). Anything else rejects `registerModel` with
  `index "<name>" could not be created on "<model>": <driver message>` (or
  `column "<name>" could not be added …`), so `onProvisionError` fires and `orm.ready()` rejects. A
  database where a declared index silently failed before now fails at this point. The most common causes
  are a unique index over rows that already hold duplicates
  (`SELECT email, COUNT(*) FROM users GROUP BY email HAVING COUNT(*) > 1`) and a MySQL index name over
  64 characters (now shortened, below).
- **Postgres and MySQL: a transaction never provisions.** `orm.transaction()` first retries, on the pool
  and before `BEGIN`, every model whose provisioning failed, so a passing failure (a lock wait timeout,
  a dropped connection) heals before the transaction starts. A model that still fails doesn't fail the
  transaction: only reading or writing that model inside it does, and that operation rejects with the
  provisioning error instead of running the model's DDL on the transaction's connection, so the
  transaction rolls back whole. Before, on MySQL, that DDL committed the transaction's earlier writes
  implicitly, and they survived its rollback; and a transaction could fail with the error of an
  unrelated model whose retry happened to be in flight. The cost: each transaction re-attempts every
  failing model's DDL first, so fix a lasting failure (or take its index out of `define()`) rather than
  leave it.
- **Postgres and MySQL: long index names are shortened.** A physical index name `<model>_<index name>`
  longer than the engine keeps (63 characters on Postgres, 64 on MySQL) is cut to its first 54
  characters on Postgres (55 on MySQL), followed by `_` and an 8-hex-digit hash of the whole name. Names
  within the limit don't change. On MySQL such an index was never created (the name was refused and the
  error swallowed); provisioning now builds it. On Postgres it was built under its first 63 characters;
  provisioning finds that name and keeps using it, and a migration's `dropIndex` finds it too. The
  exception is two declared indexes of one model sharing their first 63 characters: only the first
  existed, both are now built under their new names, and the old one can be dropped once they exist:
  `DROP INDEX "<first 63 characters>";`.
- **Mongo** waits for a model's index build before its writes: see [Mongo](#mongo).

### Migrations

- **`orm.migrate()` runs on the portable runner.** It keeps a journal and adopts the history of the old
  SQL-only tracking table; see
  [Upgrading an existing database](MIGRATIONS.md#upgrading-an-existing-database), which also says why
  every process that migrates the store must be upgraded at once.
  - It evaluates every declared migration's `up()` on every run, applied ones included, to detect an
    edit after the fact. Keep `up()` free of side effects: it should only describe steps on the
    builder.
  - The legacy builder aliases (`createTable`, `addColumn`, `createIndex`, …) still work. `m.sql()`
    parameters must be JSON values (`JsonValue[]`), because they are journalled. Pass a `Date` as a
    number or an ISO string.
  - A column type other than the stored types (`text`, `integer`, `float`, `boolean`, `date`, `json`,
    `array`, `scalar`) gets the generic column, as before, except `uuid`, which becomes `text`.
- **A stored `null` counts as unset.** `addField` fills a null field, `copyField` fills a null target
  and copies nothing from a null source, and `renameField` drops a null source without carrying it.
  Document stores (Mongo, IndexedDB) used to treat a stored null as a value. SQL never could, because a
  `NULL` column reads back as absent, so the same migration left different data depending on the store.
- **`migrate()` withholds the destructive steps of versioned migrations.** A migration with a
  `schemaVersion` runs its destructive half (drops, overwriting copies, the release of a rename) only
  once `minSupportedSchemaVersion` has reached it **and** `applyContracts: true` is passed. A migration
  without `schemaVersion` runs whole, as before.
- **MySQL migration phases are journalled page by page.** MySQL commits implicitly on DDL, so a phase
  is no longer wrapped in one transaction there. It records its progress as it goes and resumes after
  an interruption. Postgres still runs each phase as one transaction.
- **`SqlBackend.migrate()` and `rollback()` are deprecated**, with the `Migration`, `SchemaBuilder`,
  `runMigrations`, `rollbackMigrations`, `isMigratable` and `MIGRATIONS_TABLE` exports of
  `object-repository/sql`. They still work and warn once per process; the next major removes them. Move
  to the portable runner: pass the same migrations to `orm.migrate()` (and `orm.rollback()`), typed with
  `Migration` from `object-repository/migrations`. Its builder keeps the old method names, and its
  first run adopts the names the old flow recorded, so nothing is applied twice:

  ```ts
  // before
  import type { Migration } from "object-repository/sql";
  await postgresBackend.migrate(migrations);
  // after
  import type { Migration } from "object-repository/migrations";
  await orm.migrate(migrations);
  ```

  Deploy it to every process that migrates the store at once (see
  [Upgrading an existing database](MIGRATIONS.md#upgrading-an-existing-database)).
- **`observe()` doesn't time `migrate()`.** The runner works on the innermost store, so a migration
  through `observe(backend)` emits no `migrate`/`rollback` metrics. Time the `orm.migrate()` call
  itself.

### `PolicyBackend`

- **New: `AccessPolicy.hide(model, ctx)`** names top-level fields a context may not see. They are
  removed from its query results and change events; a filter or sort that names one is refused with
  `PolicyError` (its result would reveal the value), as is a save that sets one; a save without them
  keeps their stored values. `raw()` is not covered. A policy without `hide` behaves as before.
- **It checks the stored row at `persist`.** Before, a write was authorized only against the record the
  caller sent. A client over the transport chooses the uuid, so it could overwrite or delete another
  tenant's row by sending a record that claimed to be its own. Now, at `persist`, the stored row behind
  each uuid must also be visible to the context (under the read filter) and writable by it. A refusal
  drops the whole batch. A `PolicyError` for a row the context may not touch now surfaces at
  `persist()`, not at `save()`. An insert-only write (`create()`) skips the stored-row check when the
  backend below honours `insertOnly`, since nothing is replaced.
- **The uuid must be a string.** A write whose `uuid` isn't a string is refused (`PolicyError`), and a
  remove needs a non-empty string uuid. Every store deletes by `String(uuid)`, so a
  `uuid: ["<another tenant's>"]` used to reach that tenant's row.
- **`migrate` and `rollback` are optional properties now, not methods.** They exist only when the
  wrapped backend is migratable, so `isMigratable(policyBackend)` reports what the stack can actually
  do. Code that called `policy.migrate(...)` directly needs an `isMigratable(policy)` check first.
  Better still, run migrations through `orm.migrate()`.

### The transport (`BackendAdapter`, `RemoteBackend`)

- **The server half moved to `object-repository/transport/server`.** `BackendAdapter`,
  `SyncTargetAdapter`, `createRequestListener`, `attachWebSocketServer` and `DurableObjectSocketHost`
  (and their option types) are no longer exported from `object-repository/transport`, which now holds
  the client (`RemoteBackend`, the transports) and the commands both sides share. Change the server's
  imports:

  ```ts
  // before
  import { BackendAdapter, createRequestListener } from "object-repository/transport";
  // after
  import { BackendAdapter, createRequestListener } from "object-repository/transport/server";
  ```

  A browser app importing `object-repository/transport` no longer needs `@types/node` to type-check it
  (`createRequestListener` named `node:http` in its declarations). A test that runs both halves in one
  process with `InProcessTransport` imports from both entries.
- **The change feeds reconnect.** `HttpTransport` reopens an SSE feed that ends (after 500 ms, doubling
  to 30 s) and calls `onEnd` only when the server refuses the feed; `WebSocketTransport` reconnects a
  dropped connection the same way and pings it every 25 s (`heartbeatMs`), dropping one that stops
  answering. Changes made while a feed was down are not replayed: use `onReconnect` to refetch. Turn
  either off with `reconnect: false`. Servers of this release answer the ping; an older one ignores
  it, so set `heartbeatMs: 0` against one.
- **`HttpTransport` retries reads** (`query`, `queryUuids`, `count`, `aggregate`, `handshake`,
  `migrationState`, `pull`) twice on a network failure or a 502/503/504 (`retries`), never a write,
  and answers a non-JSON response (a gateway's error page, an auth layer's 401) with an `HTTP_<status>`
  error instead of throwing a JSON parse error. New: `headers` and `timeoutMs`.
- **Errors keep their type across the wire.** Every library error now extends `ObjectRepositoryError`
  (still an `Error`) and has a `code`. A server answers a unique violation with `UNIQUE_CONSTRAINT`
  and its model and fields (it was `BACKEND_ERROR: An internal error occurred.`), and `RemoteBackend`
  throws a `UniqueConstraintError`, `ValidationError` or `PolicyError` where it threw a plain `Error`;
  other codes throw a `RemoteError` whose message is `CODE: message`, as before. Code that matched the
  message text: a `ValidationError`'s or `PolicyError`'s message no longer starts with
  `VALIDATION_FAILED:` / `FORBIDDEN:` — check `error.code` (or the class) instead. `RemoteSyncTarget`'s
  errors other than those now lead with their code (`SYNC_ERROR: …`), where they were bare.
- **A sync push refused in part answers with the refusals, not an error.** With the options form, a
  change the policy or the model refuses is listed in `SyncPushResult.rejected` and the rest of the
  push goes through (it used to fail the whole push with `FORBIDDEN`/`VALIDATION_FAILED`).
  `SyncBackend` drops a refused change from its outbox and takes the server's version of the record;
  pass `onRejected` to hear of it. A change refused for its stamp (`VERSION_AHEAD`, a device clock
  that ran fast) is stamped again from real time and pushed again, not dropped. **Update clients
  before the server:** an older `SyncBackend` ignores `rejected`, drops those changes from its outbox
  and keeps the refused edit locally. Versions must be HLC timestamps no more than `maxClockSkewMs`
  (default 5 minutes) ahead of the server's clock; a deployment whose own target uses another version
  scheme passes `maxClockSkewMs: null`.
- **`new SyncTargetAdapter({ target, models, policy, … })` replaces the positional constructor**,
  which still works and is deprecated. The options form validates pushed records against `models`,
  applies an `AccessPolicy` to pulls and pushes (it needs the target's new `latest()`; both built-in
  targets have it), pages pulls (`maxChanges`, default 1,000, with `SyncPullResult.hasMore`), caps
  pushes (`maxPush`) and keeps store error messages on the server. `SyncBackend` follows `hasMore`, so
  update clients before a server starts paging: an older client stops after the first page until its
  next `reconcile`. A custom `SyncTarget` may take the new `options.limit` on `pull` and set `hasMore`.
- **`RemoteBackend.count()` asks the server** (a new `count` wire method) instead of fetching the rows;
  against an older server it falls back to fetching them.
- **`new BackendAdapter({ backend, models, … })` replaces the positional constructor**, which still
  works and is deprecated. Move a server to it: pass the server's `RepositoryManager` as `models`
  (define the models the clients use on it), and the adapter validates every record a client persists
  against them (`VALIDATION_FAILED`), exposes only those models (`expose` narrows them; the old
  `allowedModels`), and refuses a result over `maxRows` (default 10,000) with `TOO_MANY_ROWS`. The old
  `maxPageSize` cut such a result short instead, so a client saw a partial `list()` as the whole one
  (`queryUuids` and `count` aren't capped; a grouped aggregate with more groups than `maxRows` is);
  a client that reads more than 10,000 rows in one request should page (`page()`, `limit`), or the
  server pass a higher `maxRows`. A server with no models of its own passes `models: null` and
  validates in its backend. `fingerprint` and `schema` are options of the same names. A refusal by a
  `PolicyBackend` now reaches the client as `FORBIDDEN` with its message, not `BACKEND_ERROR`.
- **`RemoteBackend` reports its own writes before `persist()` resolves, with or without a change
  feed.** It reported them from the persist reply only when no feed was open, and over `HttpTransport`
  a feed counts as open even when the server refuses or doesn't serve it — so a client never saw its
  own writes in a cached `list()`, or saw them late over SSE. Now the reply is always reported, and the
  feed's echo of the same write is skipped (an identical event, within a minute), so a listener sees
  each event once.
- **`create()` over `RemoteBackend` needs a server of this release.** The client now forwards the
  insert mode; an older server ignores it and the create overwrites. `PolicyBackend` forwards it too.
- **Every server refuses a bad uuid.** It refuses a `persist` whose record has a non-string or empty
  `uuid` (except a fresh save, which gets one) with `INVALID_RECORD`, with or without `PolicyBackend`.
- **Change feeds carry only exposed models.** A server's feed carries only models a client may query:
  none whose name starts with `_`, and only those in `allowedModels` when that is set.
- **A versioned server checks the schema on every request and on the change feed.** With
  `schema: { schemaVersion }` on the server's `BackendAdapter`, every request carries the client's
  advertisement and is judged by it. `RemoteBackend`, `RemoteSyncTarget` and the command client all
  send it, and a client that sends none counts as version 0. `RemoteBackend` also sends its
  advertisement when it subscribes: a header on the SSE request, a `subscribe` message over a
  WebSocket. A versioned server streams events only to a client it would serve. A server that declares
  no version neither checks nor filters. `RemoteBackend.handshake()` takes the versions as a third
  argument and, when both ends declare one, judges compatibility by range rather than by fingerprint
  equality.
- **`DurableObjectSocketHost` judges `subscribe` frames like the `ws` host.** Against a versioned
  `BackendAdapter`, a socket gets change events, including `publish()`ed ones, only while its last
  advertisement is admitted. The verdict is kept on the socket's attachment, so it survives
  hibernation.
- **Cross-origin SSE needs a CORS change.** After a handshake, the SSE request carries an
  `x-object-repository-schema` header, which makes a browser send a preflight. A cross-origin server
  must list that header in `Access-Control-Allow-Headers`, or the feed won't connect.
- **`WireMethod` has a new member, `"migrationState"`.** A custom adapter that switches exhaustively
  over it needs a case for it.

### Postgres

- **`patch` and `patchWhere` lock the rows they change** (Postgres and MySQL). They read the matching
  rows with `SELECT … FOR UPDATE` and write them back in one transaction, instead of a plain read and
  a separate write: concurrent increments all count, and a `where` guard is tested against the row as
  it stands once locked. A concurrent writer of the same row now waits for the patch to commit. With an
  executor that has no `transaction`, the read and the write are still separate. Applies to MySQL too.
- **Text sorts and compares by code point.** New tables declare every text-backed column
  `text COLLATE "C"`: the `uuid` key, `text()`, the JSON-string types (`json()`, `array()`,
  `embedded()`, custom scalar codecs) and `_extra`. So does any column that provisioning or a migration
  adds (`ADD COLUMN`) or retypes (`ALTER COLUMN … TYPE`). `sort()`, `gt`/`lt`/`gte`/`lte`, `slice()`
  offsets, `page()` cursors, a `windowed()` ORDER BY and MIN/MAX over text now follow the reference's
  order whatever the database collation: uppercase before lowercase, accented letters after `z`, and
  punctuation counts. On a stock `en_US.utf8` database these queries now return different rows than
  before. Equality, `IN` and unique indexes are unchanged.
- **Tables created before this release keep their collation.** `CREATE TABLE IF NOT EXISTS` leaves an
  existing table alone, and provisioning never alters a column, so an existing table keeps the
  database's order until you move it. New columns added to it get `COLLATE "C"`; a comparison between an
  old and a new column uses `"C"`. Provisioning doesn't detect or report old columns. To list them (add
  your model table names, plus the `_object_repository_*` tables):

  ```sql
  SELECT table_name, column_name, collation_name
  FROM information_schema.columns
  WHERE table_schema = current_schema() AND data_type = 'text'
    AND collation_name IS DISTINCT FROM 'C'
    AND table_name IN ('users', 'orders');
  ```

  A NULL `collation_name` means the database default, which is already code-point order only when
  `SELECT datcollate FROM pg_database WHERE datname = current_database()` is `C` or `POSIX`. Move a
  table's columns in one statement, so its indexes are rebuilt once. It holds an ACCESS EXCLUSIVE lock
  while it runs:

  ```sql
  ALTER TABLE "users"
    ALTER COLUMN "uuid" TYPE text COLLATE "C",
    ALTER COLUMN "name" TYPE text COLLATE "C",
    ALTER COLUMN "_extra" TYPE text COLLATE "C";
  ```

  Or generate the statements:

  ```sql
  SELECT format('ALTER TABLE %I %s;', table_name,
           string_agg(format('ALTER COLUMN %I TYPE text COLLATE "C"', column_name), ', '
                      ORDER BY ordinal_position))
  FROM information_schema.columns
  WHERE table_schema = current_schema() AND data_type = 'text'
    AND collation_name IS DISTINCT FROM 'C' AND table_name IN ('users', 'orders')
  GROUP BY table_name;
  ```

- **The library finds a model's table only in `current_schema()`.** Provisioning, migrations and
  `hasModel` look for the table, its columns and its indexes only in `current_schema()`, which is where
  an unqualified `CREATE TABLE` puts it. A table of the same name in another schema (Supabase's
  `auth.users`) no longer stops the model's table from being created. Check your `search_path`: if
  `current_schema()` is not the schema that holds your tables, the library now creates new, empty tables
  in `current_schema()`, and they shadow yours. That happens when a schema named after the role exists
  ahead of `public` in `"$user", public`. `SELECT current_schema();` must name the schema that holds the
  tables; if it doesn't, put that schema first (`ALTER ROLE app SET search_path = public`, or
  `options=-c search_path=public` in the connection string).
- **A fractional or huge number compared with an `integer()`/`date()` column no longer throws.**
  `gt("n", 9.5)`, `eq("n", 1.5)`, `lt("n", 1e21)` and `between` with such ends failed with
  `invalid input syntax for type bigint`; they now compare as doubles, as the reference does. A
  fractional or unsafe member of an `inList`/`notInList` on such a column is dropped (it matches no
  row).
- **`groupByExpr`/`groupByMany` over a key that binds a parameter works** (`concat(field("label"), "!")`,
  `cond(...)`): it failed with "must appear in the GROUP BY clause".
- **A `uniquePreCheck` persist of more than 32,767 records works.** The pre-check binds its uuid and key
  lists as arrays, and chunks a compound key's tuples, instead of one placeholder per record.
- **A unique index whose name starts with another index's whole 63-character name is built, and
  `dropIndex` of it no longer drops the other index.**
- **JSON-path filters compile to `->` chains.** `eq`/`inList` on a dotted path into `embedded()` or the
  `_extra` overflow, and to-one relation filters, compile to `("col"::jsonb -> 'a' -> 'b')` instead of
  `("col"::jsonb #> '{a,b}')`. Results are the same. An expression index you built on the `#>` form no
  longer serves these filters; recreate it on the new form:

  ```sql
  CREATE INDEX comments_post ON "comments" ((("_extra"::jsonb -> 'post')));
  ```

- **`mod()` no longer calls `trunc()`.** The `%` value expression truncates with a CAST to bigint,
  corrected toward zero. Results are unchanged while |a / b| < 2^63; past that the query fails with
  "bigint out of range" (before, it returned a remainder that was already wrong).
- **Long IN lists bind as one array.** A list over 1,000 values compiles to `= ANY($n)` with one
  array-literal parameter. The first such query on a backend runs one catalog probe (the one ALTERs use)
  to rule out pg-mem, which keeps a placeholder per value.

### MySQL

- **MySQL 8.0.17 or later is required** (8.0.13 for functional key parts, 8.0.17 for
  `utf8mb4_0900_bin`). MariaDB is not supported: it has neither the collation (its equivalent is
  `utf8mb4_nopad_bin`) nor functional key parts.
- **A secondary unique-key collision is refused at `persist`.** A save that collides with another row
  on a secondary unique index now throws the driver's duplicate-key error at `persist()`, as Postgres
  does. Before, `ON DUPLICATE KEY UPDATE` silently overwrote the other row. Use
  `uniquePreCheck: true` for a `UniqueConstraintError` instead.
- **`text()` columns are `LONGTEXT`.** They were `TEXT`, which holds 65,535 bytes (as few as 21,846 CJK
  characters): strict mode refused a longer value with "Data too long for column", and a non-strict
  session cut it silently. New tables and added columns are `longtext`; existing columns stay `TEXT`
  until altered (below). A `retypeField` from `text` to `json`/`scalar` no longer alters the column,
  because both are `longtext` now, so on an older table it leaves the column `TEXT`: alter it as below.
- **Tables are `COLLATE=utf8mb4_0900_bin`** (binary, NO PAD) instead of `utf8mb4_bin` (PAD SPACE). A
  trailing space is now significant in `=`, `IN`, `NOT IN`, `!=`, unique keys, `GROUP BY`, `ORDER BY`
  and the uuid key, as on every other engine: `eq("label", "blue")` no longer matches `"blue "`, and two
  records whose uuids differ only by a trailing space are two rows (before, the second write overwrote
  the first). Existing tables keep `utf8mb4_bin`, and so the old behaviour, until converted; a column
  `ADD COLUMN` adds to such a table takes the table's collation.
- **The uuid column is `varchar(255)`** (was `varchar(64)`), and so is the `name` key of
  `_object_repository_migrations`. A caller-chosen uuid of 65 to 255 characters is now stored; one over
  255 is still refused, on MySQL only. Existing tables keep `varchar(64)` until altered.
- **A unique index over a text-backed column enforces the whole value.** It was a `(255)` prefix index,
  which refused two different values sharing their first 255 characters. It is now keyed on the prefix,
  which lookups still use, and on `CAST(UNHEX(SHA2(col, 256)) AS BINARY(32))`, a functional key part.
  Columns sharing one index split InnoDB's 3072-byte key evenly: a unique key over three text columns
  gets 248-character prefixes, a plain index over four gets 192. A retype migration that rebuilds an
  index keeps its parts and adds the hash for the retyped column. Provisioning finds an existing unique
  index by name and keeps it, so an older table keeps its prefix-only index until it is rebuilt
  (below).
- **The upgrade, per table the library created.** One statement converts the collation, widens the uuid
  key and every `text()` column, and rebuilds each prefix-only unique index. Rows that differ only by
  trailing spaces could not have been written before, so the conversion finds no duplicates:

  ```sql
  ALTER TABLE `wp_posts`
    CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin,
    MODIFY COLUMN `uuid` varchar(255) COLLATE utf8mb4_0900_bin NOT NULL,
    MODIFY COLUMN `post_content` longtext COLLATE utf8mb4_0900_bin,          -- each text() column
    DROP INDEX `wp_posts_post_name`,                                          -- each unique index over text
    ADD UNIQUE INDEX `wp_posts_post_name`
      (`post_name`(255), (CAST(UNHEX(SHA2(`post_name`, 256)) AS BINARY(32))));
  ```

  A compound unique index keeps its columns in order, each text column with its prefix, followed by one
  hash part per text column: `(a(255), n, (CAST(UNHEX(SHA2(a, 256)) AS BINARY(32))))`. To list the
  tables and indexes that need this:

  ```sql
  SELECT table_name, column_name, column_type, collation_name FROM information_schema.columns
   WHERE table_schema = DATABASE()
     AND (data_type = 'text' OR collation_name = 'utf8mb4_bin'
          OR (column_name = 'uuid' AND character_maximum_length = 64));
  SELECT table_name, index_name, column_name, sub_part FROM information_schema.statistics
   WHERE table_schema = DATABASE() AND non_unique = 0 AND sub_part IS NOT NULL;
  ```

  `MODIFY` and `CONVERT` copy the table. Run them in a maintenance window, or with an online
  schema-change tool.
- **Migrations: `dropField`/`renameField` of a `text()` column covered by a unique index works.** MySQL
  refuses to drop or rename a column a functional key part reads, so on MySQL it is one `ALTER TABLE`
  that drops the indexes whose hash key part reads the column and, for a rename, re-adds them over the
  new name. A dropped column's unique index is dropped whole, as on Postgres, not narrowed to its other
  columns.
- **A migration that renames or retypes a column keyed by an expression rebuilds that index from its
  declaration.** Every part of a partial unique index is such an expression
  (`CASE WHEN <where> THEN <part> END`). A rename used to rebuild it from MySQL's catalog text, which
  broke the DDL on a quote in the predicate and silently changed a predicate with a backslash or
  non-ASCII literal; a retype from integer to text kept the old bigint key, so text values were refused
  and "1.0" collided with "1". The index is now built as provisioning builds it, from the model's
  declared index. A migration run by a `RepositoryManager` that doesn't declare the model rebuilds from
  the catalog as before when the expression is ASCII, and otherwise refuses, naming the index: define
  the model with its indexes first.
- **A crash at the moment provisioning checks for an index it found already built reports the crash.**
  MySQL has no `CREATE INDEX IF NOT EXISTS`, so provisioning reads "Duplicate key name" as "another run
  built it" after asking the catalog. When asking failed too (a lost connection), the duplicate error
  was reported; now the catalog query's own error is.
- **`div()` over integers is a double.** It was a DECIMAL with four more digits of scale, so a group key
  of `div(field("n"), 3)` was `0.3333` and a sum over it lost precision. It now equals the reference
  (`0.3333333333333333`), and so do `mod()`'s intermediate quotients.

### SQLite / D1

- **Unique violations throw `UniqueConstraintError`**, as does an insert-only conflict on the in-memory
  backend. Code that matched the driver's own `SQLITE_CONSTRAINT` error should catch
  `UniqueConstraintError` instead.
- **`patchWhere` returns the number of records the store changed**, not the number it matched first.
  On D1 the count comes from `meta.changes`.
- **`push`/`addToSet`/`pull` keep each element's JSON type.** Before, the native array op stored every
  object or array element of the result as a JSON string, and `true`/`false` as `1`/`0`; `addToSet`
  added a value given twice twice, `pull(null)` removed nothing, and `addToSet(1)` skipped a stored
  `true`. Records written that way read back with string elements; to find them, look for
  `json_each.type = 'text'` elements that parse as JSON objects in the affected `array()` fields, and
  rewrite them with a `set` of the parsed array.
- **`push`/`addToSet`/`pull` results are stored as JSON arrays.** Before, a patch with one of these ops
  wrote the array as a JSON *string*. Rows written that way by an earlier build stay strings until
  rewritten.
- **A boolean in a set-based write works.** `patch`, a conditional `patch`, `patchWhere` and `upsert`
  setting a `boolean()` field threw "Provided value cannot be bound to SQLite parameter N". They now
  store a JSON boolean, the same as `save()`. No data changes.
- **Native writes use `RETURNING` (SQLite 3.35+) and emit change events.** `patch`, `patchWhere` and
  `upsert` end with `RETURNING uuid, data` and emit a `saved` event per record written, with the record
  as stored, just as `persist()` does. Live queries re-run and other managers' caches refresh after
  these writes; listeners on `backend.changes(...)`, including transport fan-out, see the extra events.
  node:sqlite, current better-sqlite3 and D1 support `RETURNING`; a custom `SqliteDatabase` driver must
  run `all()` on an `UPDATE … RETURNING` or `INSERT … RETURNING` statement.
- **`select()` returns fields as stored.** A field the record doesn't hold is absent in the result (a
  `date()` read as 1970-01-01 before), and a `boolean()` is `true`/`false` (was 1/0). The query reads
  each matched record whole rather than only the selected fields: picking fields out in SQL was slower
  than reading the record on SQLite (it parses the JSON once per field). On D1 a `select()` transfers
  whole rows.
- **A date part over text reads it as `Number()` does.** `year(field("label"))`, `dateToString(...)` and
  the other date parts over text whose whole is not a number give null, as in the reference: SQLite used
  to read the numeric prefix, so "2020-01-01" was 2020 ms (1970). Text is trimmed of whitespace, empty
  text is 0, and text that is a JSON number with an optional leading "+" ("1700000000000", "1.7e12",
  "+5") counts; ".5", "5." and hex, which `Number()` also reads, give null on SQLite.
- **IN lists bind as one parameter.** An IN list compiles to `IN (SELECT value FROM json_each(?))` with
  one JSON parameter, and a filter across a to-many relation to one `EXISTS` over `json_each`. D1 caps
  one string value at 2 MB, which is about 50,000 uuids.
- **`SQLiteBackend.registerModel(model, indexes, fields)` records the field types.** Called without
  `fields` (direct backend use outside a `RepositoryManager`), `sum`/`avg`/`min`/`max` reduce in memory
  instead of in SQL, with the same result.

### Mongo

- **Writes wait for the model's index build, and fail while a unique index's build fails.** `persist`,
  `patch`, `patchWhere` and `upsert` on a model wait for the indexes `define()` started building, as the
  SQL backends wait for their table. A unique index whose build fails fails every write to that model
  with its cause, and the next write tries the build again. Causes include duplicates already stored
  under a declared unique index, or an index refused as described below. Before, such writes went
  through without the index. Run `await orm.ready()` against a copy of production before deploying. To
  find duplicates for a unique index over `(a, b)`:

  ```js
  db.<model>.aggregate([{ $group: { _id: { a: "$a", b: "$b" }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } }])
  ```

  A plain or TTL index whose definition changed under the same name (Mongo refuses to build it again)
  doesn't stop writes: it is reported to `onProvisionError` as a `ProvisionWarning` with the `dropIndex`
  to run, and the old index stays until you drop it. A changed `ttlSeconds` alone is applied in place
  (`collMod`), on a unique index too. A migration's `addIndex` that meets such a conflict still fails.
- **Unique indexes ignore a missing or null key, as SQL does.** Mongo indexed a missing field as `null`,
  so a second record leaving an optional unique field out was refused as a duplicate. A unique index is
  now built over the documents that hold a non-null value in every key field (a partial index's key
  filter, beside its own `where` when it has one).

  A unique index an earlier release built under the same name is kept as it is: a plain one with no
  filter, or one with `where` that has the bare `where` filter. Mongo refuses to rebuild it with the new
  filter (IndexKeySpecsConflict or IndexOptionsConflict), and the backend doesn't fail over that:
  `ready()` resolves, writes go on, and the index still enforces uniqueness. It is stricter than
  declared, though: a second record with a missing or null key (within the `where`) still collides
  there. Each start reports it through `onProvisionError` as a `ProvisionWarning`. To rebuild it as
  declared, run `db.<model>.dropIndex("<name>")` and restart (the model has no unique index between the
  drop and the restart), or a migration that drops and adds the index. A unique index of that name over
  other fields, or with any other filter, still makes `ready()` reject and fails the model's writes
  until you drop it.
- **A unique index can't meet an array.** Mongo enforces a unique index element by element (two records
  sharing any element collide), where every other store compares the whole array. A unique index over a
  declared `array()` field is refused: `ready()` rejects naming the field, and the model's writes fail
  with it. So is a key through a declared `array()` field (`items.k`, `xs.0`). A write that would put an
  array in any other field a unique index covers (an `embedded()`, a custom `scalar()`, an undeclared
  field) is refused too, from `persist`, `patch` (a `set` to an array, a `push`/`addToSet`) and
  `upsert`, including an array on the way along a dotted key (`doc.k` over `doc: [{ k: 1 }]`); and so is
  registering such an index when a stored document already holds an array there. A record a partial
  index's `where` leaves out may hold one. Keep the key in a `text()` field (the elements joined in a
  fixed order, say). The multikey index an earlier release built stays in the database and keeps
  refusing per element until you drop it: `db.<model>.dropIndex("<name>")`, or a migration
  `dropIndex`.
- **Partial indexes (`where`).** `where: isNotNull(x)` now builds; it never did. A predicate a partial
  index can't hold is refused by name: `neq`, `not`, `notInList`, `exists(x, false)`, `size`, text
  matches, `any`, value-expression comparisons. (The server refused these before too, but writes went on
  without the index.) `$in`, `$or` and nested `$and` in a partial filter need MongoDB 6.0 or later.
- **A partial index whose `where` has `inList(x, [null, …])` compiles to another
  `partialFilterExpression`** (`$type: "null"` in place of `null`). One an earlier release built is
  kept, and provisioning reports the conflict. For a unique index, writes to that model fail until you
  drop it; a plain index gets a `ProvisionWarning` and writes go on. Either way, drop it before
  deploying (`db.<model>.dropIndex("<name>")`) to get the new filter.
- **TTL indexes expire documents.** A `date()` is stored as epoch ms, which Mongo's TTL monitor never
  expires by, so the backend keeps a BSON date copy of each TTL field under the reserved top-level field
  `__ttl` and builds the TTL index over `__ttl.<field>`. query/get/select/aggregate and change events
  never return it; `raw()` returns stored documents as they are, `__ttl` included.
  - A TTL index an earlier release built over the epoch-ms field itself has the same name, so the new
    one can't be built: it is reported as a `ProvisionWarning` naming the
    `db.<model>.dropIndex("<name>")` to run, and writes go on (they used to fail). Documents don't
    expire by the new index until the old one is dropped and the model registered again (a restart).
  - Existing documents get the copy only when they are next written. To expire them on schedule, fill
    it in once (a migration `addIndex` with `ttlSeconds` does the same). **Documents older than
    `ttlSeconds` are deleted within about a minute of the fill-in, so check `ttlSeconds` first.**

    ```js
    db.<model>.updateMany({ <field>: { $type: ["double", "int", "long", "decimal"] } },
      [{ $set: { "__ttl.<field>": { $toDate: { $toLong: "$<field>" } } } }])
    ```

  - Every process that writes the model must run this release with the TTL index declared, or its
    writes leave the copy stale. Deletions by the TTL monitor are not announced on the change feed. A TTL
    index over several fields, or over a field not declared `date()`, is refused (it never expired
    anything).
  - **Removing or renaming a TTL index needs an explicit drop.** Registration never drops an index, so
    one taken out of `define()` (or left behind when its field is renamed) stays in the database and
    Mongo keeps deleting by it. Registration lists the collection's indexes: for a TTL index over
    `__ttl.<field>` the model no longer declares, every write keeps that copy in step, so it expires by
    the field's current value as it did while declared, and it is reported through `onProvisionError`
    as a `ProvisionWarning` naming the `db.<model>.dropIndex("<name>")` to run. `ready()` still resolves
    and writes go on. To stop expiring, drop it, or run a migration `dropIndex`, which also removes the
    `__ttl.<field>` copies. A migration `renameField` clears the old field's copy as it moves each
    value. This needs the driver's `Collection.listIndexes` (the real driver has it).
- **A persist of several records is all or nothing.** On a replica set or a sharded cluster (Atlas
  included) it runs as one multi-document transaction; this needs the driver's `Db`, whose `client`
  starts the session, and transaction limits apply (the 60 s `transactionLifetimeLimitSeconds`).
  `new MongoBackend(db, identity, { transactions: false })` turns it off. On a standalone server the
  backend reads the touched documents first and, when a write fails, puts back what the persist wrote
  before rethrowing: one extra read per collection for each persist of more than one record, not
  isolated, not crash-safe (a process that dies between a failed write and its undo leaves the writes
  that landed in place), and a concurrent write to the same records can be overwritten by the undo. A
  failed undo throws the new `MongoRestoreError` (exported from `object-repository/mongo`), with
  `cause` and `restoreError`.
- **Native writes emit change events and make more round trips.** `patch`, `patchWhere`, a conditional
  patch and `upsert` emit a `saved` event per record written, with the record as stored. `patch` reads
  the document back after writing. `patchWhere` reads the matching keys first, then updates only those
  keys, 10,000 at a time, and reads them back; a document that starts matching the filter between the
  read and the update is not changed, as if the patch had run first, and a `patchWhere` that matches
  nothing sends no update. `upsert` reads the key it would update before writing, and reads the result
  back. A migration's `dropField` is still one `updateMany`, with no events.
- **Date parts read a value as `Number()` does, and work near the epoch.** `year`/`month`/`dayOfMonth`/
  `dayOfWeek`/`hour`/…/`dateToString` used `$toLong`, which failed the whole aggregate, `$expr` filter
  or computed patch over one document holding text such as an ISO date, and `$toDate` failed
  ("Unsupported conversion from int to date") if one record held a date between
  1969-12-07T03:28:36.352Z and 1970-01-25T20:31:23.647Z. They now convert through a double with
  `$convert` and `onError: null`, trimming text and reading empty text as 0 first, as the reference
  reads the value with `Number()`, then to a long before `$toDate`; a value `Number()` can't read gives
  null. A MongoDB-compatible service must support `$convert`. A compiled-pipeline pin that matched
  `{ $toLong: ... }` now sees
  `{ $convert: { input: { $convert: { input, to: "double", ... } }, to: "long", ... } }`.
- **Under `objectIdIdentity`, value expressions read the key and reference fields as ids.**
  `field("uuid")` reads `_id`, and the key and the mapped reference fields read as their hex strings, so
  `eq(field("owner"), id)`, a group key or a computed patch over them gives the reference's answer; they
  read a missing `uuid` field and an `ObjectId` before. A computed patch that writes an id into a
  reference field stores it as an `ObjectId`, as a plain write does.
- **A custom `MongoIdentity` gives its mapping as aggregation expressions for value expressions.** Its
  `encode`/`decode` are JavaScript, which the server can't run, so a value expression over the key or a
  reference field read the stored form. Add `expressions: { read(stored), write(id) }` (aggregation
  expressions; `objectIdIdentity` has them). Without them, such a value expression or a computed write
  into a reference field now throws, naming the field; filters on the fields directly work as before.
  An identity whose `encode`/`decode` keep the id as it is needs none.
- **Small parity fixes.** A patch that mixes a computed `set(expr)` with `push`, `addToSet` or `pull`
  applies the array ops (they were silently dropped). They join the same single pipeline update, over
  the pre-update array as the reference reads it: a missing or non-array value counts as `[]`.
  `inList(x, [null])` matches an explicit null only and `notInList(x, [null])` keeps absent fields, as
  `eq`/`neq(null)` do. A value-expression field path with a `$`-prefixed segment (`field("$ROOT")`) is
  refused with "Invalid field name", as a filter property is, instead of reading an aggregation
  variable.
- **`sum`/`avg`/`min`/`max` see only numbers.** Each accumulator is wrapped in a `$type` guard (MongoDB
  3.4+); `$min`/`$max` no longer return a string.

### IndexedDB

- **IndexedDB upgrades for a missing index.** It compares declared indexes, not just object stores,
  with what the database has. A database where an index was declared after the store was created gets
  a version upgrade on the next open to build it. If that index is `unique` and the data already has
  duplicates, the upgrade fails. A tab still running an older build, which doesn't close on
  `versionchange`, blocks the upgrade (`SchemaUpgradeBlockedError`) until it is closed.
- **A unique index holds for a value IndexedDB can't key.** IndexedDB leaves a record out of an index
  when its value isn't a valid IndexedDB key — a boolean, or an array holding a boolean, null or object,
  or an `embedded()` object — so a `unique` index over such a field accepted duplicates. Such a key is
  now checked in the write transaction (as a partial unique index's already was) and a duplicate throws
  `UniqueConstraintError`. Existing duplicates stay; find them with a `groupBy` over the field.
- **A partial unique index is rebuilt non-unique on the next open** and checked inside each write
  transaction. Nothing to run. That check reads a dotted key (`"billing.customerId"`) along its path; a
  database written by a release whose check skipped such keys may hold duplicates, which you find and
  fix by hand (see [Unique indexes](#unique-indexes)).
- **Filters that used to throw `DataError` scan instead.** That covers `eq`, ranges, `between` and
  `count()` on an indexed field when the comparand isn't an IndexedDB key (a boolean, null or object),
  and `between` with its ends reversed. IndexedDB never puts a record with a boolean value into an
  index, so `boolean({ index: true })` can't speed up a query there; declaring it is now harmless.
- **A string bound with a code unit at or above U+D800 scans.** IndexedDB orders index keys by UTF-16
  code unit; the reference now orders by code point, and the two disagree only above U+D800, so such a
  bound takes no index range.

### pg-mem (tests)

- Relation filters, dotted-path filters and `mod()` run on pg-mem instead of failing to parse, or
  failing with `trunc(float) does not exist`. A partial unique index there is an expression index
  (`CASE WHEN … END` key parts), because pg-mem answers queries from a real partial index wrongly.
  Defects that remain, in pg-mem only: its jsonb equality treats `0`, `false`, `""` and `null` as
  equal, so a JSON-path `eq`/`inList` on one of those values also matches the others; it computes
  `bigint - double precision` with the operands swapped (a `sub()`, or a `mod()` mixing `integer()` and
  `float()` operands); it orders strings by UTF-16 code unit; and
  `col IS NOT NULL AND (col IS NULL OR col NOT IN (…))` on an indexed column returns nothing.

### Custom backends and dialects

- **`SqlBackend.transaction()` leaves the outer queue alone.** Writes queued on the backend itself,
  before the transaction or while it runs, are no longer folded into it (and committed or rolled back
  with it): they wait for their own `persist()`. Write through the backend `fn` receives.
- **`Backend.takePending()` / `restorePending()`** (optional): move the queued writes off the queue and
  back, as they are. The in-memory, SQLite/D1, IndexedDB, Mongo, SQL, Remote and Sync backends
  implement them, and `HooksBackend`, `PolicyBackend`, `ObservabilityBackend` and `multiWriteBackend`
  forward them. A custom batching backend should implement them, or a transaction's commit flushes
  other callers' queued writes with its own.
- **`multiWriteBackend` claims every store's queue when `persist()` starts.** A write queued while the
  primary flushes waits for the next persist instead of reaching the secondaries first; if the primary
  refuses the batch, the secondaries' copies of it are dropped too (they used to stay queued and reach
  the secondaries on the next persist).
- **`Capabilities.sharedStore`** (optional): other processes write to this store and `changes()`
  doesn't report their writes. The repositories then read `get()`/`list()` through to it (see
  [Transactions and the identity map](#transactions-and-the-identity-map)). `SqlBackend` and
  `MongoBackend` set it; a decorator forwards its inner backend's capabilities as before.
- **`transaction()`, `migrate()` and `rollback()` (and `runMigrations` / `rollbackMigrations`) throw on
  a backend with no interactive `transaction()` that lacks `discardPending()`.** Implement it to drop
  the queued writes, and forward it through any decorator. `changes()` must report every write the
  backend itself commits: a no-op feed leaves the Repository's caches stale after its own writes.
  `SyncBackend` now has `discardPending()`.
- **`UpsertingBackend`: `setOnInsert` carries the whole inserted record** (uuid, seeded fields,
  defaults, null/[] relations) and never repeats a field of `set`. Insert `{ ...setOnInsert, ...set }`.
- **A native write emits a `saved` event per record it wrote** (`PatchingBackend.patch`, `patchMany`,
  `UpsertingBackend.upsert`), carrying the record as stored.
- **Unique-key toolkit (root export).** New `uniqueKeySpecs()`, which returns each key with its
  predicate, plus `uniqueScope()`, `inUniqueScope()` and the type `UniqueKeySpec`. `uniqueKey()` and
  `sameBatchConflict()` accept a spec as well as a bare field list. `uniqueKeySets()` is deprecated: a
  backend built on it still enforces a partial index on every record, so switch to `uniqueKeySpecs`.
- **`SqlDialect`.** `createIndex(model, name, keys, unique, columnTypes?, where?, keyed?)`: `keys` is
  `IndexKey[]` (a column name, or `{ column, path }` for a JSON key part), and `where` (the predicate
  with literals inlined) and `keyed` make it a partial index. New members: `maxIdentifierLength`,
  `jsonKey`, optional `anyOf` and `collation`. A custom dialect built as `{ ...postgresDialect, … }`
  inherits `collation`; on pg-mem only, the backend builds ALTERs, migrations and long-IN-list reads
  from that custom dialect with `COLLATE "C"` removed from its column types and no `anyOf` (it used to
  swap in the stock collation-free dialect, which lost the overrides). `truncate(sql)` keeps its
  signature. `lowerToSql` takes an optional fifth parameter, `keyedPartial`; `compileAggregate` takes
  the column types.
- **Mongo.** `MongoDatabase` gains optional `client` and `command`, and `MongoCollection.bulkWrite` an
  optional `options` argument; a custom wrapper should pass `options.session` through.
  `MongoBackend.registerModel` takes the model's `FieldSpec[]` as a third argument.

### New, opt-in

- `repo.create()` / `queueCreate()` with `onConflict`, conditional `patch(uuid, spec, { where })`,
  `SqliteBackendOptions.ensureSchema`, `RepositoryManager({ onProvisionError })` / `orm.ready()`, and
  `DurableObjectSocketHost` (see the README and `docs/durable-object-host.md`).
- `RepositoryManager({ schema })`, `orm.migrate()`, `orm.plan()` / `formatPlan()`, `orm.rollback()`,
  `orm.refreshSchemaState()`, and compatibility windows on properties (`deprecatedSince`, `mirrors`).
- The portable operation set: `createModel`, `dropModel`, `addField`, `dropField`, `renameField`,
  `copyField` (with `overwrite` and `fromType`), `retypeField`, `addIndex`, `dropIndex`, `transform`,
  `sql`.
- `interruptedPage: "reapply" | "skip"` and `MigrationInterruptedError`, for a store that can't commit
  a page with its progress marker.
- On the wire, the `migrationState` method (applied migrations, stripped down to their renames and
  drops) for clients behind `RemoteBackend`.
- The types `Comparand`, `GroupKey` and `GroupedRow`. `MongoBackendOptions.transactions` and
  `MongoRestoreError` are under [Mongo](#mongo); the unique-key toolkit and
  `SyncBackend.discardPending()` under [Custom backends and dialects](#custom-backends-and-dialects).
- Optional backend capabilities, for custom backends only:
  - `MigrationLoweringBackend` (`lowerMigrationOp`, `lowerMigrationOpRecorded`, `previewMigrationOps`)
  - `LeasingBackend`
  - `ModelProbingBackend` (`hasModel`)
  - `JournalSourceBackend`
  - `SchemaAwareBackend.columnar` and `registeredIndexes`
  - `Capabilities.transactionalDdl`
