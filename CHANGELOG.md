# Changelog

## 3.0.0 - unreleased

A major release: some changes break existing code, and nothing 2.x deprecated or stored is carried
over. What an application changes is in [docs/UPGRADING.md](docs/UPGRADING.md); design choices are in
[docs/DECISIONS.md](docs/DECISIONS.md).

### Security

What a client of a server could do in earlier versions, closed in this one. 3.0.0-rc.9 stands for the release
candidates here: earlier ones weren't tried one by one. Upgrade servers first; what one has to change is in
[docs/UPGRADING.md](docs/UPGRADING.md#servers).

- Any client of a `BackendAdapter` over a SQL store could run SQL of its own, and so read every table of the
  database, whatever `expose` and the access policy said (2.0.0 and every release candidate up to rc.9).
- On MySQL, a client could read records that its `read` rule keeps from it, another tenant's say
  (3.0.0-rc.9).
- A client could read, or guess at, a field that `AccessPolicy.hide` hides from it (3.0.0-rc.9). A request is
  rebuilt from the keys its type has before the adapter, the policy or the store looks at it, and one that
  can't be is `INVALID_REQUEST`.
- On SQL stores, a client could probe a model it may not read (3.0.0-rc.9). `BackendAdapter` and
  `PolicyBackend` refuse a filter that names another model.
- On Postgres, MySQL and Mongo, a client could tell what is in records its read rule leaves out by whether its
  query failed (3.0.0-rc.9). A computation out of range no longer fails a query over records that its other
  conditions, or the rule, leave out, also where the rule can't run in the database (a case-insensitive match,
  a comparison with a boolean).
- With field-level sync, a former owner could go on writing a record handed to someone else, and the new owner
  missed edits (3.0.0-rc.9). The policy judges the merged record instead of the log's latest change.
- A user moved out of a tenant, or left with a role less, could go on receiving that tenant's changes after a
  reconnect (3.0.0-rc.9). A dropped change feed is resumed only in an equal context; any other starts over.
- `DurableObjectSocketHost.publish()` sent clients the fields a policy hides from them, and events of models the
  adapter doesn't expose (3.0.0-rc.9).
- Whoever `context` lets in could end the server process with one small request (over HTTP on 2.0.0, over HTTP,
  WebSocket and streams on 3.0.0-rc.9), or keep a Durable Object from starting (3.0.0-rc.9). An answer that
  can't be written is an error to its client, and goes to `onError`; a request nested deeper than 1,000 levels
  is refused (`INVALID_REQUEST`), and so is a result over `maxResultBytes` (`TOO_MANY_ROWS`).
- A client could fill the server's memory with little traffic, in part before `context` had let it in (2.0.0 and
  3.0.0-rc.9). What a connection may have under way, unread or waiting is bounded now, a body costs its size
  however it is sent, a refused connection keeps nothing, and so little is kept for dropped feeds that they
  can't add up.
