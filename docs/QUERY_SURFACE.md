# Query surface: what the ORM covers, and what's still missing

This page maps the shapes a typical MongoDB application uses (translated subdocuments, discriminated
unions, arrays of objects, scalar-array membership, TTL / partial / unique / compound / text indexes)
to what the ORM supports, through the Mongo compat facade (`mongoCollection` from
`object-repository/compat/mongo`) and the native builders. See [REAL_WORLD_GAPS.md](REAL_WORLD_GAPS.md)
for application-level gaps.

## Supported

- **Filters:** equality, `$or`/`$and`/`$nor`, `$in`/`$nin`, `$ne`, `$gt/$gte/$lt/$lte`, `$exists`,
  `$size`, `$all`, `$elemMatch` (with a field sub-filter), `$not`, anchored literal `$regex` (prefix,
  suffix, substring search), date ranges.
- **Writes:** `$set`, `$unset`, `$inc`, `$mul`, `$push`/`$addToSet` (incl. `$each`) on scalar arrays,
  `$pull` by value or with `{ $in: [...] }`, `$pullAll`, `$currentDate`, upsert with `$setOnInsert`
  (`$inc`, `$push` and the others count where it inserts too), `findOneAndUpdate` before/after semantics.
- **Aggregation:** `$match` → `$group` with `$sum`/`$avg`/`$min`/`$max`/`$count` (facade, or native
  `groupBy`, which pushes down to SQL `GROUP BY`), plus `$sort`/`$skip`/`$limit`/`$count` stages:
  pushed onto the query before a `$group`, applied in memory after one.
- **Sorting:** by fields or computed values (`sort(lower(field("name")))`), with nulls placed first or last.
  SQL orders by a value that is text or a number on every row; Mongo through an aggregation. Where a field can hold
  values of several kinds (one the model doesn't declare, a path into an `embedded()` one), numbers come first, then
  texts, then arrays and objects, which have no order among themselves, then booleans.
- **Pagination:** keyset/cursor (`page()`, over nullable and computed keys too, and values of several kinds), skip/limit.
- **Schema:** unique / compound / TTL / partial / text indexes, including indexes over dotted paths into
  `embedded()` (a `jsonb` expression index on Postgres, a functional key part on MySQL, a
  `json_extract` index on SQLite), with unique ones enforced on every engine; and case-insensitive unique
  keys over text (`caseInsensitive: true`, ASCII folding). Discriminated-union
  subdocuments are modeled with `embedded()`.
- **Distinct counts:** `countDistinct`, pushed down as `COUNT(DISTINCT)` on SQL and `$addToSet` + size
  on Mongo.
- **Timezone-aware date bucketing:** `dateToString`/`year`/`hour(…, "Europe/Berlin")`, DST-aware on the
  reference and the SQL engines (which reduce a zoned part in memory) and pushed down on Mongo. A timezone
  there is none of is refused with a `TypeError` before a record is read (over the wire, as `INVALID_REQUEST`).
- **Operands of another kind:** arithmetic reads each operand as JavaScript's `Number()` does (text is the
  number it spells, true is 1, anything else 0), `concat` writes each as `String()` does, and values of two
  kinds are never equal and have no order. What an engine would compute otherwise, or refuse, is computed in
  memory over the rows the rest of the filter reads: arithmetic over a `text()` field, a `float()` in a
  `concat`, `coalesce(field("count"), "none")`. A date part or `dateToString` of a number no JavaScript Date
  reaches is null.
- **Case folding and casts in value expressions:** `lower`/`upper` (ASCII only, as
  `includesText(…, { caseInsensitive })`) and `toNumber`/`toInt` (strict: `" 12"` and `"12abc"` are null),
  in filters, group keys, projections, aggregates and computed patches. Case folding pushes down on every
  engine but pg-mem; a cast pushes down on SQL over a numeric value and on Mongo over text too.
- **Amounts and 64-bit integers in value expressions:** a `decimal()` or `bigint()` field is the number it holds in
  arithmetic, casts and comparisons (`gt(mul(field("price"), field("qty")), 100)`), beside another number
  (`coalesce(field("price"), 0)`), and its text in `concat`. That is
  computed in doubles, on SQL in memory; `inc`, `mul` by an integer, and `sum`/`min`/`max` of the field itself are
  exact. A computed patch into such a field is refused where a double doesn't hold the result exactly. In a plain
  filter, a comparand with more digits than the field takes is compared as the number it is (`lt("price", "9.995")`).
- **Folded text:** `fold(value)` and `includesText`/`startsWith`/`endsWith` with `{ fold: true }` drop case,
  accents and compatibility forms across Unicode ("Zoë", "ZOE" and "Ｚｏｅ" all match "zoe"). No engine
  computes that alike, so the folded condition runs in memory over the rows the rest of the filter reads
  in the store, on every engine; `onScan` reports it on SQL.
