# Vector search and precomputed search indexes

Design and reference for `vector()`, `nearest()` and `portable` indexes. Text search itself is described
in [QUERY_SURFACE.md](QUERY_SURFACE.md), migrations in [MIGRATIONS.md](MIGRATIONS.md).

## What it is for

Retrieval: find the records whose text or embedding is closest to a question, under the same filters and
read rules as any other query, on whichever engine the application runs on. The library stores vectors
and searches them. It does not split documents, call an embedding model, rerank or prompt: those stay in
the application.

## Principles

1. **The in-memory reference is the spec.** `nearest()` with `exact: true` returns the same records in
   the same order, with the same scores, on every engine. (pgvector picks them in 32-bit arithmetic, so two
   records closer than its rounding can change places at the cut.) Approximation is a choice of speed.
2. **Nothing is computed unless declared.** Without `portable`, a model gains no field, no extra write
   and no storage. An existing `text: true` index means exactly what it did.
3. **Read rules are part of the query.** They are never applied to a finished top 10.
4. **Unfinished work is slower, not wrong.** A record that has no precomputed value yet is still found.
5. **No silent slowness.** A search that would read too many records fails and says what to do.

## API

```ts
const chunks = orm.define({
  name: "chunks",
  properties: {
    content: text(),
    embedding: vector({ dimensions: 1536 })
  },
  indexes: [
    { name: "content_text", fields: ["content"], text: true, portable: true },
    { name: "content_vec", fields: ["embedding"], vector: { metric: "cosine", portable: "compact" } }
  ]
});

const hits = await chunks.all().filter(eq("product", "x")).nearest("embedding", queryVector, { limit: 10 });
// [{ record, score }, …], best first

await chunks.all().search("refund policy", { fields: ["content"], index: "content_text", limit: 10 });
```

### `vector({ dimensions })`

A `number[]` of exactly `dimensions` finite numbers. Values are kept at 32-bit precision, as every vector
engine keeps them: a value reads back with about seven significant digits.

The number of dimensions belongs to the embedding model, so a new model means a new field: add it, fill it
from a background job, switch the searches, then drop the old one. Changing `dimensions` in place would
leave vectors of the old length behind, which Postgres then refuses to compare or index.

The stored form is the text `[0.1,0.2,…]` in a text column. That is pgvector's own text format, so
Postgres can cast it and index the cast, while every other engine, sync, patches and migrations treat it
as the text it is. The cost is size: about 12 to 19 KB for 1,536 dimensions, where a binary form takes 6 KB.

### `nearest(field, vector, options)`

| Option | Default | |
| --- | --- | --- |
| `limit` | 10 | how many records to return |
| `metric` | the index's, else `"cosine"` | `"cosine"`, `"dot"` or `"euclidean"` |
| `index` | the field's index for that metric | a declared vector index, by name (`<field>_<metric>_idx` for one declared without) |
| `exact` | `false` | compare every matching vector in full |
| `candidates` | `max(20 × limit, 200)` | how many records the approximate step hands to the exact one |
| `maxScan` | 20,000 full, 200,000 compact | how many records the portable paths may read |

A higher score is better for every metric: cosine similarity, dot product, or the negated euclidean
distance. Ties go by uuid. Records without a vector never match, nor does an all-zero vector under
cosine, which has no direction. The collection's own order and page don't apply, and a page is refused.

### Which path runs

1. **The engine's own search**, on Postgres with the pgvector extension. With a declared vector index it
   goes through HNSW; without one, or with `exact`, Postgres compares every matching row itself.
2. **The compact copy**, for a `portable: "compact"` index.
3. **The plain scan**: matching records' vectors are read in pages and compared here.

Paths 2 and 3 throw `ScanLimitError` (`SCAN_LIMIT`) past `maxScan`.

## `portable`: precomputed fields

`portable` makes the repository store one extra field for each field of the index, computed on every write:

| Index | Field | Holds |
| --- | --- | --- |
| `vector: { portable: "compact" }` | `__vec_<field>` | one bit per dimension (its sign), base64: 256 characters for 1,536 dimensions |
| `text: true, portable: true` | `__words_<field>` | the distinct words of that field, folded (case and accents) |

The field never appears on an instance. Property names starting with `__` are refused. Two indexes over one
field share its copy. A path (`meta.note`) or a long name is folded and gets a hash, so that every engine
takes it as a column: `derivedFieldNames(index)` gives the names.
It is written on every engine, Postgres included: a replica synced to IndexedDB or a Postgres without
pgvector can then use it. Leave `portable` out where only pgvector will ever search.

**Compact vectors.** The search reads only uuids and compact copies, ranks them against the full query
vector, then loads the best `candidates` and scores them on their full vectors. Scores are therefore
always exact; only which records reach the last step is approximate. This saves transfer and parsing, not
the pass over the matching records. IndexedDB reads whole records either way, so there it saves only the
parsing.

**Words.** With the engine's own text search unavailable, `search(…, { index })` asks the store for records
holding the words of the query instead of reading all of them. Matching is by whole word, as in an
engine's text index, where the search without `portable` matches parts of words. A query of exclusions
alone (`-draft`) has no word to ask for and reads them all. It helps on MySQL, and
on IndexedDB, where a multi-entry index serves it. Text without spaces between words (Chinese, Japanese,
Thai) is not split, so leave `portable` out there.

While a field is being renamed (its compatibility window is open), an older build writes only the old name.
Neither the engine's index nor a copy of the new one is used then: `search` and `nearest` read the field that
holds the value.

### Writes

Every path that writes a source field writes the copy with it, and only then: `save`, `patch`, `patchWhere`,
`upsert`. A patch that computes the source in the store (`setExpr`), or writes inside it (`"meta.note"` as
part of `meta`), needs the stored value, so it takes the checked read-and-compare path.

A writer that doesn't know the index leaves the copy as it was: an older build during a rolling deploy, a
client without the declaration, raw SQL. A stale compact copy can cost a hit, never give a wrong score. A
stale word list can hide a record from a word just added to it. Hence the second pass below.

## Text and vectors together

Word search finds names, codes and rare terms that an embedding blurs; vector search finds what is said in
other words. Run both for the same question and merge them by rank:

```ts
import { mergeRanked } from "object-repository";

const [byText, byVector] = await Promise.all([
  chunks.all().search(question, { fields: ["content"], index: "content_text", match: "any", limit: 50 }),
  chunks.all().nearest("embedding", questionVector, { limit: 50 })
]);
const best = mergeRanked([byText, byVector], { limit: 10 }); // [{ record, score }, …]
```

`match: "any"` is what a typed question needs: `search` otherwise requires every word, and no text holds all of
"How do I reset my password?". A record holding any word or phrase matches, an excluded one still
excludes, and the best come first. In the portable search a word weighs by how rare it is among the matching
records, so "how" and "my" count for little. Postgres, Mongo and SQLite rank with their own score, of which
only SQLite's weighs rarity: declare the index's `language` on the other two, so that stop words are left out
and words are stemmed. On Mongo, a query with a phrase beside other terms runs portably.

`mergeRanked` gives a record `1 / (60 + place)` for each list it is in and sums them (reciprocal rank
fusion). The two scores themselves don't compare, so they are not used. Pass longer lists than you need: a
record that is tenth in both can beat one that is first in one.

## Backfill, as part of a migration

```ts
up(m) {
  m.addIndex("chunks", {
    name: "content_vec",
    fields: ["embedding"],
    vector: { metric: "cosine", dimensions: 1536, portable: "compact" }
  });
}
```

`dimensions` is the number the field's `vector()` has. An index that can't work (no `dimensions`, a field
nobody declares) is refused before anything runs.

`addIndex` with `portable` records three kinds of step: `addField` for each field the index keeps, the index
itself, and `fillIndex`, which computes those fields for the stored records. So it also works where
migrations own the schema (`ensureSchema: false`), and there builds the engine's own search index too.