- A web page of another origin could write, and run commands, as a user signed in by a cookie, and over a
  WebSocket read as well (2.0.0 and 3.0.0-rc.9). `POST /rpc` takes a JSON content type alone (415 otherwise; the
  library's clients always sent it), and a WebSocket that brings a cookie from another origin is refused unless
  `allowedOrigins` names it.
- Any web page could send requests to an `attachStreamServer` that listens on a TCP port its visitor's browser
  reaches (3.0.0-rc.9). The server closes on an HTTP request.
- A client could store a record that made filters on its model fail for everyone, on Postgres, MySQL and
  SQLite (3.0.0-rc.9). A server refuses U+0000 in a field the model doesn't declare, as in one it does, and a
  value nested deeper than 500 levels (`VALIDATION_FAILED`).
- A command's guard or input check passed on the text of any error, a driver's with its table names and hosts too
  (2.0.0 and 3.0.0-rc.9). That goes to `onError` now; a `CommandError` and a plain `new Error("...")` still
  reach the client.
- With a save or removal in flight, a client could undo what someone else had just set on the record: a lock, a hidden
  flag, a new owner (3.0.0-rc.9; 2.0.0 never looked at the stored record). A write under an access policy is held to
  the record as the store has it when it is written, on every built-in store; so is a pushed change with sync, also
  where another process or a `merge` hook changed the record in between. `write` is asked about what a save of some
  fields makes of the stored record, too. A backend of your own needs `queueCheck` for it (`CheckingBackend`).
- A client's request stored, was answered with, or lost what the server's own code or another request had queued on the
  same store (2.0.0 and 3.0.0-rc.9). It carries its own writes alone now, also where a rule or a hook refuses it
  half-way, and its answer names no record a hook wrote along that the client may not read.
- With field-level sync, any user could read what another's removed record had held, and take it over, by writing to
  its uuid (3.0.0-rc.9). A removed record stays its owner's: nobody else can bring it back, leave an edit waiting for
  its return, or remove it once more. A removal of a uuid the server has never seen holds back only the user it came
  from.
- With sync, a client that named no base got round the `stamp` hook, and could write what only the server sets
  (3.0.0-rc.9). The hook runs for every saved change now.
- While a field was being renamed, sync served and took a hidden field under its old name (3.0.0-rc.9).
- A save that named a record by another spelling of its uuid (an ObjectId in capitals, a Postgres uuid without dashes)
  could erase the fields hidden from the caller (3.0.0-rc.9). It keeps them.
- An access rule that was `async` by mistake let every write through, and a `read` that forgot its `return` every
  record (3.0.0-rc.9). Such an answer is an error now, told to `onError`.
- With `models: null` and no `expose`, a client could read the database's own catalog, and on SQLite a model under
  another spelling of its name, past a policy that goes by the name (3.0.0-rc.9). Both are refused. Set `expose` all
  the same: any other table can still be named.
- Every client was told the names of all models and fields in the server's migrations (3.0.0-rc.9). It hears of those
  it can reach and see.
- A small request could hold the server up for seconds or minutes, or take its memory: a crafted `decimal()` or
  `bigint()` value, nested text functions and arithmetic, groups, sorts and joins over long texts, search terms of odd
  characters, many changes of one record in a push, thousands of group keys, a long text to look for in a long one, a
  persist of very many records (3.0.0-rc.9; the arithmetic on 2.0.0 too). These cost what their size suggests now, and an
  expression that can make a text more than 100 times as long is refused
  (`INVALID_REQUEST`).
- A server that hands values of a request to `patch()` itself: a plain object shaped like an operation was carried out
  as one, so a user could copy a hidden field into a visible one (2.0.0 and 3.0.0-rc.9), and a key like
  `prefs.__proto__.isAdmin` wrote into every object of the process (3.0.0-rc.9). Operations come from their builders
  alone now, and such a key is refused.
- A sync server a device doesn't trust could write into the device's outbox and sync state, or have its later edits
  lose to everybody else's by a version from the far future (3.0.0-rc.9).
- While a field was being renamed, a client could read the old field of a hidden one, and keep reading and writing a record
  that an older build had handed to somebody else, where the server's `RepositoryManager` was defined over the store and
  the `PolicyBackend` served clients alone (3.0.0-rc.9).
- A command that saved through a manager of its own over a `PolicyBackend` and then refused had what it saved stored by the
  next `persist()` of anybody, though its client was told of the refusal (3.0.0-rc.9). Its writes are its own now, and go
  with it. Nor does a command the rules refuse fail another user's, or a job, that persists at the same moment.
- `AccessPolicy.hide` with a path into a field (`"profile.phone"`) hid nothing (3.0.0-rc.9). It is an error now, told to
  `onError`: name the whole field.
- The change feed copied a record for each reader from whom something is hidden, and the server kept every manager that a
  command made, with all it had read: some hundred feeds, or some thousand commands, could stop it (3.0.0-rc.9).
- A record inside another one (a relation with `storage: "embed"`) took the place of the record whose uuid it carried, in
  the process that read it (2.0.0 and 3.0.0-rc.9). A user who may write the outer record could so give one of another
  model other values, for the server's own code too.
- A value that a client had stored under a name before the model declared it failed every query that came to the record,
  or was shown again after the field had been cleared (3.0.0-rc.9). So did an object with a `toString` of its own in a
  sort or an expression, a text longer than MySQL's `sort_buffer_size`, or a number whose product no double holds.
- On Postgres and MySQL, a pooled connection whose rollback had timed out went back to the pool with its transaction
  open, and the writes of whoever got it next were answered and lost (3.0.0-rc.9). It is closed.
- With sync, one user could fail or hold up everybody's (3.0.0-rc.9): by versions, node ids and uuids that databases keep or
  sort otherwise than clients, or that are too long for a key; by many small changes of one large record; by a record that
  makes a `read` rule throw, or that other devices' stores can't take. A `merge` hook was given bases its user may not
  see, and a pushed `baseRecord` reached other readers with what is hidden from them.
- An `attachWebSocketServer` without a `context`, on a developer's own machine say, served every web page its user opened
  (3.0.0-rc.9). It refuses pages of another host now, unless `allowedOrigins` names them.
- An `async` `onError`, `onOperation`, `onSlowQuery` or `onScan` that failed ended the process (3.0.0-rc.9).
- For servers that hand values of a request to a repository themselves (2.0.0 and 3.0.0-rc.9): a uuid that is no text named
  a record (`remove({ uuid: ["a"] })`, on Mongo `patch({ $ne: "" }, …)`); a uuid in a patch, or in an `upsert()` that found
  nothing, wrote over the record that has it; a `__proto__` in a JSON body gave `create()` fields it doesn't list; a list
  or a number for a Mongo filter matched every record. All are refused now, or ignored.
  [deployment.md](docs/deployment.md) says what such a handler has to check itself.
- An access rule that compares with something the context doesn't hold (`eq("owner", ctx.identity?.id)` for somebody who
  isn't signed in) gave out the records without a value in that field (3.0.0-rc.9). It matches nothing now.
- Two samples in the docs left a server open, so look at what you copied. With README's, anyone could store
  records without an owner (2.0.0 and 3.0.0-rc.9): its write rule refuses a caller without an identity now, and
  it passes a `context`. With the Durable Object's, anyone who reached the object could publish events to every
  client (3.0.0-rc.9): it publishes through a method of the object, not a path of `fetch`.

### Added

- `SyncBackend`'s `onIgnored`: called where the server took an edit but for fields that are hidden from its user by now and that the
  user had changed. The push's answer names them (`SyncPushResult.ignored`).
- Options for servers: `allowedOrigins` (`attachWebSocketServer`, `DurableObjectSocketHost`), `maxResultBytes`
  (`BackendAdapter`, 64 MiB), `maxConcurrentRequests` (32 of a WebSocket's or stream's requests run at a time),
  `maxFeedBacklogBytes` (every host, 16 MiB: a client further behind on the change feed is disconnected), and
  `feedResume.maxBytes` and `feedResume.maxDropped`. See [docs/deployment.md](docs/deployment.md). For adapters
  of one's own, optional: `TransportAdapter.published(event, ctx)` and `report(error, request, ctx)`.
- `orm.transaction(fn, { retries })` runs the callback again, in a new transaction, when it was lost to a concurrent one: a
  `TransactionConflictError`, or a deadlock, a serialization failure or a `PatchContentionError` on Postgres or MySQL. 0 unless
  told, for the callback runs again with all it does. The pause before it grows each time.
- `tx.transaction(fn)`: a transaction inside `tx`, also where there is no `AsyncLocalStorage` (a browser).
- `SyncBackend` takes checks (`queueCheck`) where its local store does, so a transaction or a `PolicyBackend` over it can't be
  passed by between its read and its write. (By a second tab that syncs at that moment it can:
  [docs/sync.md](docs/sync.md#guarantees--limits).)
- `patch(…, { returning: true })` over a `SyncBackend`, which refused it.
- `RepositoryManager.dispose()`: for a manager made for one request or job outside a client's command, so that the backend
  forgets it.
- `reconcile()` rejects with the code `NOT_STORED`, once a session, where the device's store can't take a record of the
  server's. Everything else is synced; before, nothing was from then on.
- Vector search on every engine: a `vector({ dimensions })` property and
  `nearest(field, vector, { limit, metric })`, under the collection's filter and read rules. Postgres with
  pgvector searches in the database, through HNSW with a declared `vector` index
  (`VectorSearchingBackend`); elsewhere matching records are compared in the application, up to `maxScan`
  (`ScanLimitError`). See [docs/VECTOR_SEARCH.md](docs/VECTOR_SEARCH.md).
- `portable` indexes, opt-in: a `vector` index with `portable: "compact"` stores a small copy of each
  vector, and a `text` index with `portable: true` each record's words, which `nearest` and `search` go
  through on engines without a search of their own. Written with the field they are taken from; a
  migration's `addIndex` fills them for stored records (`fillIndex`).
- `mergeRanked([textHits, vectorHits], { limit })` merges ranked lists of one repository by reciprocal rank,
  and `search(query, { fields, index, match: "any" })` finds records holding any word or phrase of the
  query, best first, for a question typed in full: natively on Postgres, SQLite and Mongo, elsewhere through
  the word lists or the text, a rare word weighing more than a common one. `textSearch(fields, query, {
  match: "any" })` is the filter.
- A `vector()` is a native `vector(n)` column on Postgres where pgvector is there when the column is added,
  so an exact search compares numbers instead of parsing text (10,000 rows of 1,536 dimensions: 0.09 s
  instead of 2.8 s). Everything still reads and writes it as the text `[0.1,0.2]`; an existing text column
  goes on working. In a migration its type is `"vector(1536)"`.
- `nearest()` through a `RemoteBackend` is one request, and so is `search(query, { index })` where the
  server's store has a text search: the server searches under the caller's read rules and answers with the
  hits (wire methods `vectorSearch` and `textSearch`, listed in the handshake). `BackendAdapter`'s `maxScan`
  bounds what such a search reads there; `ScanLimitError` crosses the wire.
- `m.fillIndex(model, index)` computes what a `portable` index keeps, after an `sql()` step. `addIndex` with
  `portable` also creates those fields, so it works with `ensureSchema: false`; there a migration's
  `addIndex` and `createModel` build text and vector indexes (GIN, HNSW, FTS5) too.
- Sync's handshake lists the optional parts of the protocol each end understands (`features`), and passes
  over those it doesn't know, so later versions can add to it.
- `BackendSyncTarget.compact({ keepRemovalsMs })` drops removals older than that. A client that last pulled
  before them is told to start over (`SyncPullResult.reset`): it pulls from the beginning and drops what the
  server no longer has, but none of its unpushed edits. Clients up to 3.0.0-rc.9 don't know the answer and
  keep such records.
- `SyncBackendOptions.onUniqueConflict`: hear of a change from the server that a unique index of this
  replica refuses, with the uuids of both records.
- For backends, decorators and sync targets of one's own, all optional: `Backend.resave()`, a condition on
  `Backend.remove()` (`where`, `unmet`, `RemovalConditionError`), `queueRewrite` (`RewritingBackend`: a
  queued write computed from the record as it stands when it is written), `queueCheck` (`CheckingBackend`: a look at
  a stored record before the flush writes, which can take it back), `patchInTurn` (`SerialPatchingBackend`: patches made
  one after the other, over a `SyncBackend`), `registeredAs`, `textMatchesAny`
  (`TextSearchingBackend`: `textSearch` heeds `match`), `SyncTarget.standing()` and `SyncPullOptions.merged`.
- `migrate(migrations, { settleContracts: ["0001_drop_nick"] })` gives up a contract an earlier run left
  owed: it is recorded as done and never run. `plan()` warns when a release would drop a field or model the
  build still declares (`SCHEMA_STILL_DECLARED`), and of a contract a later migration has overtaken
  (`CONTRACT_OVERTAKEN`).
- `onProvisionError` hears of a SQL column that holds less than its field (`decimal(16,4)` over a
  `numeric(12,2)` column), and of an index in the database that isn't the one declared, each with the
  migration to write.
- `SyncBackendOptions.requestTimeoutMs` (default a minute): a request to the server that isn't answered in
  time fails its `reconcile()` with `TIMEOUT` instead of holding up the later ones. `onRejected` is handed
  the refused record as it was on the device (`local`).
- For sync targets of one's own, optional: `SyncTarget.atomic(ctx)` and `push`'s third argument
  (`SyncPushOptions.part`, and `judge` with `SyncTarget.judges`: an access policy asked where the changes are stored).
- `pnpm bench` times `nearest()` and `search()` through an index.
- `PolicyBackend` passes `search(query, { index })` on to the engine's own full-text search with the read
  rule in the query, and refuses a search through a hidden field. On SQLite, whose scores depend on the
  whole table, a read rule still means the portable search.
- A projected read on SQL selects only the columns it needs.
- Sync without overwritten edits: a `SyncBackend` with `based: true` names each pushed change's base (the
  server version it was made from, `SyncChange.base`), and a `BackendSyncTarget` with `compareAndSet: true`
  takes it only while the record still stands there. It merges it with what it missed (`merge`, answered as
  `SyncPushResult.merged`) or refuses it as `STALE_BASE`; the refused edit stays on its client, held from
  pulls, and `onConflict` hears of it. See [docs/sync.md](docs/sync.md).
  Such a target can `stamp` what only the server sets, commit a table kept from the log with it
  (`beforeCommit`), split the log into `partition`s, answers a first pull with each record's current
  change, and stays compare-and-set across hubs in several processes over one store. Its `merge` hook is told
  where the record was removed and made anew since the edit's base (`removed`).
  `atomic` pushes are all or nothing, and `history(model, uuid)` reads a record's logged changes.
  Edits made while a push or pull is under way, answers that get lost, and reconciles started at once
  neither overwrite an unseen edit nor conflict with the client's own.
- A command refusal carries data: `new CommandError(code, message, details)` sends `details` (JSON) in
  the wire error, and the client's `CommandError` has them (`error.details`), so a refused save can name
  its conflicts without a second call.
- `HttpTransport` no longer makes an HTML error page (a gateway's or CDN's) the error's message: without a
  status text, `HTTP <status>` names it; a short plain-text body still does.
- On SQL, `join` runs as one `JOIN` statement (each side numbered by its own order) and `recurse` as one
  `WITH RECURSIVE` statement, instead of a read per side or level (`JoiningBackend`, `RecursingBackend`;
  not offered through a `PolicyBackend`, so read rules still apply).
- SQLite and D1: a `text` index is an FTS5 table kept in step by triggers, which `search(query, { index })`
  reads through (whole words, case and accents folded, `bm25` ranking).
- `search(query, { fields, index })` searches a declared `text` index with the engine's own full-text
  search: `tsvector @@ websearch_to_tsquery` over a GIN index on Postgres, `$text` on Mongo, ranked by
  the engine's score, under the collection's filter. A text index takes a `language` (stemming, stop
  words). Elsewhere it is the portable search (`TextSearchingBackend`).
- An uncorrelated `existsIn` / `notExistsIn` over two columns runs as `EXISTS (…)` inside the list's or
  count's statement on Postgres, MySQL and SQLite, instead of reading the other model and sending an
  `IN` list. A backend offers it with `compilesRelated` (`RelatedPushdownBackend`); `PolicyBackend`
  doesn't, so behind a read rule the other model is still read through the rule.
- `pnpm bench` times sync too: push, pull and a round trip of edits, each engine as the server's store.
- [docs/backends.md](docs/backends.md): a guide per backend (driver, options, provisioning, limits).
  `pnpm bench` times the common operations on each engine it can reach, locally.
- `join(other, { thisField: otherField }, { left })` returns `[record, other]` pairs (`null` on the
  right of an unmatched record with `left: true`); `recurse({ uuid: "parent" }, { maxDepth, where })`
  walks a tree or thread breadth first with each record's depth, cycle-safe; `search(query, { fields,
  limit })` and `textSearch(fields, query)` are a search box (words, `"phrases"`, `-exclusions`, folded)
  ranked by `textScore`. Each reads through the repositories, on every engine and over the wire.
- `exists`, `size` and `contains` of a scalar push down on Postgres, MySQL and SQLite (JSON path tests
  on the stored JSON text), instead of running in memory over the narrowed rows. Partial unique
  indexes still refuse them in their `where`.
- A client's own migrations reach its sync outbox: `orm.migrate` over a `SyncBackend` does to the changes
  still queued for push what each phase does to the stored records, retypes, fills and transforms
  included. `MigrationObservingBackend.migrationApplied(ops)` is the hook.
- `BackendSyncTarget` runs in several processes over one store: sequence numbers come from a sequence
  in the store, and a pull cursor asks again for the numbers below it another process hadn't committed
  yet (`gapTimeoutMs`). `compact()` removes the changes later whole-record changes make obsolete.
- Change-feed resume: a `BackendAdapter` keeps a dropped subscriber's session for a while
  (`feedResume`, default 30 s and the last 500 events or 4 MiB), and a reconnect that names the last event it got
  (`Last-Event-ID` over SSE, `resume` over a WebSocket, both sent by the library's transports) receives
  what it missed, through its own read policy, without `onReconnect`. Every event carries its id; a
  WebSocket `subscribe` is answered with `{ type: "subscribed", resumed }`.
- `fold(value)` and `{ fold: true }` on `includesText`/`startsWith`/`endsWith`: Unicode- and
  accent-insensitive matching (NFKD, combining marks dropped, lowercased), on every engine. It runs in
  memory over the rows the rest of the filter narrows to in the store. Mongo now answers a condition
  it can't compute that way too, instead of failing.
- Text aggregates: `minText`/`maxText` (the least and greatest text in code-point order, or `null`) and
  `collect` (a group's distinct text, number and boolean values, in a fixed order), on every engine.
- `topPerGroup(n, { partitionBy })`: the first `n` records of each group in the collection's order,
  cut in the store on SQL (`ROW_NUMBER()` under a filter).
- String functions in value expressions: `strLen`, `substr(value, start, count?)` and
  `replaceAll(value, find, replacement)`, counting and cutting in code points and matching exactly, on
  every engine. They push down on SQLite, Postgres, MySQL and Mongo over a text value. `md5(value)`
  hashes text's UTF-8 bytes (pushed down on Postgres and MySQL).
- [docs/STABILITY.md](docs/STABILITY.md): what 3.x releases may change, and how a public name is
  deprecated. `api-report.md` lists every entry point's exports with their signatures; a test fails
  when the code no longer matches it (`pnpm api:report` rewrites it).
- `createFetchHandler(adapter)`: the HTTP server as a WHATWG `(Request) => Promise<Response>` handler,
  for Cloudflare Workers, Deno and Bun. Same protocol and options as `createRequestListener`.
- SQLite/D1: `convertBlobTables`, `sqliteColumnsSql()` and `sqliteLibraryModels` to convert an earlier
  database to columns; `maxParams` (D1's 100-parameter cap is the `D1Backend` default).
- `orm.layouts()`: every defined model's stored fields and indexes.
- Value functions `lower`, `upper` (ASCII case folding) and `toNumber`, `toInt` (strict text-to-number
  casts), on every engine; pushed down where the engine computes the same result.
- `bigint()`: signed 64-bit integers as JS `bigint`s, stored natively (`BIGINT` on Postgres/MySQL,
  `INTEGER` on SQLite, `NumberLong` on Mongo) and exact in filters, sorts, unique keys, keyset paging,
  `inc`/`mul` and `sum`/`min`/`max` (typed `bigint`). IndexedDB and the in-memory store keep a key that
  sorts in numeric order. `integer` → `bigint` is a widening retype.
- Correlated `existsIn`: the other model's filter can compare its fields with this record's, `outer(path)` —
  `existsIn("reads", { id: "topicId" }, compare(field("lastRead"), "<", outer("highest")))`. The
  conditions that don't read `outer` narrow the other model's rows; each row's values go into the ones
  that do, under a match of the key (`or` over the rows; `not(or(…))` for `notExistsIn`).
- `relatedCount(model, { on, where })`, `relatedSum`/`relatedMin`/`relatedMax(model, value, { on, where })`:
  another model's aggregate per record, to sort or filter by. The repository reduces it per key (through
  that model's repository) and replaces it with a `switch` over this field, so sorting and offset paging
  stay in the store. Keyset `page()` over one is refused (the cursor would move as the other model does).
- `groupBy`/`groupByExpr`/`groupByMany` take `{ having }`: a filter over the aggregates by name and the
  group's `key`.
- Semi- and anti-joins: `existsIn(model, { thisField: otherField }, where?)` and `notExistsIn(…)` filters —
  records for which some (no) record of another model matches `where` and holds this record's value (an
  array field by element). The repository runs the inner query through that model's repository, so its
  soft-delete filter and every backend layer (read policies included) apply, and replaces it with an
  `in`/`nin` test: one query per model, on every engine. Nests, combines with other filters, and live
  queries over one re-run when the other model changes.
- `patch(uuid, spec, { returning: true })` — increment-and-return: resolves `{ before, after }`, the
  record's scalar fields (`Snapshot<P>`) just before and after this write. A compare-and-set over the
  atomic guarded update every engine has, tried again while another write gets in between
  (`PatchContentionError` after 64 lost attempts). Works with `where` guards and inside transactions.
- `orm.sequence(name, { start, step })`: `next()`, `reserve(n)` and `current()` — numbers handed out once
  each across processes, stored in the reserved `_object_repository_sequences` model. Not transactional,
  like `nextval`.
- MySQL: an insert-only `"ignore"` write that races another writer's insert of the same uuid gives way
  instead of failing the persist.
- `sum`/`avg`/`min`/`max` take `{ ifEmpty: null }`: `null` instead of 0 when no row has a numeric value,
  typed `R | null`. Numeric aggregates also accept `nullable()` and optional number fields in their types.
- `get(uuid, { includeDeleted: true })` and `getMany(uuids, { includeDeleted: true })` read soft-deleted
  records; a relation declared `includeDeleted: true` resolves a soft-deleted target instead of `null`.
- Bitwise value expressions `bitAnd`, `bitOr`, `bitXor` (signed 64-bit, operands truncated toward zero,
  null as 0) and the filter `hasFlags(property, mask)`, pushed down on SQLite, Postgres, MySQL and Mongo
  (6.3 or later for `$bitAnd`); pg-mem evaluates them in memory.
- Insert-only writes (`create`/`queueCreate` with `onConflict`) on IndexedDB and Mongo too, so on every
  engine. On Mongo one never overwrites a document that a concurrent writer inserted between the check and the
  write, and says so: of two processes that create one uuid at once, one is refused, or told that it gave way
  (3.0.0-rc.9 told both that theirs was stored). Two inserts of one uuid in a batch: the
  first wins on every engine (the SQL backends let the second overwrite).
- A unique index's violation is `UniqueConstraintError` on every engine: Postgres (23505), MySQL (1062),
  Mongo (11000) and IndexedDB (`ConstraintError`) map theirs, with the index's model and fields and the
  driver's error as `cause` — through `persist`, `patch`/`patchWhere` and `upsert`.
  `uniquePreCheck` is no longer needed for the error type.
- An instance whose insert lost to an earlier write of its uuid (an ignored insert-only write) is dropped
  from the identity map: kept, its values read as edits and a later save wrote them over the stored ones.
- `create`, `patch`, `patchWhere`, `upsert` and `removeWhere` inside `orm.transaction` on the
  write-batching engines (in-memory, IndexedDB, SQLite/D1, a standalone Mongo), where they were refused:
  read-then-write into the transaction's unit of work, seeing its earlier writes, committed or rolled
  back with it. (Without AsyncLocalStorage they are still refused there.)
- `onDelete: "cascade" | "setNull" | "restrict"` on `relationToOne`/`relationToMany` (reference storage):
  removing a record cascades to, clears in, or is refused by (`ReferenceRestrictError`) the records that
  reference it, resolved when the removal is persisted and written in the same batch, inside
  transactions too. Soft-deletes don't trigger it.
- `decimal({ precision, scale })`: exact amounts (precision up to 34, scale up to 30), read and written as
  canonical text (`"12.30"`; numbers and bigints are accepted on write). Stored as `NUMERIC(p,s)` on
  Postgres, `DECIMAL(p,s)` on MySQL, `Decimal128` on Mongo (pass `{ decimal128: Decimal128 }` from the
  driver to `MongoBackend`), and as a sortable text key on SQLite, IndexedDB and in memory. Exact in
  filters, sorts, unique keys, keyset paging, `inc`, integer `mul` and `sum`/`min`/`max` (typed
  `Decimal`); `avg` is a number. A value with more fraction digits than the scale, or more digits than
  the precision, is refused. Widening retypes: a larger scale or more integer digits, `integer` →
  `decimal` with at least 16 integer digits, `bigint` with at least 19, and `decimal` → `text`.
- `sort()` takes a computed value (`sort(lower(field("name")))`) and `{ descending, nulls: "first" | "last" }`;
  keyset `page()` follows both. SQL orders by a value that is text or a number on every row (otherwise in
  memory), Mongo through an aggregation.
- Case-insensitive unique keys: `{ path, caseInsensitive: true }` in an index's fields (ASCII folding).
  SQLite, Postgres and MySQL index the folded expression; Mongo keeps a folded copy under `__ci`, which
  `define()` now reserves; IndexedDB checks it in the write transaction.
- A portable, version-gated migration runner (`object-repository/migrations`, `orm.migrate`,
  `orm.plan`, `orm.rollback`) with expand/contract phases, rename windows, a lease, resumable phases and
  schema-version negotiation. See [docs/MIGRATIONS.md](docs/MIGRATIONS.md).
- `create` / `queueCreate` with `onConflict`; conditional `patch(uuid, spec, { where })`;
  `repo.removeWhere(filter, { hard })`; `nullable(property)`.
- `timestamps: { createdAt, updatedAt }` field names.
- `readThrough` on the manager and `capabilities.sharedStore`: over Postgres, MySQL and Mongo, reads go
  to the store by default.
- `onProvisionError`, `orm.ready()`, `ProvisionWarning` and `isProvisionWarning`.
- `new BackendAdapter({ backend, models, expose, commands, maxRows })` and
  `new SyncTargetAdapter({ target, models, policy, maxChanges, maxPush })`: server-side validation,
  access policy on sync, paged pulls, result caps.
- `AccessPolicy.hide(model, ctx)` for field-level read authorization.
- Per-change sync refusals (`SyncPushResult.rejected`, `onRejected`) and `maxClockSkewMs`.
- Transports: `HttpTransport` `headers`, `timeoutMs`, `retries`; change feeds reconnect (`reconnect`,
  `onReconnect`); `WebSocketTransport` `heartbeatMs`; `onEnd` on `Transport.subscribe`;
  `RemoteBackend.count()` on the server; `DurableObjectSocketHost`.
- Server-pushed sync: `SyncBackend.watch(ctx)` reconciles on the server's notices instead of polling.
  `SyncTargetAdapter` serves a change feed over every host (a notice after each push a subscriber may
  see, and one on connect) and `notify()` for writes made elsewhere; `RemoteSyncTarget.subscribe()`,
  optional `SyncTarget.subscribe`. The WebSocket, stream and Durable Object hosts take any adapter.
- `StreamTransport` and `attachStreamServer`: the transport over any byte stream (a TCP or Unix
  socket, a child process's stdio) as newline-delimited JSON. `WebSocketTransport` `connect` (make the
  socket yourself, e.g. to send headers) and `onClose`.
- `ObjectRepositoryError` (with `code`), `RemoteError`, `isObjectRepositoryError`; typed errors cross
  the wire. `BackendAdapterOptions.onError`, `SqlBackendOptions.onScan`.
- Native, atomic `patch` / `patchWhere` on every engine (row locks on Postgres and MySQL).
- Postgres/MySQL: a filter that can't be compiled whole narrows the read with its compilable part.
- Mongo: `MongoIdentity.expressions`, `MongoRestoreError`, `MongoBackendOptions.transactions`.
- For custom backends: `Backend.takePending()` / `restorePending()`, `uniqueKeySpecs()`,
  `SqliteBackendOptions.ensureSchema`.

### Changed

- Sync: an edit goes through without the fields that the access policy hides from its user (`hide`), and they keep their stored values.
  It was refused as a whole: once a policy began to hide a field, each device lost its next edit of every record it held.
  The device drops its copy of such a field. A new record is still refused where the server's model requires the field.
- On SQLite, D1, IndexedDB, Mongo and in memory, `orm.transaction()` rejects with a `TransactionConflictError`
  (`TRANSACTION_CONFLICT`) and stores nothing where another writer has changed what its `patch()`, `patchWhere()`, `removeWhere()`,
  `upsert()` and `create()` went by: a guard's fields, an incremented one, or that the record is there, or isn't. Ten transactions that each spent the last ten credits
  behind a guard all succeeded, and increments were lost.
- An `orm.transaction()` inside another of the same manager is a part of it on every engine: stored with the outermost one, rolled
  back with it, and by itself if its callback throws. It was a transaction of its own, which stayed committed when the outer one
  rolled back, and with a pool waited without end for rows the outer one had written.
- A list sorted by a field with values of several kinds (one the model doesn't declare, a path into an `embedded()` field)
  is in one order on every engine: numbers, texts, arrays and objects, booleans.
- Comparisons with `NaN` or `undefined` match nothing on every engine (`neq` and `notInList` everything); `inc()` and `mul()`
  need a finite number. A client can't store a number that isn't finite, and its patch is checked by the fields it writes.
- `push`, `addToSet` and `pull` are refused on a field that holds no list. On a `json()` field they made the record
  unreadable.
- `get(uuid)` no longer answers with an instance made by `createInstance({ uuid })` that hasn't been saved, or whose save was
  refused. Records embedded in others aren't in the identity map.
- A patch of a relation stores the reference, whatever object is given, and `{ uuid }` alone is refused for a relation that
  is kept on both sides: it emptied the related record.
- An `async` `beforeSave` or `beforeRemove` hook is an error: its refusal came too late, and ended the process. What an
  `async` after hook fails with is logged. A client's removal reaches `beforeRemove` as `{ uuid }`.
- Over the wire, an aggregate takes at most 200 group keys and reductions together, a sort 200 keys, and a field's path 100
  names (`INVALID_REQUEST`).
- A text of more than 200 characters looked for within others, or at their end, is looked for in memory (`onScan` hears of
  it).
- Postgres ranks a search of more than eight words by how often a record has each; by nearness it took seconds for each
  long text.
- `Expression.hash()` of `and`, `or` and `not` is another text: as long as the filter, where it doubled with each level.
- Value expressions over operands of another kind have one answer on every engine, the reference's: arithmetic
  reads text and booleans as numbers, `concat` writes numbers and booleans as JavaScript does, and values of two
  kinds are never equal. Postgres and Mongo refused such queries, and one record could fail them for all; SQLite
  and MySQL had answers of their own. What an engine wouldn't compute alike runs in memory.
- A timezone that doesn't exist is refused with a `TypeError` before anything is read, over the wire with
  `INVALID_REQUEST`. It failed at the first record that had a date. Mongo takes "europe/berlin" too.
- A computed patch into a `decimal()` or `bigint()` field is refused with `ValidationError` where the result has
  more digits than a number holds exactly.
- MySQL refuses values nested deeper than 100 levels in an `array()`, `embedded()` or undeclared field, and SQLite
  deeper than 1,000: past that neither can read the column any more.
- `createModel` on a table that is there adds the columns it lacks (not with `ensureSchema: false`).
- MySQL: `dropField` drops the indexes over several fields that include it, as on the other engines. MySQL left
  them over the remaining fields, where a unique one refused valid records.
- `PolicyBackend` refuses a patch of the uuid.
- A write under a `PolicyBackend` is judged once more if the record has changed by the time it is written, and `write` is
  asked about up to three records of a save: the one sent, the stored one, and what the save makes of it. What a client
  is told of its save is the record as stored.
- The writes of a `HooksBackend` hook, also with another manager's repository or on the store beneath a `PolicyBackend` or
  `SyncBackend`, are stored with the write the hook runs for, or not at all, and the hook's `persist()` says which. One
  the hook doesn't wait for needn't be caught: refused, it ended a Node process.
- In memory and on IndexedDB `save()` writes only the changed fields, as on the other engines: a `patch()` made before
  the `persist()` isn't undone, and two tabs don't overwrite each other's fields.
- In a transaction on SQLite, D1, IndexedDB, Mongo and in memory, `removeWhere()` throws `ReferenceRestrictError` itself,
  not the commit, and `get()` returns records as the transaction has left them.
- Arithmetic over `integer()` fields on Postgres and MySQL is computed in doubles, as in memory. Past 64 bits it failed
  the query for everybody; between 2^53 and 2^63 it was exact and is rounded now. Bitwise operators take the last 64
  bits.
- A text made by a value expression has a longest, 4 million characters. An expression that could make one more than 20
  times as long as its parts is computed in memory (`onScan` hears of it).
- `WebSocketTransport` waits longer each time for a server that closes connections as they open: its delay starts over
  only after one has stayed open for ten seconds.
- Sync: a field-level record with more than 200 logged changes is put together at its next push where the server has a
  policy or a `stamp` hook, and its older `history()` entries go. A change with a version lower than one of its field
  versions is refused.
- `attachWebSocketServer` closes a connection that `context` refuses with code 1008.
- `inList` and `notInList` over records in memory look a value up instead of going through the list for each, and
  `InMemorySyncTarget` no longer goes through its log for each pushed change.
- The package is published to npm from a job that runs nothing but one pinned `npm`: it is built and checked
  beforehand, in a job that can't publish, and every action and tool of the release is pinned.
- For contributors: `pnpm install` puts the git hooks into the clone's own hooks directory. It pointed git at a
  directory of the working tree, so checking out a branch ran the hooks that branch brought. An older clone needs
  one `pnpm install`.
- A synced replica reads and searches in its local store: filters, sorting, paging, counts, aggregates and
  windows run in SQL, and `search` and `nearest` use FTS5, Postgres' text search and pgvector where the
  local store has them.
- `HooksBackend` and `multiWriteBackend` pass on everything the store can do for a read (aggregates,
  windows, joins, text and vector search), and `PolicyBackend` runs aggregates and windows in the store with
  its read filter.
- `PolicyBackend` judges a removal by the stored record: `write` never receives the bare `{ uuid }`, so a
  rule on a record's fields works for `remove`, `removeWhere` and cascades. Removing a record that isn't
  there does nothing. A removal made through the policy reaches the change feed of those who could read the
  record.
- A remote read that says how many records it takes (records by uuid, an unsorted slice, the pages of
  `nearest()` and `copyBackend`) comes in smaller parts where the server's `maxRows` is lower, instead of
  failing with `TOO_MANY_ROWS`.
- Two different indexes of one name on a model are refused by `define()`; a store built the first and
  skipped the other. A vector index declared without a name is called `<field>_<metric>_idx`.
- A save without a change writes nothing, runs no hooks and sends no events; with `timestamps` it writes
  `updatedAt`. `HooksBackend` over a `SyncBackend` gets `afterRemove` for removals.
- An embedded relation is updated in place when the stored record changes, unless it is being edited.
- A migration's `transform` can be called twice for a record that was edited while the migration ran, so it
  must compute from the record alone. On Postgres, `ADD COLUMN` is `ADD COLUMN IF NOT EXISTS`, in what runs
  and in what `plan()` prints.
- Mongo: a comparison with a stored array is with the array as one value, as on every other engine:
  `neq`/`notInList` match a record whose undeclared or `embedded()` field holds an array, and `eq`,
  `inList`, orderings, `between` and text matches no longer look into it, nor through an array on a dotted
  path; in an `embedded()` field neither do `isNull`, `isNotNull`, `exists` and `size`. Use `contains` or `any`
  to look for an element.
- `persist()` stores what was queued when it was called, and answers for exactly that. `create()`,
  `upsert()`, `removeWhere()` and `restore()` store their own writes alone: what was queued before goes
  ahead in a flush of its own, and if that is refused, the next `persist()` says so.
- Patches a store can't compute (`decimal()`, a key inside an `embedded()`, a field with its own schema) are
  computed on the record as it stands in the write, on every built-in store. A `patchWhere` writes all of
  them or none, except on D1 (a hundred per flush), through a server and behind a policy: there an error
  part-way says how many were patched (`patched`).
- A query that reads an instance again keeps its unsaved edits on SQLite, IndexedDB and in memory too, as on
  Postgres, MySQL and Mongo.
- A migration that builds on what an earlier one's withheld contract still has to do (adds a field again
  that is still to be dropped, retypes a field a withheld `transform` rewrites) is refused with
  `PHASE_REORDER` until that contract is released; the same run may do both. Before, the release deleted or
  misread the new values. A new, empty store runs such a history whole and in order.
- A rollback whose `down` narrows a type (a `retypeField` back) is refused before anything runs.
- A unique index declared where the database has a plain one of its name (`index: true` turned `unique:
  true`) is built in its place at the next start. A migration's `addIndex` over a different index of that
  name fails with `IndexConflictError` (`INDEX_CONFLICT`) instead of counting as applied.
- `define()` refuses a partial or TTL index named like a `unique: true` property.
- A search query is words, `"phrases"` and `-exclusions` on every engine, and nothing else is an operator:
  on Postgres `or` was one, and a free-standing hyphen. Hyphens alone (`--`) are ignored.
- Where a `PolicyBackend` rule applies, a filter node of a type the library doesn't know is refused with
  `PolicyError`.
- IndexedDB reads records named by uuid by their keys. Pulling 20,000 records into a replica takes 2 s
  instead of 5 s, and pulling one edit no longer reads the table.
- `search("", { index })` finds every record on Postgres too, and a query of punctuation alone finds nothing
  through an index on every engine.
- A literal array or object `default`, or field of `defineFactory`, is copied for each record.
- Offline edits of one record are pushed as one change, the latest.
- Migrations are no longer called experimental: they are covered by [docs/STABILITY.md](docs/STABILITY.md).
- A page in uuid order under a filter SQL or Mongo can't run (`textSearch`, folded matching) is read in
  batches until it is full, instead of reading every record for each page. Searches, migration passes and
  copies page so. A SQL read that is evaluated in memory selects only the columns its filter and result
  need, and `!=` on a field without a column runs in SQL.
- New SQL tables have `vector()` columns last, behind `_extra`.
- A live query filtered across relations follows every hop (`customer.address.country`), and a related
  model wakes it only for a record that matches the filter's part on it before or after the write (or,
  on the way, whose relation changed). Before, it followed one hop and woke on any change to the related
  model. A live query doesn't re-run for a change to a related record's other fields: make that model's
  records live too where you show them.
- A dotted patch key under an `embedded()` field (`{ "address.city": set("Bonn") }`, `{ "stats.views":
  inc(1) }`) patches inside the field's value on every engine, creating the objects on the way, and the
  result is held to the field's schema. Before, every engine but Mongo stored a top-level property
  literally named `"address.city"`. Concurrent increments of one path all count.
- The HTTP handlers no longer send an error's text to the client: a body that isn't JSON answers 400
  with a fixed message, and an adapter that throws answers 500 `INTERNAL` (it answered 400 with the
  error's text).
- The query-result cache drops only the cached results a write can affect (the record matches their
  filter before or after it, or is in it) instead of every result for the model.
- Breaking: the transport's server half moved to `object-repository/transport/server`.
- Breaking: MySQL 8.0.17+ is required; Node 20.16+ (`engines`).
- Transactions are scoped to the code inside the `orm.transaction` callback (`AsyncLocalStorage`), and
  batching engines give each its own unit of work.
- `patch()` keeps the cached instance and updates it in place.
- Every engine now returns the in-memory reference's answer for comparisons (null, mixed types, `NOT`
  over absent fields, arrays and objects, code-point string order), aggregates and `groupBy` keys. `AggregateExpr.reduce` was removed.
- Unique indexes: a swap within one persist is refused on every engine; partial unique indexes apply
  only where `where` matches; Postgres and MySQL build unique indexes over JSON fields.
- Validation: `integer()` holds safe integers; `text()` and uuids refuse U+0000; `define()` refuses
  reserved names; a dotted path through an `array()` field is refused.
- Upsert seeds the match's equality fields, builds its insert like `createInstance`, and lets `set` win
  over `setOnInsert`; computed patches are validated.
- Provisioning failures are reported instead of swallowed.
- `migrate()` and `rollback()` wait for models still being provisioned, and writes are refused while they
  run.
- Postgres: text columns `COLLATE "C"`, catalog lookups in `current_schema()`.
- MySQL: `LONGTEXT`, `utf8mb4_0900_bin`, `varchar(255)` uuids, whole-value unique keys over text.
- SQLite/D1 run on the columnar SQL backend shared with Postgres and MySQL: a column per scalar field,
  `_extra` for the rest, column indexes named `<model>_<index>`, writes scoped to the changed columns.
  A table in the earlier `(uuid, data)` layout is refused (`SqliteBlobLayoutError`) until it is
  converted with `convertBlobTables: true` or `sqliteColumnsSql()` ([docs/sqlite.md](docs/sqlite.md)).
- SQLite/D1: unique violations throw `UniqueConstraintError`; native writes emit change events.
- Mongo: writes wait for index builds; multi-record persist is all or nothing; TTL indexes expire;
  unique indexes ignore missing keys and refuse arrays.
- `PolicyBackend` checks the stored row at `persist`.
- Sync: clients take the server's version of a refused change; pulls are paged.
- Package: a `default` condition on every export, `./package.json` in `exports`, sourcemaps in `dist`;
  the unused optional `zod` peer dependency is gone (any Standard Schema validator works).

### Removed

- `SqlBackend.migrate()` / `rollback()` and the SQL-only migration exports of `object-repository/sql`
  (`Migration`, `SchemaBuilder`, `runMigrations`, `rollbackMigrations`, `isMigratable`,
  `MIGRATIONS_TABLE`). Use `orm.migrate()`. It doesn't adopt the history table 2.x's flow kept.
- The migration builder's 2.x names (`createTable`, `addColumn`, `renameColumn`, `alterColumnType`,
  `createIndex`, …); use the portable operations.
- The positional constructors of `BackendAdapter` and `SyncTargetAdapter`, and `maxPageSize`.
- `uniqueKeySets()`; use `uniqueKeySpecs()`.
- Client fallbacks for servers without the `count` and `handshake` methods: server and clients upgrade
  together.
- Repairs of indexes a 2.x release built on Mongo and Postgres.

### Fixed

- Several `patch()` calls made at once in one transaction on Postgres could lose increments.
- On Postgres and MySQL, a write still running when a transaction's callback threw (one of several in a `Promise.all()`, say) could be
  sent after the rollback, and was stored.
- An instance that a transaction had changed by a `patch()`, removed softly or restored kept that when the transaction failed, and its next
  save stored it. It is as if the transaction hadn't run now, with what the application has changed on it.
- On SQLite, D1, IndexedDB and in memory, the manager's `get()` showed other requests what an open transaction had patched, and what they
  saved on top of it stayed when that rolled back. On Mongo, or with `readThrough: true`, saving one field of a record could take back what
  another request's open transaction had patched in another field of it. A transaction works on instances of its own now
  ([DECISIONS.md](docs/DECISIONS.md#1-transaction-scope)).
- Saved with `tx.repository()`, an instance from outside lost its references to records that aren't there any more.
- After a transaction, `get()` or an instance could go on showing an old value of a field that the transaction's own repository or another
  writer had written meanwhile.
- MySQL on one connection: writes that two managers made at the same moment in one transaction failed with "SAVEPOINT … does not exist".
- Two reads of one record at once (two `get()`, or one beside a `list()`), the first of it in their manager, could leave it without its
  relations there, and the next save of any field cleared the stored references.
- Beside a `create()` that was refused, or left a record alone that was there (`"ignore"`), `get()` answered the new object, and saving
  that wrote its values over the record's. Several `upsert()` calls at once that made one record, also in several processes, were
  answered such an object too, and saving it deleted fields. After a `queueCreate()` of a uuid that was taken, saving its instance wrote
  over the whole record. It stores what has been changed on it since.
- An instance whose reference had been moved, by another writer or a transaction, to a record that wasn't loaded in its manager put the old
  one back with its next save.
- A record that a save came to by two relations with a `remoteProperty` was stored without the entry of one of them.
- An `upsert()` that was refused through a `PolicyBackend`, `HooksBackend` or `SyncBackend` left its values on the instance, and the next
  save stored them.
- A read under way while a write of the record was told of put the older record back into the repository, and a save of an
  old value then wrote nothing. So did a write on D1 that was answered after a later one of the same record. The store is asked for such
  a record again. A live query wasn't told of a change that a read had seen first.
- A patch that writes nothing (`patch(uuid, {})`), in a transaction on SQLite, D1, IndexedDB, Mongo and in memory, stored the whole record
  as the transaction had read it, over what others had written since. On Mongo, an `upsert()` that found its record and had nothing in
  `set` was told of as a change.
- On SQLite and D1, repositories could go on serving an old value of a field that was saved just as a transaction ended which had
  written another field of the record, and the next change computed from it was wrong.
- A record that one flush or transaction wrote several times was told of to `changes()` each time. An instance held elsewhere could go on
  to show a reference that was only there in between. It is told of once now, as it is stored.
- In a transaction on SQLite, D1, IndexedDB, Mongo and in memory, a commit of somebody else to another field of a record made the
  transaction's repositories show it without the transaction's own patches. `onDelete` didn't see references written in the same
  transaction: `restrict` let the removal through, and `cascade` left the record. A second cascade over one record was refused on D1 and
  with a `SyncBackend`, which also lost an edit where `save()` and `restore()` of one record met in a transaction.
- `upsert()` on Postgres and MySQL read without a lock: of two that claimed one record by `match`, both did, and one that another
  transaction was removing came back with its old values. It resolved to nothing where `set` moved the record out of its own `match`.
  One that finds its record with all of `set` still writes nothing, and takes no lock.
- `patch()` of a record that another writer was just making, or had just removed, could resolve to that record although it had written
  nothing.
- On D1, a `patch()` that isn't one statement (`push()`, a computed value) didn't notice a change to the field its guard names, or
  to those its value is computed from, between its read and its write.
- On a standalone Mongo, what somebody else wrote to a record while a `persist()` of several was refused half way could be lost as
  that was undone. Writes of one process take turns there now; several processes need a replica set for that.
- In a transaction on SQLite, D1, IndexedDB, Mongo and in memory, `get()` still answered with a record that the transaction had read
  or made and then removed. One removed there and made again by `save()` or `upsert()` with the values it had was lost. One made there
  and patched by the scope's repository and the manager's was served by the manager with an old value afterwards (SQLite, D1).
- `page()` over a field nobody declares, a path into an `embedded()` field, an array or a relation whose record is gone
  repeated records without end, or ended early. A text among the numbers of such a field left the whole list unsorted.
- On MySQL, one text longer than `sort_buffer_size` failed every list sorted by its field; on Postgres and MySQL, so did
  arithmetic whose result a double can't hold (inside a transaction on Postgres it still does).
- On Postgres, a model whose index met a text too long for one didn't work at all. It works without the index, and
  `onProvisionError` is told. Once the text is shortened or removed, the index is built at the next start (at a later
  one, while a transaction from before that is still open: Postgres indexes what it could still read).
- On SQLite, grouping by a computed whole number past 2^53 failed for clients.
- `recurse()` on SQLite and Postgres went round a cycle in the data once for every row of the table.
- A field that another manager declares while a write of the model is under way no longer fails that write.
- A hook of `observe()` that throws no longer fails an operation that was carried out, and
  `DurableObjectSocketHost.publish()` goes on to the other sockets where `visible` throws for one.
- A repository keeps the results of the last 1,000 queries, where it kept all since the last write, and a server's
  repositories no longer keep every record that clients write.
- `count()` on IndexedDB of what is below the lowest or above the highest key is 0, where it threw a `DataError`.
- A client's `patch()` that met another save of the record on the server could put the record's other fields back on the
  client, and a later save of the old value was not written.
- A `create()`, `patch()`, `upsert()` or `removeWhere()` in a transaction on SQLite, D1, IndexedDB, Mongo and in memory
  was lost when a later `persist()` was refused and the callback went on. A record removed with `removeWhere()` and made
  again in one transaction was refused or lost there, and saving a record read after a patch undid the patch.
- `upsert()` and `removeWhere()` missed records that were queued or being stored when they were called. `upsert()` and
  `restore()` stored edits of a held instance that were never saved (Postgres, MySQL).
  Of two at once, the first stored the values of the second. An `upsert()` stores what it was given at the call.
- SQL: of two managers that saved different fields of one record in the same flush, one lost its field without a word.
- After a flush whose answer was lost, a field set back to its old value is written again.
- When a `SyncBackend`'s `reconcile()` was refused because of saves that weren't persisted yet, the next `persist()`
  resolved, and `get()` served a record that wasn't stored.
- In a transaction on SQLite, D1, IndexedDB, Mongo and in memory, a `patch()` sees what the transaction's other
  repositories have saved of the record, and brings an instance saved before it up to date.
- Mongo: two processes that `create()` one record at the same moment were both told it was inserted; the second gets
  `UniqueConstraintError`, or `inserted: false` with `"ignore"`. A `create()` of a record another process had removed
  stored only a part of its fields. A deeply nested expression ran the process out of memory.
- IndexedDB, while another tab holds up an upgrade: a `create()` that failed was stored by the next `persist()` all the
  same, and removals with `onDelete` consequences and the writes of a `multiWriteBackend`'s secondary were lost. What
  every manager has queued stays queued, in order.
- `create()` stores the data as they are at the call, also when the caller changes the object afterwards.
- Grouping, counting, sorting, joining, `in` lists and unique checks over long texts that begin alike took a time that
  grew with the square of their number, and so did text search over texts with many combining marks, and `addToSet()`
  and `pull()` with thousands of values.
- `StreamTransport` connects to a server with a schema version when repositories are defined before the handshake: the
  feed that server refused failed the handshake. Requests fail with the server's reason when it closes the connection.
- `HttpTransport`'s change feed passes over an event that isn't JSON, where it asked for it again and again, and a large
  event no longer blocks the client for seconds. A `persist()` of more than 10,000 records through a `RemoteBackend`
  with an open feed takes a time that grows with their number.
- A synced field named like something every object has (`constructor`, `valueOf`) no longer stops the sync, and
  `compact()` no longer brings back fields of an earlier record of a uuid where whole-record and field-level clients
  share a log.
- Value expressions over `decimal()` and `bigint()` fields compute with the number the field holds, in filters,
  sorts, groups, aggregates and computed patches. `price: set(add(field("price"), 1))` stored 1.00 in every
  record. `coalesce(field("price"), 0)`, and `cond` or `switchExpr` of an amount and another number, compare,
  sort, page and sum as one number.
- A filter on a `decimal()` or `bigint()` field with a number the field can't hold (`lte("price", "9.995")`,
  `lt("price", 1000000)`) compares by that number; it matched too many records, or none. Partial and unique indexes
  whose `where` compares such a field match the records a query does.
- `inList` and `notInList` with `null` in the list on a `nullable()` field treat the other members as any list
  does. A comparison inside a sort expression follows the rules of a filter.
- `windowed()` and `topPerGroup()` rank a `decimal()` by its amount on every engine, partition by a `bigint()` or a
  relation, and take several functions over a computed order.
- `distinct()` tells dates, arrays and objects apart by what they hold. `endsWith(field, "")` on SQLite matches
  every text. `replaceAll()` over a literal text failed on Postgres and SQLite, and matched nothing on MySQL.
- Postgres and MySQL compared a text that comes from no column (a literal, a function's result) by the collation of
  the database or the connection, not by code point.
- Mongo: `any()` over arrays of plain values, or of objects with a field named `value`, matches as the other engines
  do. One record no longer fails a whole query: a number past 64 bits, a year past 9999, a text where an
  expression computes; nor does a date expression over a constant, or a division by a constant zero.
- A text cut inside an emoji (`"party 🎉".slice(0, -1)`) in an `array()`, `embedded()` or undeclared field made every
  filter on that field fail on Postgres and MySQL. It is stored with U+FFFD for the half character. See
  docs/UPGRADING.md for rows stored before.
- `compat/mongo`: `insertOne` and `insertMany` of a document whose `uuid` is stored are refused with
  `UniqueConstraintError`; they overwrote it. An upsert that inserts applies `$inc`, `$push` and the other operators
  of the update, not only `$set` and `$setOnInsert`.
- Mongo: a case-insensitive unique index declared over a collection that has documents covers them. An index
  renamed in `define()` no longer stops the model's writes. `dropIndex` on a collection that doesn't exist yet is
  done, not an error.
- A `persist()` rejects when its writes went down with the refused flush of another `RepositoryManager` over the same
  backend; it resolved. A `save()` that throws leaves none of the records it cascades to in the queue.
- SQL: one `persist()` may take a unique value from a record and give it to another, also where a record is saved
  several times.
- A unique index that duplicates keep from being built is no longer tried for by every operation. IndexedDB builds
  one in the same process once its duplicates are gone.
- `multiWriteBackend` with IndexedDB as the primary: the secondaries get what the primary writes after a failed open.
- MySQL: `uniquePreCheck` splits its question to fit the server's packet size.
- Migrations, over a new database whose models are defined first: a history that adds a unique index over a field and
  drops the field later leaves no index behind (it was built over the JSON overflow, or failed every operation on the
  model), and after one that starts with `createModel` the process goes on writing the model as it is declared. On
  Mongo it wrote `decimal()` and `bigint()` fields of later migrations as text until it was restarted.
- A migration leaves the unique indexes the application declares in force: after a plain `addIndex` of that name (in
  memory, IndexedDB), after a field was dropped and added again (Postgres, MySQL), and after a model was dropped and
  created anew. An `addIndex` step builds its own index only, and doesn't fail over duplicates that a later step
  removes. A run that failed part-way leaves no index the repeated run finds in its way.
- SQLite and D1: dropping a field no longer drops indexes that only have its name in their table's name, their own, or
  a value of their `where`. A number copied into a new field and retyped to text in one run is "5", not "5.0".
- SQL: a field renamed to the name of one just dropped is read under it in the process that migrated, too.
- MySQL: an application that declares an index over a field a migration has yet to make text starts.
- Postgres: a pass over records no longer fails with "out of range for type bigint" beside a 64-bit integer of a field
  that isn't declared.
- Sync, a device that migrates its own store: edits made offline before are no longer refused by the server and lost
  where the migration changes a field's type or adds a required one, and carry what a `transform` made of the
  record. A `transform` isn't called for the notes a device keeps of removed records; one that read a field of
  theirs failed, and the device could not migrate.
- With a `SyncBackend` in each of two tabs over one IndexedDB, a tab's loaded records and live queries hear of changes
  the other tab pulled. Saving a stale record undid another device's edit. In based mode, an edit made in one tab
  while another syncs is no longer pushed as made from a version it never saw.
- Field-level sync: an edit that beats another device's removal brings back what others had written before it, also
  where the server has compacted its log since, or compacts it just before the edit gets there.
- Field-level sync: a record created under the uuid of one another device had made, and removed just before the push,
  came out mixed with that one's fields, on every device (3.0.0-rc.12 and before). It is the new record alone now, also
  for clients on rc.12 once the server is updated. Where the other was another user's, the new one was refused as an edit
  of that; it no longer is once the client is updated as well. Nor does it have fields of the other where its device had
  pulled that before it could push, and went on editing or was restarted: it has its own values of what both had.
- Sync with a unique index on the device: a record made there and not pushed yet was gone, on every device, where the one of
  another device under its uuid waited for a value to be free and was then removed. After a refused edit, what the server has
  could wait in one tab while another one merged changes into the refused record, which the device then kept.
- With a `SyncBackend` in each of two tabs and `fieldLevel`, edits of two fields of a record made at the same moment could reach the
  server without one of them. So could one that a tab stored while the other's push was under way, where that got no answer.
- Sync without `fieldLevel`, in based mode as well: a save, a `patch()` or a transaction stored the whole record as its caller knew it.
  What a pull, another transaction or another tab had changed in other fields just before was undone, on every device. The
  fields that were changed are written into the record as it is stored by then.
- Over a `SyncBackend`, patches made at about the same moment went by the same record: of 40 `inc(1)` one or two counted, and a
  guard let too many through. One beside a pull undid what that had brought of the field. They are made one after the other
  now, on the record as it is stored by then, through hooks and an access policy too. A patch that changes nothing is no longer
  pushed, and runs no hook there.
- Sync: a save made while the server answered a push or a pull, which then came to nothing (it changed nothing, didn't fit a unique
  index, was discarded, or the application ended first), kept a refused edit on the device for good, or a record the
  server no longer had. In based mode, an edit refused for its stamp alone (`VERSION_AHEAD`) never reached the server then.
- Sync, a device whose clock ran ahead: once its edits of a record had been refused for their stamps, one that was refused for what it
  said as well took the valid ones before it along, and a record made on the device with them. An edit that another tab made just
  then was gone, too.
- Based mode with a `stamp` hook: what the server had made of an edit, where that had to wait for a unique value on the device, was
  dropped at the next try, and `onUniqueConflict` heard nothing of it.
- Based mode with a `stamp` hook: a record made with `create(…, { onConflict: "ignore" })` never got what the server had set on it, where
  the answer to its push was lost, nor did an edited one where such a save was made during its push.
- Sync: a record made on a device whose clock ran ahead went with an earlier one of its uuid that another device removed,
  once its stamp had been refused (`VERSION_AHEAD`). An edit made while that push was under way kept its stamp, and later
  undid the edits made since, on every device. A field-level edit refused for a `nodeId` that is too long was refused under
  another one, too.
- Sync under a policy: a device that removed a record its owner had removed already, and could make anew, never showed
  what the owner made under that uuid. An edit refused of a record made on the device took that along where another one of its
  uuid had been removed (without `fieldLevel`).
- A removal that a server's own code pushes without its tombstone (`SyncChange.record`) is stored with one. Devices that
  pulled it together with the record made anew after it had none.
- With a `SyncBackend` in each of two tabs, an edit made in one was gone from the device until a later sync, where the other
  just then heard that an earlier one of the record was refused.
- Sync: after a refused edit of a record made on the device, the record as it was before the edit was gone from there until
  its own push got through. Where that broke off, and the uuid was created once more, the devices held different records
  for good. It stays now.
- Sync with `compact({ keepRemovalsMs })`: a removal that came in after the log had forgotten the record beat later edits of
  it. An edit whose push got no answer brought back a record removed since, though its device had seen the edit in the
  log. A device whose first pull had broken off could keep a record that was gone. Where an edit does bring a forgotten
  record back, all devices have the same fields of it, also where another device had made it anew in between.
- `atomic` pushes: one that breaks a unique key of a table kept in `beforeCommit` no longer blocks its client for good.
  All of it is refused as `UNIQUE_CONSTRAINT`, and `onRejected` hears of each change. A last-write-wins client that
  sends a stored change again together with new edits no longer has the new ones refused.
- `WebSocketTransport`, `StreamTransport` and `HttpTransport` ignore malformed events from a server; one ended a Node
  process, or the feed. A change listener that throws is reported and keeps nothing from the others.
- A WebSocket or stream client whose request fails in the host gets an `INTERNAL` error instead of no answer. A change
  event that can't be sent no longer fails the write it tells of.
- A `PolicyBackend` over another, or under a `SyncBackend`, tells a `BackendAdapter` every field that is hidden.
- `retypeField` from `integer` or `bigint` to a decimal, to a wider decimal, and from `bigint` or a decimal
  to `text` left the SQL column at its old type, so MySQL and Postgres rounded amounts written afterwards,
  or Postgres refused them. The column changes with the type now. See docs/UPGRADING.md for tables an
  earlier release candidate migrated.
- With several migrations pending in one `migrate()`, a step sees each field in the type and under the name
  it has at that point. A `transform` followed by a later migration's retype of its field did nothing and
  was recorded as applied, or failed the run.
- A unique index whose contract is withheld is no longer built at the end of a run or rollback that rewrites
  its model. It refused writes of the build still supported, and over stored duplicates it left the model
  unusable in the process that had migrated.
- With models defined before `migrate()`, a field added under the old name of a renamed one kept the old
  field's column, and with it the old type. `addField` fails where a column of another type holds values. An index
  declared over a name that passes to another field in the run (two fields swap names, say) is over the field that
  has it in the end.
- Mongo: `renameField` and `copyField` of a `decimal()`, or of a `bigint()` past 2^53, failed; a retype of
  either to `text` stored the driver's JSON instead of the digits; and a `transform` or retype turned
  ObjectId, Decimal128, Long and Binary values the model doesn't declare into plain objects.
- With `resilience`, a migration whose commit got no answer was run again in full, applying a `transform`
  twice.
- On Postgres and MySQL, a refused write that a transaction's callback catches no longer makes the rest look
  stored. MySQL takes the refused part back and goes on; on Postgres `transaction()` rejects with the error.
- MySQL: a computed patch inside a transaction works on a record that another connection has changed since
  the transaction's first read.
- Mongo: patching a key inside an embedded value keeps the ObjectId, Long or Decimal128 values beside it,
  and saving a changed field of a record another process has removed stores the whole record again, not just
  its uuid and that field.
- `onDelete` cascades to, or clears, only the records that still reference the removed one when the removal
  is written.
- `updateOne`, `findOneAndUpdate`, `deleteOne` and the `…Many` of the Mongo facade write a document only
  while it still matches the filter, so two workers never claim the same job.
- A hook that throws part-way through `removeWhere()` or `create()` no longer leaves the writes before it
  queued. A factory's literal list for a to-many relation is no longer shared by the records it builds.
- With `ensureSchema: false`, a migration builds a unique index over a nested path or a relation on SQLite,
  Postgres and MySQL; it counted as applied and wasn't there.
- SQLite and D1: a text index is built whole or not at all, and one an interrupted start left empty is
  filled at the next one. A migration no longer loses it.
- Postgres: a start, and a migration's pass over the records, no longer lock a table's writers out over
  indexes that are already there.
- Large bulk writes are split by size: MySQL refused a persist of 500 long records (`max_allowed_packet`),
  Postgres one of 500 records with more than 131 columns, and Mongo a patch or read of 10,000 long keys.
- Mongo: a model with a text index can have a field named `language`; "de-DE" there was refused, and
  "german" changed how the record was indexed. A search asks only for the text index the collection really
  has; for any other it goes the portable way. Of several declared, the first is built; which one was a matter of
  chance.
- SQLite: a table first made by a read inside your own transaction is made again after its ROLLBACK ("no
  such table" before). Several `SQLiteBackend`s over one database handle take turns; their writes failed
  when they met.
- Mongo: `new MongoBackend(client.db("app"))` compiles with the driver's own types; it needed a cast.
- A record saved twice in one `persist()` no longer keeps its first value of a unique field from other
  records, in memory. Mongo without transactions: a refused `persist()` that moved unique values between
  records is undone completely.
- Postgres: a search with an exclusion ranks by the words looked for, a joined word also finds its parts written
  apart ("frank-herbert" finds "Frank Herbert"), stop words beside an exclusion are treated alike, and a phrase
  is found within one field, not across the end of one and the start of the next. Mongo: a search finds accented
  words as they are typed ("Ärzte"), and a phrase matches its words in a row whatever punctuation is between
  them. U+0000 in a query is a blank on every engine.
- `eq`, `neq` and `inList` of a plain value on a whole `embedded()` field no longer fail on SQLite and
  MySQL. An `or` of many `contains` over one array field is one bound parameter on SQLite, D1 and MySQL
  (more than 100 failed on D1), and so are `notInList` with many texts on an `array()` field, and a list of
  amounts on a `decimal()` one.
- Sorting by a constant number sorted by the column at that position on SQL stores.
- Over a log split with `partition`, clients scoped to a partition hear of removals, and of field-level
  edits by a device that doesn't know the record has moved to them. The first start of the target gives the removals
  that 3.0.0-rc.9 logged their partition.
- An `atomic` push is refused as a whole also where the adapter's policy or model refuses one of its
  changes. A `SyncBackend` under such a context pushes all it has queued at once; what is more than the
  server takes in one push stays on the device, and `reconcile()` rejects with `PAYLOAD_TOO_LARGE`.
- Based sync: a new record whose first push was stored but not answered no longer comes back after a restart
  when another device has removed it, and a push that reaches the server after a later one of the same
  device is no longer merged over it. A change the server merged or restamped is recognized when it is pushed again
  after a lost answer (it conflicted with itself, or was merged again over what others had changed since), and an edit
  made after a push that got no answer isn't merged with that push as with another device's.
- Based sync: a write that came to nothing while a change was being stored (a default that gave way, a transaction
  rolled back, a persist that failed) no longer leaves the next edit of the record with the wrong base. It was asked
  about as a conflict with the version it was made from, or undid what the server had merged in.
- A transaction whose commit fails because IndexedDB can't open the database is rolled back for good; the
  next `persist()` used to store it.
- `save()` of a loaded instance writes only what changed. One in which nothing had changed wrote the whole
  record back and undid what others had changed since it was read.
- After a save, the instance takes the values that were stored, where a hook or a server changed them on the
  way.
- `removeWhere()` removes only the records that still match at the moment they are removed, and its count
  says how many that were, over a `SyncBackend` too.
- A save no longer clears a stored reference whose target is soft-deleted, hidden or removed. `restore()`
  works from what is stored, also when another process has removed the record.
- A removal in a Postgres or MySQL transaction without a `persist()` of its own follows its relations'
  `onDelete`.
- A migration that rewrites records one by one (`transform`, and the steps a store has no statement for) no
  longer brings back a record another process removed meanwhile, nor undoes an edit made meanwhile. The
  application can go on writing beside a migration on every built-in store.
- A column or table a starting application adds at the same moment as a migration, or as another build,
  counts as added on every engine, if it has the type asked for; one of another type is reported.
- SQLite: a `float` field retyped to `text` or `json` is rebuilt in one transaction. A crash half-way made
  every later run fail, and a write by another process in between was lost.
- Postgres and MySQL on one connection instead of a pool: a write no longer commits or rolls back a
  transaction the application has open on it. It is a savepoint in that transaction, so library writes and
  your own SQL commit or roll back together. Transactions started at the same time on one connection take
  turns. `PostgresBackend` takes a connected `pg` `Client`; it was treated as a pool, and every write
  failed.
- Postgres: a text or vector index over a column that still has another type (`bigint`, say) no longer makes
  every operation on the model fail. It is reported through `onProvisionError` with the index, the field and
  the migration that is due, and searches read the records until then.
- Mongo: `search()` through a text index for several words finds each as a whole word, in any form the
  index's `language` gives it and without its stop words; "cream soup" also found "creamery soup". Equal
  scores are ordered by uuid.
- Mongo: two saves of one record before a `persist()` no longer leave the first one's value.
- Two devices giving one value of a unique index to different records no longer blocks a replica's sync. The
  change that doesn't fit waits and is tried again on every reconcile; everything else syncs. Records that
  hand a unique value on to each other sync in whichever order their changes come.
- A pushed record that breaks a unique key of a table kept in `beforeCommit` is refused by itself as
  `UNIQUE_CONSTRAINT`, instead of failing the whole push for good. A compare-and-set push that keeps losing
  the race for a record is tried again for ten seconds instead of failing after eight tries.
- In a rename window and in `existsIn()`, a compared object with keys such as `type` or `path` is treated as
  data.
- An array, `embedded()` or custom value edited in place (`tags.push(…)`, `meta.note = …`) was not stored on
  SQL and Mongo when another field changed in the same save, such as a timestamp.
- `patchWhere` with a value the store can't compute itself (a `decimal()` or `bigint()` `inc`, a key inside
  an `embedded()` value, a field with its own schema) lost concurrent increments and let several callers
  through a guard. Increments of two keys of one embedded value both count now, also with `patch`.
- `create()` over a `SyncBackend` overwrote a record that was there, on the device or on the server. Of two
  creates of one uuid the first stands now, and any edit beats both.
- Sync pushes are cut by size too, so records with large fields no longer exceed the server's body limit and
  hold up the queue. A record too large by itself is named in the error, and the others go through.
- `based` sync works on a SQLite or Postgres replica: the versions edits are made from were stored under
  keys these stores cut short or refuse.
- Plain sync: an edit made after a reload is no longer dropped when a device with a faster clock wrote the
  record last.
- Field-level sync: an edit that beats a concurrent removal brings back the same record on every device.
- Sync: a persist that fails no longer drops changes that were just pulled, and a refused edit no longer
  takes along earlier or newer edits of the record, or other devices'. Several processes serving sync from
  one SQLite file deliver each other's changes.
- What a `beforeSave` hook changes is stored on every save; SQL and Mongo dropped a field only the hook had
  changed.
- Mongo: a save of a whole record (a new instance over an existing uuid, a sync, a repeated `copyBackend`)
  replaces the document, so cleared fields no longer survive it.
- Mongo: `patch`/`patchWhere` setting a `bigint()`, `decimal()` or ObjectId reference stored it as text,
  which no filter found and the next `inc` failed on. Values a patch wrote so before still read correctly,
  and are stored right again by the next patch or save of the field.
- Mongo: a guard such as `isNull("owner")` beside a condition Mongo can't compute let several callers through.
- A unique index declared over a field that also has `index: true`, under the field's name, was built
  without `unique` on SQL and Mongo. One that is there is replaced at the next start.
- While a field is being renamed, `search(…, { index })`, a patch computed from the new name, and a patch or
  filter of a path inside a renamed embedded value read or wrote only the new name, which older builds don't
  keep.
- A migration that adds a text index and then renames a field uses the store's own rename again, instead of
  copying every record and leaving the old column behind.
- Behind a `PolicyBackend`, a value whose keys are called `path`, `property` or `field` is no longer taken
  for a reference to a hidden field.
- A search on a Postgres client without a pool no longer commits or rolls back a transaction that is open on
  it, and leaves the connection's settings as they were (`SqlExecutor.runWith`).
- Field-level sync (`fieldLevel: true`): a save over a record that wasn't read replicates the fields it
  changed; a record removed and created again under its uuid replicates as a new record instead of
  vanishing, without the old one's fields; an edit refused as `VERSION_AHEAD` is queued again at once,
  restamped, and survives a restart; a field removed isn't brought back by an older change, and several
  changes of one record in one pull all count.
- `patch` and `patchWhere` over a `SyncBackend` with `fieldLevel: true` reach the other replicas: their
  read-modify-write path names the fields it wrote (`dirty`), so those fields' versions move. A
  `BackendAdapter` also keeps a `dirty` name for an undeclared field the save removes.
- `BackendSyncTarget.push` read the stored latest change of each record with its own query; it reads
  them in one query per model now. Pushes run 3–10 times faster on the server engines.
- Mongo: the `uuid` key had no index, so every write, `get` and delete by key read the whole
  collection (a batched persist of n records made n collection scans). Provisioning now builds a unique,
  sparse `uuid_1` index; inserts on the benchmark run about five times faster. An `_id` key needs none.
  Duplicate keys already stored don't block writes: the build is skipped with a `ProvisionWarning`.
- Mongo: a declared unique index could, rarely, be missing without any error, and duplicates were then
  accepted. On a collection that didn't exist yet the indexes were all requested at once, and the server
  can report one as built that it dropped while the collection was being created. The first index is now
  built alone, and after the builds each index is looked up and built again when missing (several
  instances may start on an empty database at once); one that stays missing fails provisioning.
- Mongo: a changed `ttlSeconds` wasn't applied at a start that also built another index, so documents went on
  expiring by the old one until the next start. Several instances that start at once while an index becomes
  unique no longer fail some of those starts.
- mysql2 3.27 refuses to fetch MySQL 8's RSA key over a connection without TLS. The test setup asks for
  it (`allowPublicKeyRetrieval`) on its local servers; docs/backends.md says what to do in production.
- Mongo: `contains(field, null)` also matched documents without the field. It now takes only an
  array holding a null.
- Field-level sync after a restart: a `SyncBackend` that hadn't seen a record yet in its session treated
  the next save of it as an insert and versioned every field anew, so a peer's concurrent edit to
  another field was lost. The save now reads the versions the local store holds (at `persist`), and
  bumps only the fields it changed. The replica's clock moves past those versions first, so a clock
  that restarted behind them doesn't lose the edit to its own past.
- `windowed()` on pg-mem failed (it has no `OVER`): it now ranks in memory there.
- `create()` and `persist()` called at once on one manager: each flush took the whole write queue, so
  of two concurrent `create()`s the second resolved `{ inserted: false }` though its record was stored,
  one whose batch another create's conflict refused resolved the same without being stored, and a
  second `persist()` resolved while the first was still writing its records. Flushes of one queue now
  run one at a time, and a `create()` is queued and flushed on its own turn.
- A patch whose result is checked in JS (a field with a schema of its own, a computed value the store
  can't be trusted to compute alike) read the record and wrote it back whole, so two writers at once
  lost one's change and a guard could let both through, on every engine. It is now a compare-and-set
  through the store's `patchMany`: written only while the record still matches and the fields it read
  are unchanged, else read and tried again (`PatchContentionError` after 64 tries).
- Over a transport, `patch` and `patchWhere` read on the client and wrote back in a second request.
  A server whose store patches in place now lists `patchMany` in its handshake, and the client sends
  the patch as one request, run on the server as a compare-and-set and checked against the server's
  model (as a persisted record is) and policy.
- Over a transport, `upsert` read on the client and then inserted or wrote back: of racing clients on
  a unique key, all but one failed with `UniqueConstraintError`. A server that patches in place and
  inserts insert-only lists `upsert` in its handshake, and runs it as a patch of the matching record,
  else an insert-only insert, patching again when another writer's insert got in first.
- `PolicyBackend` had no `patch`/`patchMany`, so a Repository over it read and wrote back. Over a store
  that patches in place it now patches too: only readable rows, no hidden fields, and the `write` rule
  judging each row as stored and as patched, written only while it is still as judged.

- D1: `patch`/`patchWhere` read the record and then wrote it in a separate `batch()`, so two concurrent
  writers lost an `inc`, and a guard (a spend cap, a `ver` claim) could let both through. A patch of
  `set`/`unset`/`inc`/`mul` on columns is now one `UPDATE … RETURNING`. Any other patch is a
  compare-and-set: the write matches the columns as read, and is tried again when another write got in
  between.
- D1: `create()` looked for the uuid before inserting it, so a racing insert was dropped without an error
  (`onConflict: "fail"`) or reported as inserted (`"ignore"`). The conflict now comes from the `INSERT`
  itself: a plain `INSERT` that throws `UniqueConstraintError`, or `ON CONFLICT DO NOTHING RETURNING uuid`.
- SQLite/D1 with `ensureSchema: false`: no longer asks the database about every model's columns (looking
  for an rc.3 blob table) the first time it is used, once per backend. On D1, where a backend is built
  per request, that was one extra query per model per request. A blob table is still refused: when a
  row of it is read, or a write to it fails.
- SQL: a backend that was never told a model's fields (no `registerModel`, a bare `D1Backend`) read only
  `uuid` and `_extra`. It now reads the stored columns as they are.

- Keyset `page()` over a key that can be null: a descending key lost the records without a value, and
  a page after one of them seeked past the rest.
- SQL: a field's column wins over a stale copy of it in `_extra`, and `addField` on a model the backend
  has no declaration for is read back.
- A migration that drops a unique index and adds one of the same name without `unique` was refused on
  Mongo: the runner registered the model with the index layout after the whole migration, so the later
  index was built before the step that adds the unique one. Each step now registers the indexes as they
  stand at that step.
- A unique index a model declares at `define()` was built at once, before the gated contract that adds
  it was released, so an older supported build could be refused writes. On a versioned manager,
  provisioning now leaves it to the contract.
- A migration's lease is renewed on a timer, so one statement longer than the lease (a native index
  build, a large `UPDATE`) no longer lets a second runner start alongside it.
- A migration `transform` that returned a value outside its field's stored form (`31.1` for an
  integer field) was stored as each engine saw fit: MySQL rounded it, Postgres refused it, the
  in-memory store kept it. It now fails the run on every store (`TRANSFORM_VALUE_INVALID`).
- Cross-engine query results: relation filters (`notInList`, `neq`), `select()` date comparisons,
  `scalar()` filters on SQL, long IN lists, empty `and()`/`or()` and repeated sort keys on Mongo,
  aggregates over non-numeric values.
- SQLite: concurrent operations on one connection no longer join each other's transaction; booleans in
  set-based writes; `push`/`addToSet`/`pull` element types.
- Postgres: comparisons with fractional numbers, `groupByExpr` keys with parameters, `uniquePreCheck`
  over 32,767 records.
- MySQL: a secondary unique collision no longer overwrites the other row; long index names are built.
- IndexedDB: non-key comparands scan instead of throwing `DataError`; unique indexes over non-key values
  are enforced.
- `RemoteBackend` reports its own writes once.
- A repository no longer caches a query result read while a write to its model landed; that stale
  result was served to every later read of the same query.
- SQL stores: a write of a relation, or of a field the model doesn't declare, dropped what the record held under other
  fields from before they were declared. On D1 such a patch failed ("the row kept changing"), and `unset()` left the
  value.
- One stored float near the end of its range (1e308) made sorts by a path or list, searches and `recurse()` beside
  arithmetic fail for everybody on Postgres and MySQL. They are worked out in memory then.
- Mongo: `sum`, `min` and `max` of a `bigint()` field are exact past 64 bits, where they failed.
- A value stored in another form than its field writes (a number in a `decimal()`, a text in a `date()`) hid a later
  patch of the field from the instance at hand, whose next save then wrote the old value back.
- A report no column has been picked for (`aggregate(() => ({}))`, `groupByMany([], …)`, `windowed(…, () => ({}))`) is
  empty on SQL, not a syntax error.
- A `computed()` field of a held instance follows its saved edits, not only patches.
- `recurse()` has records of one rank by uuid on every engine and through a policy.
- A patch by a path into a relation (`"shipTo.city"`) is refused. It was stored beside the relation, which kept its value.
- An `onRejected` of `SyncBackend` that rejects no longer ends the process.
- `WebSocketTransport`: a request that fails because the server closed the connection says why, with the server's close
  reason.