- **String functions:** `strLen`, `substr(value, start, count?)` and `replaceAll(value, find, replacement)`,
  counting and cutting in code points (an emoji is one character, as `char_length` and `$strLenCP`
  count) and matching exactly. Anything but text is null. Usable wherever a value expression is, and
  pushed down on SQLite, Postgres, MySQL and Mongo (4.4 or later for `replaceAll`) over a text value.
  `md5(value)` hashes text's UTF-8 bytes to 32 lowercase hex digits, pushed down on Postgres and MySQL
  and computed in memory elsewhere.
- **How much an expression may make:** in memory, a text of 4 million characters, and 256 million for all the
  records of a sort or a grouping together; past that it fails with a `ValidationError`. One that could make a text
  more than twenty times as long as what it is made of (`replaceAll` within `replaceAll`, one field joined to
  itself again and again) isn't left to a SQL database, and more than a hundred times a client is refused
  (`INVALID_REQUEST`). Nor
  is one left to it whose SQL would double with every level (a remainder by a remainder by …): it is computed in
  memory over the rows the rest of the filter reads. `onScan` reports both.
- **What else no store is asked for,** since it, or its answer, would take far more than the request and the records
  say, and what is computed in memory instead: group keys and sort keys that spell out more than 10,000 characters
  themselves; groups by more than twenty texts, `minText` and `maxText` included; on SQL, more than twenty `sum` or `avg`
  over fractions in one request (their every value is handed over), and a text of more than 200 characters replaced in
  others; and one as long looked for within others, or at their end.
- **Arithmetic is in doubles** on every engine, as in JavaScript: `mul(field("n"), field("m"))` past 2^63 is a large
  number, not an error of the database. Where Postgres or MySQL refuses a result over `float()` fields, past 1.8e308 say,
  the rows are read and it is computed in memory. (Not inside `orm.transaction` on Postgres, which a failed statement ends.)
- **Ranking window functions:** `windowed({ partitionBy }, w => ({ r: w.rank() }))` with
  `rowNumber`/`rank`/`denseRank`, pushed down as `ROW_NUMBER()/RANK()/DENSE_RANK() OVER (…)` on SQL.
- **Top-N per group:** `sort("createdAt", true).topPerGroup(3, { partitionBy: "author" })`, the first
  records of each group in the collection's order (ties broken by uuid). On SQL the cut happens in the
  store (`ROW_NUMBER()` under a filter), so the other records never leave it.
- **Text aggregates:** `minText`/`maxText` (code-point order, text only, `null` for none) and `collect`
  (the distinct text, number and boolean values, in a fixed order). `minText`/`maxText` over a text
  column push down as `MIN`/`MAX` on SQL and `$min`/`$max` on Mongo; `collect` is `$addToSet` on Mongo
  and reduced in memory on SQL.
- **Semi-joins in the store:** an `existsIn` / `notExistsIn` without `outer(…)`, keyed on two columns of one
  type (or the uuid and a text column), is `EXISTS (…)` in the same statement on Postgres, MySQL and SQLite,
  for a list or a count. Elsewhere, behind a `PolicyBackend`, and on pg-mem, the other model is read first.
- **Joins returning both sides:** `users.all().join(orders.all(), { uuid: "buyer" }, { left: true })`
  gives `[user, order | null]` pairs. On SQL one `JOIN` statement when the keys are columns of one type;
  elsewhere, and behind a `PolicyBackend`, one read of each side (the other in batches of keys).
- **Trees and threads:** `recurse({ uuid: "parent" }, { maxDepth, where })` walks descendants (or, with
  `{ parent: "uuid" }`, ancestors) breadth first with each record's depth: one `WITH RECURSIVE` statement
  on SQL, one read per level elsewhere and behind a `PolicyBackend`.
- **Search:** `search(query, { fields, limit })` and the filter `textSearch(fields, query)`: words,
  `"phrases"` and `-exclusions`, folded, ranked by `textScore`; matched in memory over the narrowed rows.
  Every word is required; `match: "any"` takes a record holding any of them, the rarest words counting most,
  for a question typed in full. Nothing else in a query is an operator: a title is typed as it is written
  (`Dune - Frank Herbert`, `trick or treat`, `rock & roll`). A remote client's search runs in the server's store
  where that has one (after the handshake).
  With `index` naming a declared `text` index (`{ fields, text: true, language }`), Postgres
  (`tsvector @@ tsquery`, a GIN index), Mongo (`$text`) and SQLite (FTS5, whole words, case
  and accents folded) search through it with their own matching and ranking (stemming by `language` on
  Postgres and Mongo), whole words only, ties by uuid, under the collection's filter and a `PolicyBackend`'s
  read rule. Each is asked for the words, phrases and exclusions of the query, in its own syntax, never for the
  text as typed. A phrase stands within one field. An excluded word takes no part in the ranking.
  Postgres ranks a record by how near the words are to each other for up to eight, and for more of them by how often
  it has each. An empty query
  finds every record, and one of punctuation alone none. Results then differ by engine: in stemming and stop words, in the ranking, in accents
  (Postgres compares them), and in what a stored text's words are, so that Postgres has `-19` for a word of
  "covid-19" and Mongo `5€` for one. On MySQL, IndexedDB, and SQLite under a read rule, it is the portable
  search, as for a query of more than 5,000 words. An
  index declared `portable: true` also stores each record's words, so that search reads only the records
  holding them ([VECTOR_SEARCH.md](VECTOR_SEARCH.md)).