The fill runs last, when every other step of the run is done, page by page on every engine; an interrupted
one goes on with the next `migrate()`. It writes only the copies that aren't their value's, and each only
while the record still holds the value it was computed from: an edit or a removal by a running application
stands. A page's records are locked while that page is written, no longer. If `migrate()` runs before the
application starts serving, so does the fill. On D1 it takes about two statements a record: a Worker's limit
on queries may stop it, and the next run goes on.

In a migration with a `schemaVersion`, the fill runs in the expand phase and again in the contract phase,
once older builds are gone, to correct what they left stale. Without one there is no second pass: use it
only when no older build is running, or run `fillIndex` again later. Until the first pass has reached a
record, it is compared in full (vectors) or read and checked (text). On IndexedDB each device runs its own
migration.

Later migrations that rewrite an indexed field (`transform`, `copyField`, `addField` with a fill,
`retypeField`, a rename's release) leave its copies right. Where the store runs such a step as one statement,
the copies follow at the end of the run, and until then a search can miss a word the step has just written.
`sql()` can't be followed:

```ts
m.sql(`UPDATE chunks SET content = replace(content, 'Acme', 'Apex')`);
m.fillIndex("chunks", { name: "content_text", fields: ["content"], text: true, portable: true });
```

To remove a portable index: `dropIndex`, then `dropField(model, name)` for each of `derivedFieldNames(index)`
that no other index of the model keeps.

Creating embeddings is not a migration: it calls a paid, rate-limited service. Use a background job:
`chunks.all().filter(isNull("embedding"))`, in batches.

## Read rules

- `PolicyBackend` adds the read filter to a text or vector search before the engine runs it.
- Searching a hidden field, or a text index over one, is refused. A precomputed field is hidden with any
  of its sources, and recomputed by the policy layer when a context that can't see them saves. A patch by
  such a context clears it instead; the record is then compared in full until its next save.
- A client's own copy is never trusted: `BackendAdapter` computes the precomputed fields from the server's
  model, also for a client that doesn't declare the index. Sync doesn't send them at all; each replica
  computes its own for what it receives.
- HNSW filters after it searches, so a strict filter can leave too few hits. The search widens (iterative
  scan, pgvector 0.8+) and, if it still returns fewer than `limit`, runs again exactly.
- SQLite's `bm25` weighs a word by how rare it is in the whole table, which would let one tenant's scores
  reveal another's words. Under a read filter the portable search runs instead.

## Engines

| Engine | `nearest()` | `search(…, { index })` |
| --- | --- | --- |
| Postgres + pgvector | in the database, HNSW with an index | in the database |
| Postgres without it | portable | in the database |
| SQLite, D1 | portable | FTS5; portable under a read filter |
| MySQL | portable | portable |
| Mongo | portable | `$text` |
| IndexedDB, in-memory | portable | portable |

Provisioning builds the index while it holds the table against writes, as every index it builds; on a large
table, build it yourself first with `CREATE INDEX CONCURRENTLY` under the same name (`<model>_<index>`).

A vector index on Postgres is HNSW over `embedding::vector(n)`, or `halfvec` for 2,001 to 4,000 dimensions
(pgvector 0.7+). Above that, comparison is exact in the database. The
extension may be in any schema the role can use. Provisioning runs `CREATE EXTENSION IF
NOT EXISTS vector`; if the server refuses, the model works without it and, unless the index is
`portable`, a warning goes to `onProvisionError`.

## Build order

1. Text search through `PolicyBackend`.
2. `vector()` and `nearest()` with the plain scan.
3. pgvector.
4. Compact vectors, with the migration backfill.
5. The word list, on the same mechanism.

## Not in this round

- Cluster numbers next to the compact copy, which would let any engine skip most records through an
  ordinary index. This is the step that takes portable search past a few hundred thousand records.
- Native search on Mongo (Vector Search), SQLite (sqlite-vec) and D1 (Vectorize).
- `nearest()` in one request over a remote backend. Today the client pages through the compact copies.
- A binary stored form.