- **Nearest vectors:** `nearest(field, vector, { limit, metric })` over a `vector({ dimensions })` field, best
  first with scores, under the collection's filter and read rules: pgvector on Postgres, compared in the
  application elsewhere, faster with an index declared `portable: "compact"`. See
  [VECTOR_SEARCH.md](VECTOR_SEARCH.md).
- **JSON tests:** `exists`, `size` and `contains` of a scalar push down on Postgres, MySQL and SQLite.

## Gaps and caveats

### 1. Aggregation beyond `$match`/`$group`
The facade's `aggregate()` handles `$match`, `$group`, `$sort`, `$skip`, `$limit` and `$count`; any
other stage throws `Unsupported aggregate stage`. Not supported: `$lookup`, `$facet`, `$unwind`,
`$project`/`$addFields` stages, `$merge`, and expression operators such as `$toString`/`$toDouble` and
`$indexOfArray`. Window functions are available natively through `windowed()`, but the facade does not
map `$setWindowFields` onto it. This is the largest area a Mongo analytics app can't port as-is.

### 2. Implicit array-element semantics (supported)
A scalar `eq`/`!=` against a declared `array()` field is rewritten to a membership (`contains`) check,
matching Mongo's `{ tags: 'vip' }`. `$in`/`$nin` on an `array()` field are the `or` of the member
`eq`s: a scalar member tests membership, an array member the whole array. `eq(field, [...])` compares
arrays and subdocuments exactly, in order and type-exactly, on every engine. `contains` with an array
value matches an element equal to it, never the whole field.

In a field nobody declared, or an `embedded()` one, an array is one value on every engine, Mongo included: no
scalar equals it, so `neq` and `notInList` match it. Look for an element with `contains` or `any`. (One exception:
on Mongo `isNull` and `isNotNull` take an array holding a null for a null in a field nobody declared, and on a path that
a declared index names.)

### 3. Nested filters into a subdocument (supported via `embedded()`)
A `json()` field is stored as an opaque string, so a dotted path can't traverse it. Declare the field
`embedded()` instead and `eq("paymentMethod.details.status", "active")` works on every engine, as does a
dotted patch key: `patch(id, { "paymentMethod.details.status": set("void") })` writes inside the value
(the Mongo facade still refuses a dotted `$set`, §5). `__proto__` is refused as a part of such a key.

### 4. Array-index and array-of-subdocs paths
`'items.0'` and `'items.sku'` don't resolve. Through a declared `array()` field such a path is refused,
in a filter or a sort, with an error pointing to `any("items", …)`. Through an `embedded()` value it is
not refused: a filter and a sort find no such field, on any engine. **On a path that a declared index names, Mongo
still looks into the array**, `doc.items.sku` in every element and `doc.xs.0` as the first, in a sort and in `isNull`,
`isNotNull` and `exists(path, false)`. Use `any("doc.items", eq("sku", …))` for "some element".

### 5. Update operators the facade rejects
Positional `$` updates and dot-path `$set` into nested documents.

### 6. `$push`/`$pull` on object-element arrays
`array()` accepts any JSON element, objects included (`array<{ sku: string; quantity: number }>()`),
and `push`/`addToSet`/`pull` of object, array, boolean and null elements give the same result on every
engine. A field declared `json()` is an opaque string the array operators can't touch.

### 7. Filter operators not mapped
`$type`, `$mod`, non-literal or diacritic-insensitive `$regex`, and `$where` throw rather than guess.

### 8. Runtime concerns outside the query language
- **TTL indexes** expire documents only on Mongo. Nothing sweeps expired rows on other backends.
- **`_id` isn't mapped** by the facade: filter on `uuid`, the single string identity field.
- **Transactions on Mongo** commit a batched unit as one flush (all or nothing) but aren't
  interactive: no read-your-writes inside the callback.
- Not supported: `distinct` at scale, change streams/`watch`, runtime `$text`, geo, collation, `hint()`,
  `$graphLookup`, `arrayFilters`.
