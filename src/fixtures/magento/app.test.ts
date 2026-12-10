/**
 * Magento 2 on object-repository — the application's own data-layer operations, replayed on every engine.
 *
 * Each case is taken from Magento's query code (magento/magento2 @ 20994ef879ae2c4e4c99c2b78f3eac3fd741d3ea;
 * the file is cited above the case) and labelled the way docs/QUERY_SURFACE.md does:
 *
 *   SUPPORTED — expressible with the public API; `onEveryEngine` holds every engine to the in-memory reference.
 *   GAP       — not expressible (or only with an unreasonable workaround). The test pins the workaround that
 *               does work (still on every engine where it can) and says what is missing.
 *
 * Bugs (expressible, but some engine or the reference is wrong) are reproduced in bugs.test.ts. Where a
 * SUPPORTED case had to avoid a buggy corner to stay green, the comment points at the bug.
 */
import { describe, it, expect } from "vitest";
import { useEngines, onEveryEngine } from "../../testing/engines.testutil.js";
import type { Backend } from "../../core/Backend.js";
import { RepositoryManager } from "../../repository/RepositoryManager.js";
import {
  and,
  or,
  eq,
  neq,
  gte,
  lte,
  lt,
  inList,
  notInList,
  between,
  startsWith,
  endsWith,
  includesText,
  isNull,
  isNotNull
} from "../../expressions/builders.js";
import { field, add, sub, mul, coalesce, cmp, switchExpr, dateToString } from "../../expressions/values.js";
import { inc } from "../../repository/patch.js";
import type { Expression } from "../../expressions/Expression.js";
import type { Model } from "../../repository/Repository.js";
import { integer } from "../../properties/factories.js";
import {
  defineStore,
  defineEav,
  defineCatalog,
  defineInventory,
  defineUrlRewrite,
  defineCustomer,
  defineSales,
  valueTable,
  DEFAULT_STORE_ID,
  ENTITY_TYPE,
  SCOPE,
  visitorKey,
  type BackendType,
  type ProductValueModels
} from "./models.js";

const engines = useEngines("mg_");

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Boot + shared seed data
// ─────────────────────────────────────────────────────────────────────────────────────────────

async function boot<M>(backend: Backend, define: (orm: RepositoryManager) => M, options: { readThrough?: boolean } = {}): Promise<{ orm: RepositoryManager; m: M }> {
  const orm = new RepositoryManager({ ...options, backend });
  const m = define(orm);
  await orm.ready();
  return { orm, m };
}

const catalogModels = (orm: RepositoryManager) => ({ ...defineStore(orm), ...defineEav(orm), ...defineCatalog(orm) });
type CatalogModels = ReturnType<typeof catalogModels>;

const byNum = <T>(key: (row: T) => number) => (a: T, b: T) => key(a) - key(b);

async function seedStores(m: ReturnType<typeof defineStore>) {
  const stores = [
    { store_id: 0, code: "admin", website_id: 0, group_id: 0, name: "Admin", timezone: "UTC" },
    { store_id: 1, code: "default", website_id: 1, group_id: 1, name: "Default Store View", timezone: "America/Los_Angeles" },
    { store_id: 2, code: "de", website_id: 1, group_id: 1, name: "Deutsch", sort_order: 1, timezone: "Europe/Berlin" },
    { store_id: 3, code: "uk", website_id: 2, group_id: 2, name: "UK", timezone: "Europe/London" }
  ];
  for (const s of stores) m.store.save(m.store.createInstance({ uuid: `s:${s.store_id}`, ...s }));
  await m.store.persist();
}

/** Product EAV attributes as Magento's catalog setup installs them (ids from a stock install). */
const ATTR = {
  name: { attribute_id: 73, backend_type: "varchar", is_global: SCOPE.store, frontend_input: "text" },
  url_key: { attribute_id: 121, backend_type: "varchar", is_global: SCOPE.store, frontend_input: "text" },
  status: { attribute_id: 97, backend_type: "int", is_global: SCOPE.website, frontend_input: "select" },
  visibility: { attribute_id: 99, backend_type: "int", is_global: SCOPE.store, frontend_input: "select" },
  color: { attribute_id: 93, backend_type: "int", is_global: SCOPE.global, frontend_input: "select" },
  size: { attribute_id: 144, backend_type: "int", is_global: SCOPE.global, frontend_input: "select" },
  price: { attribute_id: 77, backend_type: "decimal", is_global: SCOPE.global, frontend_input: "price" },
  description: { attribute_id: 75, backend_type: "text", is_global: SCOPE.store, frontend_input: "textarea" }
} as const satisfies Record<string, { attribute_id: number; backend_type: BackendType; is_global: number; frontend_input: string }>;
type AttrCode = keyof typeof ATTR;

async function seedAttributes(m: CatalogModels) {
  for (const [code, a] of Object.entries(ATTR)) {
    m.eavAttribute.save(
      m.eavAttribute.createInstance({ uuid: `a:${a.attribute_id}`, entity_type_id: ENTITY_TYPE.product, attribute_code: code, frontend_label: code, is_user_defined: false, ...a })
    );
  }
  await m.eavAttribute.persist();
}

/** Queue one EAV value row, keyed (entity_id, attribute_id, store_id) like Magento's unique key. */
function setValue(m: ProductValueModels, code: AttrCode, entity_id: number, store_id: number, value: unknown) {
  const a = ATTR[code];
  const repo = valueTable(m, a.backend_type);
  repo.save(repo.createInstance({ uuid: `${entity_id}:${a.attribute_id}:${store_id}`, entity_id, attribute_id: a.attribute_id, store_id, value }));
}

function addProduct(m: CatalogModels, entity_id: number, sku: string, type_id: "simple" | "configurable" = "simple", attribute_set_id = 4) {
  m.product.save(m.product.createInstance({ uuid: `p:${entity_id}`, entity_id, sku, type_id, attribute_set_id }));
}

/**
 * Eav/Model/ResourceModel/ReadHandler::execute — one SELECT per backend table
 * (`entity_id = ? AND attribute_id IN (?) AND store_id IN (0, :store)`), UNION ALL, ORDER BY store_id; later
 * (store-specific) rows overwrite the default, except for a global attribute, whose store rows are ignored.
 */
async function loadAttributes(m: ProductValueModels, entityId: number, storeId: number, codes: AttrCode[]) {
  const data: Record<string, unknown> = {};
  const types = [...new Set(codes.map((c) => ATTR[c].backend_type))];
  for (const type of types) {
    const ofType = codes.filter((c) => ATTR[c].backend_type === type);
    const rows = await valueTable(m, type)
      .all()
      .filter(and(eq("entity_id", entityId), inList("attribute_id", ofType.map((c) => ATTR[c].attribute_id)), inList("store_id", [DEFAULT_STORE_ID, storeId])))
      .sort("store_id")
      .list();
    for (const row of rows) {
      const code = ofType.find((c) => ATTR[c].attribute_id === row.attribute_id)!;
      const global = ATTR[code].is_global === SCOPE.global;
      if (row.store_id === DEFAULT_STORE_ID || !global) data[code] = row.value;
    }
  }
  return data;
}

/** A catalog with stores, attributes and four products carrying store-scoped values. */
async function seedCatalog(m: CatalogModels) {
  await seedStores(m);
  await seedAttributes(m);
  addProduct(m, 1, "24-MB01");
  addProduct(m, 2, "24-MB04");
  addProduct(m, 3, "24-WB04");
  addProduct(m, 4, "24-UG06");
  await m.product.persist();
  // name: default (store 0) + a German override for two products
  setValue(m, "name", 1, 0, "Joust Duffle Bag");
  setValue(m, "name", 1, 2, "Joust Reisetasche");
  setValue(m, "name", 2, 0, "Strive Shoulder Pack");
  setValue(m, "name", 3, 0, "Overnight Duffle");
  setValue(m, "name", 3, 2, "Übernachtungstasche");
  setValue(m, "name", 4, 0, "Affirm Water Bottle");
  setValue(m, "status", 1, 0, 1);
  setValue(m, "status", 2, 0, 1);
  setValue(m, "status", 2, 2, 2); // disabled on the German store view
  setValue(m, "visibility", 1, 0, 4);
  setValue(m, "price", 1, 0, 34);
  setValue(m, "price", 1, 2, 30); // a stale store row for a GLOBAL attribute: must be ignored on read
  setValue(m, "description", 1, 0, "<p>The sporty Joust Duffle Bag can't be beat.</p>");
  setValue(m, "description", 1, 2, "<p>Die sportliche Joust-Reisetasche — unschlagbar. 🏋️</p>");
  await m.productVarchar.persist();
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// EAV
// ─────────────────────────────────────────────────────────────────────────────────────────────

describe("EAV metadata and values", () => {
  // SUPPORTED — Eav/etc/db_schema.xml: UNIQUE EAV_ATTRIBUTE_ENTITY_TYPE_ID_ATTRIBUTE_CODE (entity_type_id, attribute_code).
  // Product and category both have a `name` attribute; a second product `name` must be refused.
  onEveryEngine(engines, "SUPPORTED eav_attribute: composite unique (entity_type_id, attribute_code)", async (backend) => {
    const { m } = await boot(backend, catalogModels);
    await seedAttributes(m);
    m.eavAttribute.save(
      m.eavAttribute.createInstance({ uuid: "a:45", attribute_id: 45, entity_type_id: ENTITY_TYPE.category, attribute_code: "name", backend_type: "varchar" })
    );
    await m.eavAttribute.persist();
    let duplicateRejected = false;
    m.eavAttribute.save(
      m.eavAttribute.createInstance({ uuid: "a:999", attribute_id: 999, entity_type_id: ENTITY_TYPE.product, attribute_code: "name", backend_type: "varchar" })
    );
    try {
      await m.eavAttribute.persist();
    } catch {
      duplicateRejected = true;
    }
    const names = (await m.eavAttribute.all().filter(eq("attribute_code", "name")).sort("entity_type_id").list()).map((a) => [a.entity_type_id, a.attribute_id]);
    expect({ duplicateRejected, names }).toEqual({ duplicateRejected: true, names: [[3, 45], [4, 73]] });
    return { duplicateRejected, names };
  });

  // SUPPORTED — Eav/Model/ResourceModel/Entity/Attribute/Collection::setAttributeSetFilter (JOIN eav_entity_attribute,
  // ORDER BY entity_attribute.sort_order) + Attribute/Group/Collection::setSortOrder: the admin product form layout.
  // No JOIN: two filtered, sorted reads and an IN lookup, stitched in the application.
  onEveryEngine(engines, "SUPPORTED attribute set layout: groups by sort_order, attributes by sort_order", async (backend) => {
    const { m } = await boot(backend, catalogModels);
    await seedAttributes(m);
    const groups = [
      { attribute_group_id: 7, attribute_set_id: 4, attribute_group_name: "Product Details", attribute_group_code: "product-details", sort_order: 10 },
      { attribute_group_id: 8, attribute_set_id: 4, attribute_group_name: "Content", attribute_group_code: "content", sort_order: 20 },
      { attribute_group_id: 9, attribute_set_id: 9, attribute_group_name: "Product Details", attribute_group_code: "product-details", sort_order: 10 }
    ];
    for (const g of groups) m.eavAttributeGroup.save(m.eavAttributeGroup.createInstance({ uuid: `g:${g.attribute_group_id}`, ...g }));
    const membership: Array<[number, number, AttrCode, number]> = [
      [4, 7, "name", 1],
      [4, 7, "price", 3],
      [4, 7, "status", 2],
      [4, 8, "description", 1],
      [4, 7, "visibility", 4],
      [9, 9, "name", 1] // another set: must not leak in
    ];
    for (const [set, group, code, sort] of membership) {
      const attribute_id = ATTR[code].attribute_id;
      m.eavEntityAttribute.save(
        m.eavEntityAttribute.createInstance({ uuid: `ea:${set}:${attribute_id}`, entity_type_id: 4, attribute_set_id: set, attribute_group_id: group, attribute_id, sort_order: sort })
      );
    }
    await m.eavEntityAttribute.persist();

    const setGroups = await m.eavAttributeGroup.all().filter(eq("attribute_set_id", 4)).sort("sort_order").list();
    const entries = await m.eavEntityAttribute.all().filter(eq("attribute_set_id", 4)).sort("sort_order").list();
    const attributes = await m.eavAttribute.all().filter(inList("attribute_id", entries.map((e) => e.attribute_id))).list();
    const code = new Map(attributes.map((a) => [a.attribute_id, a.attribute_code]));
    const layout = setGroups.map((g) => ({
      group: g.attribute_group_code,
      attributes: entries.filter((e) => e.attribute_group_id === g.attribute_group_id).map((e) => code.get(e.attribute_id))
    }));
    expect(layout).toEqual([
      { group: "product-details", attributes: ["name", "status", "price", "visibility"] },
      { group: "content", attributes: ["description"] }
    ]);
    return layout;
  });

  // SUPPORTED — Eav/Model/ResourceModel/ReadHandler::execute: per-backend-table SELECT … store_id IN (0, :store)
  // ORDER BY store_id, store row overrides default, global attributes read store 0 only. One query per value
  // model instead of a UNION ALL (the ORM can't union across models), otherwise identical.
  onEveryEngine(engines, "SUPPORTED EAV load: store view falls back to the default (store 0) row per attribute", async (backend) => {
    const { m } = await boot(backend, catalogModels);
    await seedCatalog(m);
    const codes: AttrCode[] = ["name", "status", "visibility", "price", "description"];
    const loaded = {
      default: await loadAttributes(m, 1, 1, codes), // store 1 has no overrides → all defaults
      german: await loadAttributes(m, 1, 2, codes), // name/description overridden; price is global → 34, not 30
      disabledInGerman: await loadAttributes(m, 2, 2, ["name", "status"])
    };
    expect(loaded.default).toMatchObject({ name: "Joust Duffle Bag", status: 1, visibility: 4, price: 34 });
    expect(loaded.german).toMatchObject({ name: "Joust Reisetasche", status: 1, visibility: 4, price: 34 });
    expect(loaded.german.description).toContain("🏋️");
    expect(loaded.disabledInGerman).toEqual({ name: "Strive Shoulder Pack", status: 2 });
    return loaded;
  });

  // SUPPORTED — Eav/Model/ResourceModel/AttributePersistor: processInserts is INSERT IGNORE, processUpdates an
  // UPDATE by (entity, attribute, store), processDeletes (the admin "Use Default Value" checkbox) deletes the
  // store row so reads fall back again. INSERT IGNORE → upsert with only setOnInsert; UPDATE → upsert `set`.
  // (create({ onConflict: "ignore" }) is the closer primitive but only exists on in-memory/SQLite — see the GAP below.)
  onEveryEngine(engines, "SUPPORTED AttributePersistor: insert-ignore / update by natural key, 'use default' deletes the store row", async (backend) => {
    const { m } = await boot(backend, catalogModels);
    await seedCatalog(m);
    const key = (store_id: number) => and(eq("entity_id", 4), eq("attribute_id", ATTR.name.attribute_id), eq("store_id", store_id));
    // INSERT IGNORE twice: the first inserts, the second leaves the row alone.
    await m.productVarchar.upsert(key(2), { setOnInsert: { entity_id: 4, attribute_id: 73, store_id: 2, value: "Trinkflasche" } });
    await m.productVarchar.upsert(key(2), { setOnInsert: { entity_id: 4, attribute_id: 73, store_id: 2, value: "IGNORED" } });
    const afterInsert = await loadAttributes(m, 4, 2, ["name"]);
    await m.productVarchar.upsert(key(2), { set: { value: "Affirm Trinkflasche" } });
    const afterUpdate = await loadAttributes(m, 4, 2, ["name"]);
    const rowsPerKey = await m.productVarchar.all().filter(key(2)).count();
    // "Use Default Value": processDeletes → DELETE … WHERE entity_id AND attribute_id AND store_id
    for (const row of await m.productVarchar.all().filter(key(2)).list()) m.productVarchar.remove(row);
    await m.productVarchar.persist();
    const afterUseDefault = await loadAttributes(m, 4, 2, ["name"]);
    const result = { afterInsert, afterUpdate, rowsPerKey, afterUseDefault };
    expect(result).toEqual({ afterInsert: { name: "Trinkflasche" }, afterUpdate: { name: "Affirm Trinkflasche" }, rowsPerKey: 1, afterUseDefault: { name: "Affirm Water Bottle" } });
    return result;
  });

  // GAP — Catalog/Model/ResourceModel/Collection/AbstractCollection::_joinAttributeToSelect: in a store view,
  // `addAttributeToFilter('name', ['like' => '%tasche%'])` joins the default row and LEFT JOINs the store row and
  // filters on IF(t_s.value_id > 0, t_s.value, t_d.value). Missing: a join / correlated "store row else default
  // row" expression across rows of one model. Workaround (pinned): three queries — store hits, the set of
  // entities that HAVE a store row, and default hits NOT IN that set. The NOT IN list grows with every
  // store-view override in the catalog, so it does not scale the way the single SQL statement does.
  onEveryEngine(engines, "GAP addAttributeToFilter with store fallback → 3 queries + NOT IN (no join)", async (backend) => {
    const { m } = await boot(backend, catalogModels);
    await seedCatalog(m);
    const nameIn = (store_id: number) => and(eq("attribute_id", ATTR.name.attribute_id), eq("store_id", store_id));
    const filterByName = async (storeId: number, needle: string) => {
      const match = includesText("value", needle, { caseInsensitive: true });
      const storeHits = await m.productVarchar.all().filter(and(nameIn(storeId), match)).list();
      const overridden = (await m.productVarchar.all().filter(nameIn(storeId)).list()).map((r) => r.entity_id);
      const defaultHits = await m.productVarchar.all().filter(and(nameIn(DEFAULT_STORE_ID), match, notInList("entity_id", overridden))).list();
      return [...storeHits, ...defaultHits].map((r) => r.entity_id).sort((a, b) => a - b);
    };
    const result = {
      germanTasche: await filterByName(2, "tasche"), // 1 (store row), 3 (store row "Übernachtungstasche")
      germanDuffle: await filterByName(2, "duffle"), // neither: 1 and 3 are overridden in German
      defaultDuffle: await filterByName(1, "duffle") // 1 and 3 through the default rows
    };
    expect(result).toEqual({ germanTasche: [1, 3], germanDuffle: [], defaultDuffle: [1, 3] });
    return result;
  });

  // GAP — Catalog/Model/ResourceModel/Product/Collection::addAttributeToSort (→ the same store/default join) +
  // setPageSize/setCurPage: sort a store view's product grid by the effective name and take a page. Without a
  // join the sort key isn't in the product model, so nothing can push down: every name row of both scopes is
  // fetched and merged/sorted/paged in memory.
  onEveryEngine(engines, "GAP addAttributeToSort(name) with store fallback + LIMIT → fetch all, sort in memory", async (backend) => {
    const { m } = await boot(backend, catalogModels);
    await seedCatalog(m);
    const rows = await m.productVarchar.all().filter(and(eq("attribute_id", ATTR.name.attribute_id), inList("store_id", [0, 2]))).sort("store_id").list();
    const effective = new Map<number, string>();
    for (const row of rows) effective.set(row.entity_id, row.value as string);
    const sorted = [...effective].sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0] - b[0]));
    const result = { page1: sorted.slice(0, 2), page2: sorted.slice(2, 4), fetchedRows: rows.length };
    expect(result.page1.map(([id]) => id)).toEqual([4, 1]); // Affirm…, Joust Reisetasche (German override)
    return result;
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// GAP — insert-if-absent (INSERT IGNORE / insertOnDuplicate) is not portable
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("GAP insert-only writes", () => {
  // Magento leans on INSERT IGNORE (AttributePersistor::processInserts) and INSERT … ON DUPLICATE KEY UPDATE
  // (Category::_saveCategoryProducts, DbStorage::upsertMultiple). `create(data, { onConflict: "ignore" })` is
  // documented for in-memory and SQLite only (README "Insert-only writes"); Postgres/MySQL/Mongo/IndexedDB
  // throw. The portable substitute is `upsert`, which on SQL is read-then-write (not atomic against another
  // writer). Pinned on the reference (works) and pg-mem (throws) — no live server needed.
  it("GAP create({ onConflict }) works on the reference, throws on Postgres", async () => {
    const run = async (backend: Backend) => {
      const { m } = await boot(backend, catalogModels);
      try {
        const first = await m.productVarchar.create({ uuid: "4:73:2", entity_id: 4, attribute_id: 73, store_id: 2, value: "a" }, { onConflict: "ignore" });
        const second = await m.productVarchar.create({ uuid: "4:73:2", entity_id: 4, attribute_id: 73, store_id: 2, value: "b" }, { onConflict: "ignore" });
        return [first.inserted, second.inserted];
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(await run(engines.reference())).toEqual([true, false]);
    const pgMem = await engines.list.find((e) => e.name === "Postgres (pg-mem)")!.open();
    expect(await run(pgMem!)).toMatch(/needs a backend with insert-only writes/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Configurable products
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Parent MH01 (20) with four simple children over size × color, options with per-store labels. */
async function seedConfigurable(m: CatalogModels) {
  await seedStores(m);
  await seedAttributes(m);
  addProduct(m, 20, "MH01", "configurable");
  const children: Array<[number, string, number, number]> = [
    [21, "MH01-XS-Black", 167, 49],
    [22, "MH01-XS-Gray", 167, 52],
    [23, "MH01-S-Black", 168, 49],
    [24, "MH01-S-Gray", 168, 52]
  ];
  for (const [id, sku, size, color] of children) {
    addProduct(m, id, sku);
    setValue(m, "size", id, 0, size);
    setValue(m, "color", id, 0, color);
  }
  for (const [option_id, attribute_id, sort_order] of [
    [167, 144, 1],
    [168, 144, 2],
    [49, 93, 2],
    [52, 93, 1]
  ]) {
    m.eavAttributeOption.save(m.eavAttributeOption.createInstance({ uuid: `o:${option_id}`, option_id, attribute_id, sort_order }));
  }
  for (const [option_id, store_id, value] of [
    [167, 0, "XS"],
    [168, 0, "S"],
    [49, 0, "Black"],
    [52, 0, "Gray"],
    [49, 2, "Schwarz"] // Gray has no German label → falls back
  ] as const) {
    m.eavAttributeOptionValue.save(m.eavAttributeOptionValue.createInstance({ uuid: `ov:${option_id}:${store_id}`, option_id, store_id, value }));
  }
  m.superAttribute.save(m.superAttribute.createInstance({ uuid: "sa:20:144", product_id: 20, attribute_id: 144, position: 0 }));
  m.superAttribute.save(m.superAttribute.createInstance({ uuid: "sa:20:93", product_id: 20, attribute_id: 93, position: 1 }));
  await m.product.persist();
}

/** ConfigurableProduct/Model/ResourceModel/Product/Type/Configurable::saveProducts — diff the link set. */
async function saveConfigurableChildren(m: CatalogModels, parentId: number, productIds: number[]) {
  const existing = await m.superLink.all().filter(eq("parent_id", parentId)).list();
  const existingIds = existing.map((l) => l.product_id);
  for (const id of productIds.filter((p) => !existingIds.includes(p))) {
    m.superLink.save(m.superLink.createInstance({ uuid: `sl:${id}:${parentId}`, product_id: id, parent_id: parentId }));
  }
  for (const link of existing.filter((l) => !productIds.includes(l.product_id))) m.superLink.remove(link);
  await m.superLink.persist();
}

describe("Configurable products (super_link / super_attribute)", () => {
  // SUPPORTED — Configurable::saveProducts (insert new links, delete dropped ones), getChildrenIds
  // (super_link JOIN product e ON e.required_options = 0), getParentIdsByChild.
  onEveryEngine(engines, "SUPPORTED saveProducts diff, getChildrenIds (required_options = 0), getParentIdsByChild", async (backend) => {
    const { m } = await boot(backend, catalogModels);
    await seedConfigurable(m);
    await saveConfigurableChildren(m, 20, [21, 22, 23]);
    await saveConfigurableChildren(m, 20, [22, 23, 24]); // 21 unlinked, 24 linked
    // child 23 has required custom options → excluded by getChildrenIds' join condition
    const child23 = (await m.product.all().filter(eq("entity_id", 23)).list())[0]!;
    m.product.save({ ...child23, required_options: true });
    await m.product.persist();
    const linked = (await m.superLink.all().filter(eq("parent_id", 20)).list()).map((l) => l.product_id);
    const eligible = await m.product.all().filter(and(inList("entity_id", linked), eq("required_options", false))).list();
    const parentsOf24 = (await m.superLink.all().filter(inList("product_id", [24])).list()).map((l) => l.parent_id);
    const result = { linked: linked.sort(), childrenIds: eligible.map((p) => p.entity_id).sort(), parentsOf24 };
    expect(result).toEqual({ linked: [22, 23, 24], childrenIds: [22, 24], parentsOf24: [20] });
    return result;
  });

  // GAP — ConfigurableProduct/Model/ResourceModel/Attribute/OptionSelectBuilder::getSelect: ONE statement joining
  // super_attribute ⋈ product ⋈ super_link ⋈ eav_attribute ⋈ product(child) ⋈ product_entity_int(store 0) ⟕
  // eav_attribute_option ⟕ option_value(store) ⟕ option_value(default), IFNULL(store label, default label),
  // ORDER BY attribute_option.sort_order. Missing: joins. Workaround (pinned): six dependent round trips stitched
  // in memory — correct on every engine, but N sequential queries per configurable attribute on a PDP.
  onEveryEngine(engines, "GAP configurable option select (7-way join) → six stitched queries", async (backend) => {
    const { m } = await boot(backend, catalogModels);
    await seedConfigurable(m);
    await saveConfigurableChildren(m, 20, [21, 22, 23, 24]);
    const optionsFor = async (parentId: number, attributeCode: AttrCode, storeId: number) => {
      const attributeId = ATTR[attributeCode].attribute_id;
      const sa = await m.superAttribute.all().filter(and(eq("product_id", parentId), eq("attribute_id", attributeId))).list();
      if (!sa.length) return [];
      const childIds = (await m.superLink.all().filter(eq("parent_id", parentId)).list()).map((l) => l.product_id);
      const children = await m.product.all().filter(inList("entity_id", childIds)).list();
      const values = await m.productInt.all().filter(and(eq("attribute_id", attributeId), eq("store_id", 0), inList("entity_id", childIds))).list();
      const optionIds = [...new Set(values.map((v) => v.value as number))];
      const options = await m.eavAttributeOption.all().filter(inList("option_id", optionIds)).list();
      const labels = await m.eavAttributeOptionValue.all().filter(and(inList("option_id", optionIds), inList("store_id", [0, storeId]))).list();
      const sortOf = new Map(options.map((o) => [o.option_id, o.sort_order]));
      const label = (optionId: number, store: number) => labels.find((l) => l.option_id === optionId && l.store_id === store)?.value ?? null;
      return values
        .map((v) => ({
          sku: children.find((c) => c.entity_id === v.entity_id)!.sku,
          attribute_code: attributeCode,
          value_index: v.value as number,
          option_title: label(v.value as number, storeId) ?? label(v.value as number, 0),
          default_title: label(v.value as number, 0)
        }))
        .sort((a, b) => sortOf.get(a.value_index)! - sortOf.get(b.value_index)! || (a.sku < b.sku ? -1 : 1));
    };
    const result = { colorDe: await optionsFor(20, "color", 2), sizeDefault: await optionsFor(20, "size", 1) };
    // Gray (sort_order 1) before Black (2); German label for Black, default label for Gray
    expect(result.colorDe.map((o) => o.option_title)).toEqual(["Gray", "Gray", "Schwarz", "Schwarz"]);
    expect(result.sizeDefault.map((o) => o.option_title)).toEqual(["XS", "XS", "S", "S"]);
    return result;
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Category tree (materialized path)
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Catalog/Model/ResourceModel/Category::_beforeSave/_getMaxPosition/_afterSave for a new category: position =
 * MAX(position) of `path LIKE parent/% AND level = :level` + 1, level = count(parent path ids), children_count + 1
 * on every ancestor (UPDATE … SET children_count = children_count + 1 WHERE entity_id IN (path ids)), then the
 * path gets the new id appended.
 */
async function createCategory(m: CatalogModels, entity_id: number, parentPath: string, name: string) {
  const pathIds = parentPath.split("/").map(Number);
  const level = pathIds.length;
  const { max } = await m.category
    .all()
    .filter(and(startsWith("path", `${parentPath}/`), eq("level", level)))
    .aggregate((a) => ({ max: a.max("position") }));
  m.category.save(
    m.category.createInstance({ uuid: `c:${entity_id}`, entity_id, parent_id: pathIds.at(-1)!, path: `${parentPath}/${entity_id}`, level, position: (max || 0) + 1, name })
  );
  await m.category.persist();
  await m.category.patchWhere(inList("entity_id", pathIds), { children_count: inc(1) });
}

async function seedTree(m: CatalogModels) {
  m.category.save(m.category.createInstance({ uuid: "c:1", entity_id: 1, parent_id: 0, path: "1", level: 0, position: 0, name: "Root Catalog" }));
  await m.category.persist();
  await createCategory(m, 2, "1", "Default Category");
  await createCategory(m, 3, "1/2", "Gear");
  await createCategory(m, 4, "1/2/3", "Bags");
  await createCategory(m, 5, "1/2/3", "Fitness Equipment");
  await createCategory(m, 6, "1/2/3", "Watches");
  await createCategory(m, 7, "1/2", "Men");
  await createCategory(m, 8, "1/2/7", "Tops");
  await createCategory(m, 9, "1/2/7/8", "Jackets");
  await createCategory(m, 10, "1/2/7/8", "Hoodies & Sweatshirts");
}

const treeSnapshot = async (m: CatalogModels) =>
  (await m.category.all().sort("entity_id").list()).map(
    (c): [number, string, number, number, number, number] => [c.entity_id, c.path, c.level, c.position, c.children_count, c.parent_id]
  );

describe("Category tree (materialized path)", () => {
  // SUPPORTED — Category::_beforeSave/_getMaxPosition/_afterSave (see createCategory): MAX() aggregate under a
  // prefix filter, materialized path + level, and the ancestors' children_count bumped with a set-based update.
  onEveryEngine(engines, "SUPPORTED create: path/level, position = MAX(sibling position) + 1, ancestors' children_count + 1", async (backend) => {
    const { m } = await boot(backend, catalogModels);
    await seedTree(m);
    const tree = await treeSnapshot(m);
    expect(tree.find(([id]) => id === 6)).toEqual([6, "1/2/3/6", 3, 3, 0, 3]); // third child of Gear
    expect(tree.find(([id]) => id === 1)).toEqual([1, "1", 0, 0, 9, 0]); // root counts all 9 descendants
    return tree;
  });

  // SUPPORTED — Category::getChildren (path LIKE 'p/%' [AND level <= L+1]), getAllChildren, getParentIds (explode
  // path), Category/Tree::loadBreadcrumbsArray (entity_id IN (path ids) ORDER BY LENGTH(path) → by level),
  // Category::getCategoryWithChildren (path LIKE '%/{id}' OR path LIKE '%/{id}/%'). Magento orders that last one
  // BY path; here it is ordered by level, position — ORDER BY path disagrees on Postgres (bugs.test.ts).
  onEveryEngine(engines, "SUPPORTED subtree (LIKE 'path/%'), direct children (level), ancestors/breadcrumbs (IN path ids)", async (backend) => {
    const { m } = await boot(backend, catalogModels);
    await seedTree(m);
    const men = (await m.category.all().filter(eq("entity_id", 7)).list())[0]!;
    const ids = (rows: Array<{ entity_id: number }>) => rows.map((r) => r.entity_id);
    const recursive = await m.category.all().filter(and(startsWith("path", `${men.path}/`), eq("is_active", true))).sort("entity_id").list();
    const direct = await m.category.all().filter(and(startsWith("path", `${men.path}/`), lte("level", men.level + 1))).sort("position").list();
    const jackets = (await m.category.all().filter(eq("entity_id", 9)).list())[0]!;
    const parentIds = jackets.path.split("/").map(Number).filter((id) => id !== jackets.entity_id);
    const breadcrumbs = await m.category.all().filter(inList("entity_id", parentIds.slice(1))).sort("level").list();
    const withChildren = await m.category.all().filter(or(endsWith("path", "/3"), includesText("path", "/3/"))).sort("level").sort("position").list();
    const result = {
      recursive: ids(recursive),
      allChildren: [men.entity_id, ...ids(recursive)],
      direct: ids(direct),
      parentIds,
      breadcrumbs: breadcrumbs.map((c) => c.name),
      withChildren: ids(withChildren)
    };
    expect(result).toEqual({
      recursive: [8, 9, 10],
      allChildren: [7, 8, 9, 10],
      direct: [8],
      parentIds: [1, 2, 7, 8],
      breadcrumbs: ["Default Category", "Men", "Tops"],
      withChildren: [3, 4, 5, 6]
    });
    return result;
  });

  // GAP — Category::changeParent + _processPositions (inside the transaction Category::move opens):
  //   children_count -= n on old ancestors, += n on new ones; positions closed up under the old parent and opened
  //   under the new one; then ONE statement rewrites the whole subtree:
  //   UPDATE … SET path = REPLACE(path, 'old/', 'new/'), level = level + Δ WHERE path LIKE 'old/%'.
  // Missing: a string REPLACE/SUBSTRING value expression (only concat exists), so the subtree path can't be
  // rewritten server-side; and patch/patchWhere refuse to run inside a transaction on in-memory, IndexedDB,
  // SQLite and Mongo (write-batching), so the counters can't use inc() there either. Workaround (pinned): read
  // every affected row inside orm.transaction and save each one — O(subtree) round trips instead of one UPDATE.
  onEveryEngine(engines, "GAP move subtree: REPLACE(path) not expressible → read + save every row in a transaction", async (backend) => {
    const { orm, m } = await boot(backend, catalogModels);
    await seedTree(m);
    const moveCategory = async (id: number, newParentId: number, afterCategoryId: number | null) => {
      await orm.transaction(async (tx) => {
        const cats = tx.repository<typeof m.category>("mg_catalog_category_entity");
        const rows = async (filter: Expression) => (await cats.all().filter(filter).list()).map((c) => ({ ...c })); // plain snapshots
        const [category] = await rows(eq("entity_id", id));
        const [newParent] = await rows(eq("entity_id", newParentId));
        if (newParent!.path.split("/").includes(String(id))) throw new Error("A category cannot be assigned to one of its own descendants.");
        // Accumulate every change as plain data first: re-querying an identity-mapped instance refreshes it from
        // the store, so editing instances across several overlapping queries would silently drop edits.
        const changes = new Map<number, { children_count?: number; position?: number; path?: string; level?: number; parent_id?: number }>();
        const change = (entityId: number) => changes.get(entityId) ?? changes.set(entityId, {}).get(entityId)!;
        const moved = category!.children_count + 1;
        for (const c of await rows(inList("entity_id", category!.path.split("/").map(Number).filter((x) => x !== id)))) {
          change(c.entity_id).children_count = (change(c.entity_id).children_count ?? c.children_count) - moved;
        }
        for (const c of await rows(inList("entity_id", newParent!.path.split("/").map(Number)))) {
          change(c.entity_id).children_count = (change(c.entity_id).children_count ?? c.children_count) + moved;
        }
        for (const c of await rows(and(eq("parent_id", category!.parent_id), gte("position", category!.position + 1)))) change(c.entity_id).position = c.position - 1;
        const position = afterCategoryId ? (await rows(eq("entity_id", afterCategoryId)))[0]!.position + 1 : 1;
        for (const c of await rows(and(eq("parent_id", newParentId), gte("position", position)))) {
          if (c.entity_id !== id) change(c.entity_id).position = (change(c.entity_id).position ?? c.position) + 1;
        }
        const newPath = `${newParent!.path}/${id}`;
        const disposition = newParent!.level + 1 - category!.level;
        for (const c of await rows(startsWith("path", `${category!.path}/`))) {
          // the REPLACE(path, 'old/', 'new/') Magento does in SQL, done row by row
          Object.assign(change(c.entity_id), { path: newPath + c.path.slice(category!.path.length), level: c.level + disposition });
        }
        Object.assign(change(id), { path: newPath, level: newParent!.level + 1, position, parent_id: newParentId });
        for (const c of await cats.all().filter(inList("entity_id", [...changes.keys()])).list()) cats.save(Object.assign(c, changes.get(c.entity_id)));
      });
    };
    await moveCategory(8, 3, 4); // Men/Tops (with Jackets, Hoodies) → Gear, after Bags
    let cycleRefused = false;
    try {
      await moveCategory(3, 9, null); // Gear under its own descendant Jackets
    } catch {
      cycleRefused = true;
    }
    const tree = await treeSnapshot(m);
    expect(cycleRefused).toBe(true);
    // Tops moved under Gear after Bags: Gear's children 4 (1), 8 (2), 5 (3), 6 (4); Men lost 3 descendants
    expect(tree.filter(([, , , , , parent]) => parent === 3).map(([id, , , pos]) => [id, pos]).sort(byNum((r) => r[1]!))).toEqual([[4, 1], [8, 2], [5, 3], [6, 4]]);
    expect(tree.find(([id]) => id === 9)).toEqual([9, "1/2/3/8/9", 4, 1, 0, 8]);
    expect(tree.find(([id]) => id === 7)![4]).toBe(0);
    return { tree, cycleRefused };
  });

  // GAP — the naive port of changeParent's two counter updates (old ancestors −n, new ancestors +n), done on
  // instances: a re-query REFRESHES identity-mapped instances from the store (Repository.materialize), so the
  // root/default category, which is in both ancestor sets, loses its unsaved −n and ends at +n. Magento's SQL
  // updates compose; instance edits across overlapping queries silently don't. Missing: dirty-instance protection
  // (or a server-side `UPDATE … SET children_count = children_count ± n`, which patchWhere offers but which can't
  // run inside a transaction on the write-batching engines). The move case above accumulates plain deltas instead.
  // Partly closed: over a store other processes write to (Postgres, MySQL, Mongo), reads go through to the store
  // by default and a re-read keeps a field edited here and not yet saved, so there the counters come out right
  // (readThrough.test.ts). Pinned here with the caches on (`readThrough: false`), as every other engine runs.
  onEveryEngine(engines, "GAP overlapping re-queries refresh unsaved edits (naive changeParent counters drift)", async (backend) => {
    const { m } = await boot(backend, catalogModels, { readThrough: false });
    await seedTree(m);
    const moved = 3; // Tops (8) + its two children, from Men (1/2/7) to Gear (1/2/3)
    const oldAncestors = await m.category.all().filter(inList("entity_id", [1, 2, 7])).list();
    for (const c of oldAncestors) c.children_count -= moved;
    const newAncestors = await m.category.all().filter(inList("entity_id", [1, 2, 3])).list(); // re-reads 1 and 2
    for (const c of newAncestors) c.children_count += moved;
    for (const c of new Set([...oldAncestors, ...newAncestors])) m.category.save(c);
    await m.category.persist();
    const counts = (await m.category.all().filter(inList("entity_id", [1, 2, 3, 7])).sort("entity_id").list()).map((c) => [c.entity_id, c.children_count]);
    // correct would be [[1, 9], [2, 8], [3, 6], [7, 0]]: 1 and 2 lost their −3 to the refresh and drifted by +3
    expect(counts).toEqual([[1, 12], [2, 11], [3, 6], [7, 0]]);
    return counts;
  });

  // GAP — Category::deleteChildren (+ the FK ON DELETE CASCADE from catalog_category_product, url_rewrite cleanup
  // by observers): `path LIKE 'p/%'` → delete. Missing: a delete-by-filter (removeWhere) and FK cascades; every row
  // is loaded and removed one by one, and the product links must be found and removed by hand.
  onEveryEngine(engines, "GAP delete subtree: no delete-by-filter / FK cascade → list + remove each, incl. product links", async (backend) => {
    const { orm, m } = await boot(backend, catalogModels);
    await seedTree(m);
    for (const [category_id, product_id] of [
      [7, 1],
      [8, 1],
      [9, 2],
      [4, 3]
    ]) {
      m.categoryProduct.save(m.categoryProduct.createInstance({ uuid: `${category_id}:${product_id}`, category_id, product_id }));
    }
    await m.categoryProduct.persist();
    await orm.transaction(async (tx) => {
      const cats = tx.repository<typeof m.category>("mg_catalog_category_entity");
      const links = tx.repository<typeof m.categoryProduct>("mg_catalog_category_product");
      const target = (await cats.all().filter(eq("entity_id", 7)).list())[0]!;
      const doomed = [target, ...(await cats.all().filter(startsWith("path", `${target.path}/`)).list())];
      for (const c of doomed) cats.remove(c);
      for (const link of await links.all().filter(inList("category_id", doomed.map((c) => c.entity_id))).list()) links.remove(link);
      // aggregateCount->processDelete: ancestors lose the subtree from children_count
      for (const ancestor of await cats.all().filter(inList("entity_id", [1, 2])).list()) cats.save({ ...ancestor, children_count: ancestor.children_count - doomed.length });
    });
    const links = (await m.categoryProduct.all().sort("category_id").list()).map((l) => [l.category_id, l.product_id]);
    const tree = await treeSnapshot(m);
    expect(tree.map(([id]) => id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(links).toEqual([[4, 3]]);
    return { tree, links };
  });

  // SUPPORTED — Category::_saveCategoryProducts: diff posted {product_id: position} against getProductsPosition();
  // DELETE removed, insertOnDuplicate new ones, and per position delta one
  // UPDATE … SET position = position + (Δ) WHERE category_id = ? AND product_id IN (?) → patchWhere + setExpr.
  onEveryEngine(engines, "SUPPORTED _saveCategoryProducts: diff insert/delete, position + Δ via patchWhere(setExpr)", async (backend) => {
    const { m } = await boot(backend, catalogModels);
    const saveCategoryProducts = async (categoryId: number, posted: Record<number, number>) => {
      const old = new Map((await m.categoryProduct.all().filter(eq("category_id", categoryId)).list()).map((r) => [r.product_id, r]));
      for (const [productId, row] of old) if (!(productId in posted)) m.categoryProduct.remove(row);
      for (const [productId, position] of Object.entries(posted).map(([p, pos]): [number, number] => [Number(p), pos])) {
        if (!old.has(productId)) {
          m.categoryProduct.save(m.categoryProduct.createInstance({ uuid: `${categoryId}:${productId}`, category_id: categoryId, product_id: productId, position }));
        }
      }
      await m.categoryProduct.persist();
      const byDelta = new Map<number, number[]>();
      for (const [productId, row] of old) {
        if (!(productId in posted) || posted[productId] === row.position) continue;
        const delta = posted[productId]! - row.position;
        byDelta.set(delta, [...(byDelta.get(delta) ?? []), productId]);
      }
      let updated = 0;
      for (const [delta, productIds] of byDelta) {
        updated += await m.categoryProduct.patchWhere(and(eq("category_id", categoryId), inList("product_id", productIds)), {
          position: add(field("position"), delta)
        });
      }
      return updated;
    };
    await saveCategoryProducts(4, { 1: 0, 2: 1, 3: 2, 4: 3 });
    const updated = await saveCategoryProducts(4, { 2: 3, 3: 4, 4: 3, 5: 0 }); // drop 1, add 5, move 2 (+2), 3 (+2); 4 unchanged
    const rows = (await m.categoryProduct.all().filter(eq("category_id", 4)).sort("product_id").list()).map((r) => [r.product_id, r.position]);
    expect({ updated, rows }).toEqual({ updated: 2, rows: [[2, 3], [3, 4], [4, 3], [5, 0]] });
    return { updated, rows };
  });

  // SUPPORTED — Catalog/Model/ResourceModel/Product/Collection::addAttributeToSort('position'):
  // ORDER BY cat_index.position ASC, e.entity_id DESC, then LIMIT/OFFSET (setCurPage). Positions tie a lot (the
  // default is 0). Offset pages and keyset pages (page()) must both produce the same total order.
  onEveryEngine(engines, "SUPPORTED category listing: position ASC, entity_id DESC with ties — offset pages == keyset pages", async (backend) => {
    const { m } = await boot(backend, catalogModels);
    const positions = [0, 0, 1, 0, 2, 1, 0, 0];
    positions.forEach((position, i) =>
      m.categoryProduct.save(m.categoryProduct.createInstance({ uuid: `4:${100 + i}`, category_id: 4, product_id: 100 + i, position }))
    );
    m.categoryProduct.save(m.categoryProduct.createInstance({ uuid: "5:100", category_id: 5, product_id: 100, position: 0 }));
    await m.categoryProduct.persist();
    const listing = () => m.categoryProduct.all().filter(eq("category_id", 4)).sort("position").sort("product_id", true);
    const offsetPages: number[][] = [];
    for (let start = 0; start < 8; start += 3) offsetPages.push((await listing().slice(start, start + 3).list()).map((r) => r.product_id));
    const keysetPages: number[][] = [];
    let page = await listing().page({ limit: 3 });
    keysetPages.push(page.items.map((r) => r.product_id));
    while (page.hasMore) {
      page = await listing().page({ limit: 3, after: page.nextCursor });
      keysetPages.push(page.items.map((r) => r.product_id));
    }
    expect(offsetPages).toEqual([[107, 106, 103], [101, 100, 105], [102, 104]]);
    expect(keysetPages).toEqual(offsetPages);
    return { offsetPages, keysetPages, total: await listing().count() };
  });

  // SUPPORTED — Category::getProductCount (COUNT(product_id) WHERE category_id = ?) for the whole tree, as the
  // admin category tree renders it: one GROUP BY instead of N counts. countDistinct for "products in any category".
  onEveryEngine(engines, "SUPPORTED product count per category (groupBy) and distinct products (countDistinct)", async (backend) => {
    const { m } = await boot(backend, catalogModels);
    for (const [category_id, product_id] of [
      [3, 1],
      [4, 1],
      [4, 2],
      [4, 3],
      [5, 3],
      [9, 7]
    ]) {
      m.categoryProduct.save(m.categoryProduct.createInstance({ uuid: `${category_id}:${product_id}`, category_id, product_id }));
    }
    await m.categoryProduct.persist();
    const counts = await m.categoryProduct.all().groupBy("category_id", (a) => ({ n: a.count() }));
    const { distinctProducts } = await m.categoryProduct.all().aggregate((a) => ({ distinctProducts: a.countDistinct("product_id") }));
    // Number(): real Postgres hands the integer group key back as a string (bugs.test.ts) — the typed key lies
    const result = { counts: counts.map((g) => [Number(g.key), g.n]).sort((a, b) => a[0]! - b[0]!), distinctProducts };
    expect(result).toEqual({ counts: [[3, 1], [4, 3], [5, 1], [9, 1]], distinctProducts: 4 });
    return result;
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Inventory
// ─────────────────────────────────────────────────────────────────────────────────────────────

const inventoryModels = (orm: RepositoryManager) => ({ ...defineInventory(orm) });

async function seedStock(m: ReturnType<typeof inventoryModels>) {
  const items: Array<[number, number, number, number | null]> = [
    // [item_id, product_id, website_id, qty]
    [1, 30, 0, 100],
    [2, 31, 0, 5.5],
    [3, 32, 0, 10.1],
    [4, 33, 0, null], // qty is nullable
    [5, 30, 1, 7] // same product on another website's stock: must not move
  ];
  for (const [item_id, product_id, website_id, qty] of items) {
    m.stockItem.save(
      m.stockItem.createInstance({
        uuid: `si:${item_id}`,
        item_id,
        product_id,
        website_id,
        stock_id: website_id === 0 ? 1 : 2,
        ...(qty === null ? {} : { qty }),
        is_in_stock: (qty ?? 0) > 0 ? 1 : 0
      })
    );
  }
  await m.stockItem.persist();
}

const stockSnapshot = async (m: ReturnType<typeof inventoryModels>) =>
  (await m.stockItem.all().sort("item_id").list()).map((s) => [s.item_id, s.product_id, s.website_id, s.qty ?? null, s.is_in_stock]);

describe("Inventory (cataloginventory_stock_item)", () => {
  // SUPPORTED — CatalogInventory/Model/ResourceModel/Stock::correctItemsQty: one
  // UPDATE … SET qty = CASE product_id WHEN 30 THEN qty-2 WHEN 31 THEN qty-0.5 … ELSE qty END
  // WHERE product_id IN (…) AND website_id = ? → patchWhere with a switchExpr. (On Postgres/MySQL, in-memory and
  // IndexedDB patchWhere is a read-modify-write, not one UPDATE — see the concurrency GAP.) 10.1 − 0.3 shows the float artifact a
  // decimal(12,4) column would not have (decimal GAP below); it is the same on every engine.
  onEveryEngine(engines, "SUPPORTED correctItemsQty: CASE product_id WHEN … THEN qty - n ELSE qty END for one website", async (backend) => {
    const { m } = await boot(backend, inventoryModels);
    await seedStock(m);
    const items: Record<number, number> = { 30: 2, 31: 0.5, 32: 0.3 };
    const ids = Object.keys(items).map(Number);
    const changed = await m.stockItem.patchWhere(and(inList("product_id", ids), eq("website_id", 0)), {
      qty: switchExpr(
        ids.map((id) => [cmp(field("product_id"), "=", id), sub(field("qty"), items[id]!)]),
        field("qty")
      )
    });
    const stock = await stockSnapshot(m);
    expect(changed).toBe(3);
    expect(stock.map((s) => s[3])).toEqual([98, 5, 9.799999999999999, null, 7]); // website 1's row untouched
    return { changed, stock };
  });

  // SUPPORTED — the oversell guard a checkout needs (Magento: lockProductsStock SELECT … FOR UPDATE, then
  // checkQty, then correctItemsQty) as a conditional patch: decrement only WHERE qty >= n; then
  // Stock::updateSetOutOfStock (is_in_stock = 0 WHERE manage_stock AND qty <= min_qty — a field-vs-field compare)
  // and the nullable qty column (isNull).
  onEveryEngine(engines, "SUPPORTED guarded decrement (WHERE qty >= n), out-of-stock flip (qty <= min_qty), null qty", async (backend) => {
    const { m } = await boot(backend, inventoryModels);
    await seedStock(m);
    // patch() returns the record's one instance, which later patches update: read its qty now.
    const ok = (await m.stockItem.patch("si:2", { qty: inc(-5) }, { where: gte("qty", 5) }))?.qty;
    const refused = await m.stockItem.patch("si:2", { qty: inc(-5) }, { where: gte("qty", 5) });
    const flipped = await m.stockItem.patchWhere(and(eq("is_in_stock", 1), lte(field("qty"), field("min_qty"))), { is_in_stock: 0 });
    const missingQty = (await m.stockItem.all().filter(isNull("qty")).list()).map((s) => s.item_id);
    const zeroed = await m.stockItem.patch("si:2", { qty: inc(-0.5) }, { where: gte("qty", 0.5) });
    // Only in-stock rows are candidates: a NULL-qty row flagged in stock trips a Mongo bug, and is_in_stock as a
    // boolean() would crash patchWhere on SQLite (both in bugs.test.ts) — hence Magento's own smallint 0/1.
    const flippedAtZero = await m.stockItem.patchWhere(and(eq("is_in_stock", 1), lte(field("qty"), field("min_qty"))), { is_in_stock: 0 });
    const result = { ok: ok ?? null, refused, flipped, missingQty, zeroed: zeroed?.qty ?? null, flippedAtZero, stock: await stockSnapshot(m) };
    expect(result).toMatchObject({ ok: 0.5, refused: null, flipped: 0, missingQty: [4], zeroed: 0, flippedAtZero: 1 });
    expect(result.stock[1]).toEqual([2, 31, 0, 0, 0]);
    return result;
  });

  // GAP — Magento serializes concurrent checkouts with SELECT … FOR UPDATE (Stock::lockProductsStock) and does
  // `qty = qty - n` in SQL. The ORM documents patch/inc as read-modify-write on every backend without a native
  // `patch` — in-memory, IndexedDB, Postgres and MySQL (only SQLite and Mongo have one) — and has no row locking,
  // so concurrent decrements lose updates. Pinned deterministically on the in-memory reference: five concurrent
  // `inc(-1)` leave qty at 99, not 95. (A probe on live Postgres lost a timing-dependent 2 of 5; SQLite and Mongo
  // lost none.) Inside orm.transaction a tx-scoped read-then-save is no better on Postgres/MySQL: there is no
  // SELECT … FOR UPDATE, so two transactions can both read 10 and both write 9.
  it("GAP concurrent inc(-1) ×5 loses updates (no atomic patch / SELECT … FOR UPDATE)", async () => {
    const { m } = await boot(engines.reference(), inventoryModels);
    await seedStock(m);
    await Promise.all([1, 2, 3, 4, 5].map(() => m.stockItem.patch("si:1", { qty: inc(-1) })));
    expect((await m.stockItem.get("si:1"))!.qty).toBe(99); // 4 of 5 decrements lost
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// URL rewrites
// ─────────────────────────────────────────────────────────────────────────────────────────────

const urlModels = (orm: RepositoryManager) => ({ ...defineUrlRewrite(orm) });
type UrlModels = ReturnType<typeof urlModels>;
interface Rewrite {
  url_rewrite_id: number;
  entity_type: string;
  entity_id: number;
  request_path: string;
  target_path: string;
  redirect_type?: number;
  store_id: number;
  metadata?: string;
  is_autogenerated?: boolean;
}

async function seedRewrites(m: UrlModels) {
  const rows: Rewrite[] = [
    { url_rewrite_id: 1, entity_type: "product", entity_id: 10, request_path: "joust-duffle-bag.html", target_path: "catalog/product/view/id/10", store_id: 1, is_autogenerated: true },
    {
      url_rewrite_id: 2,
      entity_type: "product",
      entity_id: 10,
      request_path: "gear/bags/joust-duffle-bag.html",
      target_path: "catalog/product/view/id/10/category/4",
      store_id: 1,
      metadata: '{"category_id":"4"}',
      is_autogenerated: true
    },
    { url_rewrite_id: 3, entity_type: "category", entity_id: 4, request_path: "gear/bags.html", target_path: "catalog/category/view/id/4", store_id: 1, is_autogenerated: true },
    { url_rewrite_id: 4, entity_type: "custom", entity_id: 0, request_path: "old-bag.html", target_path: "joust-duffle-bag.html", redirect_type: 301, store_id: 1 },
    { url_rewrite_id: 5, entity_type: "product", entity_id: 10, request_path: "joust-duffle-bag.html", target_path: "catalog/product/view/id/10", store_id: 2, is_autogenerated: true },
    { url_rewrite_id: 6, entity_type: "cms-page", entity_id: 2, request_path: "café.html", target_path: "cms/page/view/page_id/2", store_id: 1 },
    { url_rewrite_id: 7, entity_type: "product", entity_id: 11, request_path: "strive-shoulder-pack.html", target_path: "catalog/product/view/id/11", store_id: 1, is_autogenerated: true }
  ];
  for (const r of rows) m.urlRewrite.save(m.urlRewrite.createInstance({ uuid: `ur:${r.url_rewrite_id}`, ...r }));
  await m.urlRewrite.persist();
}

const rtrimSlash = (s: string) => s.replace(/\/+$/, "");

/** UrlRewrite/Model/Storage/DbStorage::doFindOneByData + extractMostRelevantUrlRewrite + prepareUrlRewrite. */
async function findOneByRequestPath(m: UrlModels, requestPath: string, storeId: number) {
  const decoded = decodeURIComponent(requestPath);
  const variants = [...new Set([rtrimSlash(requestPath), `${rtrimSlash(requestPath)}/`, rtrimSlash(decoded), `${rtrimSlash(decoded)}/`])];
  const rows = await m.urlRewrite.all().filter(and(inList("request_path", variants), eq("store_id", storeId))).sort("url_rewrite_id").list();
  if (!rows.length) return null;
  const priority = (r: (typeof rows)[number]) =>
    rtrimSlash(r.request_path) === rtrimSlash(r.target_path ?? "")
      ? 99
      : r.request_path === requestPath
        ? 1
        : r.request_path === decoded
          ? 2
          : rtrimSlash(r.request_path) === rtrimSlash(requestPath)
            ? 3
            : rtrimSlash(r.request_path) === rtrimSlash(decoded)
              ? 4
              : 5;
  const best = [...rows].sort((a, b) => priority(a) - priority(b))[0]!;
  const canReturn = [requestPath, decoded].includes(best.request_path) || [301, 302].includes(best.redirect_type);
  return canReturn
    ? { request_path: best.request_path, target_path: best.target_path, redirect_type: best.redirect_type, entity_type: best.entity_type }
    : { request_path: requestPath, target_path: best.request_path, redirect_type: 301, entity_type: "custom" };
}

class AlreadyExistsException extends Error {}

/**
 * UrlRewrite/Model/Storage/DbStorage::doReplace — in ONE transaction: deleteOldUrls (rows of the same
 * store/entity_type/entity ids whose request_path is not among the new ones), checkDuplicates (a new path already
 * used by another entity → AlreadyExistsException → rollBack), upsertMultiple. Only save()/remove() are used
 * inside, which every engine can roll back (patch/upsert would refuse on write-batching engines).
 */
async function replaceUrls(orm: RepositoryManager, urls: Rewrite[]) {
  await orm.transaction(async (tx) => {
    const repo = tx.repository<UrlModels["urlRewrite"]>("mg_url_rewrite");
    const groups = new Map<string, Rewrite[]>();
    for (const u of urls) groups.set(`${u.store_id}|${u.entity_type}`, [...(groups.get(`${u.store_id}|${u.entity_type}`) ?? []), u]);
    for (const group of groups.values()) {
      const { store_id, entity_type } = group[0]!;
      const entityIds = [...new Set(group.map((u) => u.entity_id))];
      const paths = group.map((u) => u.request_path);
      // deleteOldUrls
      for (const old of await repo.all().filter(and(eq("store_id", store_id), inList("entity_id", entityIds), eq("entity_type", entity_type), notInList("request_path", paths))).list()) {
        repo.remove(old);
      }
      // checkDuplicates
      if (new Set(paths).size !== paths.length) throw new AlreadyExistsException("duplicate request path in the batch");
      const clash = await repo
        .all()
        .filter(and(eq("store_id", store_id), or(notInList("entity_id", entityIds), neq("entity_type", entity_type)), inList("request_path", paths)))
        .count();
      if (clash) throw new AlreadyExistsException("URL key for specified store already exists.");
      // upsertMultiple — ON DUPLICATE KEY (request_path, store_id) UPDATE: reuse the existing row's identity
      for (const u of group) {
        const [existing] = await repo.all().filter(and(eq("request_path", u.request_path), eq("store_id", u.store_id))).list();
        repo.save(existing ? { ...existing, ...u, url_rewrite_id: existing.url_rewrite_id } : repo.createInstance({ uuid: `ur:${u.url_rewrite_id}`, ...u }));
      }
    }
  });
}

const rewriteSnapshot = async (m: UrlModels) =>
  (await m.urlRewrite.all().sort("url_rewrite_id").list()).map((r) => [r.url_rewrite_id, r.store_id, r.entity_type, r.entity_id, r.request_path]);

describe("URL rewrites", () => {
  // SUPPORTED — DbStorage::doFindOneByData: request_path IN (p, p/, decoded, decoded/) AND store_id = ?, then the
  // priority rules and the synthesized 301 for a trailing-slash/encoded variant. Unicode request paths included.
  onEveryEngine(engines, "SUPPORTED findOneByData: path variants, priority, synthesized 301, unicode path", async (backend) => {
    const { m } = await boot(backend, urlModels);
    await seedRewrites(m);
    const result = {
      exact: await findOneByRequestPath(m, "joust-duffle-bag.html", 1),
      trailingSlash: await findOneByRequestPath(m, "joust-duffle-bag.html/", 1),
      encoded: await findOneByRequestPath(m, "caf%C3%A9.html", 1),
      redirect: await findOneByRequestPath(m, "old-bag.html", 1),
      otherStore: await findOneByRequestPath(m, "gear/bags.html", 2),
      categoryScoped: await m.urlRewrite.all().filter(and(eq("entity_type", "product"), eq("metadata", '{"category_id":"4"}'), eq("is_autogenerated", true))).count()
    };
    expect(result.exact).toMatchObject({ target_path: "catalog/product/view/id/10", entity_type: "product" });
    expect(result.trailingSlash).toEqual({ request_path: "joust-duffle-bag.html/", target_path: "joust-duffle-bag.html", redirect_type: 301, entity_type: "custom" });
    expect(result.encoded).toMatchObject({ request_path: "café.html", entity_type: "cms-page" });
    expect(result.redirect).toMatchObject({ redirect_type: 301, target_path: "joust-duffle-bag.html" });
    expect(result.otherStore).toBeNull();
    expect(result.categoryScoped).toBe(1);
    return result;
  });

  // SUPPORTED — url_rewrite UNIQUE URL_REWRITE_REQUEST_PATH_STORE_ID (request_path, store_id): the same path is
  // fine in another store view, a second row for the same store is refused. entity_type + entity_id is a
  // polymorphic reference (product/category/cms-page/custom) resolved by the type column.
  onEveryEngine(engines, "SUPPORTED unique (request_path, store_id) and the polymorphic (entity_type, entity_id) reference", async (backend) => {
    const { m } = await boot(backend, urlModels);
    await seedRewrites(m);
    m.urlRewrite.save(m.urlRewrite.createInstance({ uuid: "ur:20", url_rewrite_id: 20, entity_type: "product", entity_id: 12, request_path: "gear/bags.html", target_path: "x", store_id: 3 }));
    await m.urlRewrite.persist();
    let rejected = false;
    m.urlRewrite.save(m.urlRewrite.createInstance({ uuid: "ur:21", url_rewrite_id: 21, entity_type: "product", entity_id: 12, request_path: "gear/bags.html", target_path: "x", store_id: 1 }));
    try {
      await m.urlRewrite.persist();
    } catch {
      rejected = true;
    }
    const byType = await m.urlRewrite.all().groupBy("entity_type", (a) => ({ n: a.count() }));
    const result = { rejected, byType: byType.map((g) => [g.key, g.n]).sort(), total: await m.urlRewrite.all().count() };
    expect(result).toEqual({ rejected: true, byType: [["category", 1], ["cms-page", 1], ["custom", 1], ["product", 5]], total: 8 });
    return result;
  });

  // SUPPORTED — DbStorage::doReplace (deleteOldUrls, checkDuplicates, upsertMultiple in one transaction). The
  // second replace collides with product 10's new path → AlreadyExistsException → rollBack: product 11's old URL,
  // which deleteOldUrls had already removed inside the transaction, must still be there.
  onEveryEngine(engines, "SUPPORTED doReplace: delete old + check duplicates + upsert atomically; a clash rolls everything back", async (backend) => {
    const { orm, m } = await boot(backend, urlModels);
    await seedRewrites(m);
    await replaceUrls(orm, [
      { url_rewrite_id: 30, entity_type: "product", entity_id: 10, request_path: "joust-duffle-bag-v2.html", target_path: "catalog/product/view/id/10", store_id: 1 },
      { url_rewrite_id: 31, entity_type: "product", entity_id: 10, request_path: "gear/bags/joust-duffle-bag-v2.html", target_path: "catalog/product/view/id/10/category/4", store_id: 1 }
    ]);
    const afterRename = await rewriteSnapshot(m);
    let clash = "";
    try {
      await replaceUrls(orm, [{ url_rewrite_id: 40, entity_type: "product", entity_id: 11, request_path: "joust-duffle-bag-v2.html", target_path: "catalog/product/view/id/11", store_id: 1 }]);
    } catch (error) {
      clash = (error as Error).message;
    }
    const afterClash = await rewriteSnapshot(m);
    const store1Paths = afterRename.filter((r) => r[1] === 1).map((r) => r[4]);
    expect(store1Paths).not.toContain("joust-duffle-bag.html");
    expect(store1Paths).not.toContain("gear/bags/joust-duffle-bag.html");
    expect(afterRename.filter((r) => r[3] === 10 && r[1] === 1).map((r) => r[4])).toEqual(["joust-duffle-bag-v2.html", "gear/bags/joust-duffle-bag-v2.html"]);
    expect(clash).toBe("URL key for specified store already exists.");
    expect(afterClash).toEqual(afterRename); // product 11's strive-shoulder-pack.html survived the rollback
    return { afterRename, clash, afterClash };
  });

  // GAP — url_rewrite is utf8_general_ci in Magento's MySQL schema, so UNIQUE(request_path, store_id) and the
  // `request_path IN (…)` lookup are case-insensitive: "Joust-Duffle-Bag.html" is a duplicate of
  // "joust-duffle-bag.html" and finds it. The ORM compares strings exactly on every engine (it even forces
  // utf8mb4_bin on MySQL) and has no case-insensitive unique index or equality. Pinned: both rows are accepted and
  // the mixed-case lookup misses. Workaround: a normalized (lower-cased) shadow column carrying the unique key
  // (see the customer email case).
  onEveryEngine(engines, "GAP case-insensitive unique/lookup (MySQL *_ci collation) — accepted twice, lookup misses", async (backend) => {
    const { m } = await boot(backend, urlModels);
    await seedRewrites(m);
    m.urlRewrite.save(
      m.urlRewrite.createInstance({ uuid: "ur:50", url_rewrite_id: 50, entity_type: "custom", entity_id: 0, request_path: "Joust-Duffle-Bag.html", target_path: "joust-duffle-bag.html", store_id: 1 })
    );
    let accepted = true;
    try {
      await m.urlRewrite.persist();
    } catch {
      accepted = false;
    }
    const result = { accepted, upperLookup: await findOneByRequestPath(m, "JOUST-DUFFLE-BAG.HTML", 1) };
    expect(result).toEqual({ accepted: true, upperLookup: null }); // Magento on MySQL: rejected, and found
    return result;
  });

  // GAP — DbStorage::insertMultiple catches error code 1062 (duplicate entry) to raise UrlAlreadyExistsException;
  // Customer/Model/ResourceModel/Customer::_beforeSave raises AlreadyExistsException. A port needs ONE error type for
  // "unique key violated". Documented: only in-memory and SQLite map to UniqueConstraintError (Postgres/MySQL/Mongo
  // only with the opt-in `uniquePreCheck` backend flag; IndexedDB never). Pinned: the class each engine throws.
  it("GAP duplicate-key error is engine-specific (UniqueConstraintError only on reference/SQLite)", async () => {
    const expected: Record<string, string> = {
      reference: "UniqueConstraintError",
      SQLite: "UniqueConstraintError",
      IndexedDB: "ConstraintError",
      "Postgres (pg-mem)": "QueryError",
      Postgres: "DatabaseError",
      MySQL: "Error",
      Mongo: "MongoBulkWriteError"
    };
    const thrown: Record<string, string> = {};
    const candidates: Array<{ name: string; open: () => Promise<Backend | null> }> = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];
    for (const engine of candidates) {
      const backend = await engine.open();
      if (!backend) continue;
      try {
        const { m } = await boot(backend, urlModels);
        await seedRewrites(m);
        m.urlRewrite.save(m.urlRewrite.createInstance({ uuid: "ur:60", url_rewrite_id: 60, entity_type: "custom", entity_id: 0, request_path: "old-bag.html", target_path: "x", store_id: 1 }));
        await m.urlRewrite.persist().catch((error: Error) => (thrown[engine.name] = error.constructor.name));
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    }
    for (const name of Object.keys(thrown)) expect([name, thrown[name]]).toEqual([name, expected[name]]);
    expect(Object.keys(thrown)).toContain("reference");
  }, 120_000);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Customers
// ─────────────────────────────────────────────────────────────────────────────────────────────

const customerModels = (orm: RepositoryManager) => ({ ...defineCustomer(orm) });
type CustomerModels = ReturnType<typeof customerModels>;
/** The normalization the app applies to keep MySQL's case-insensitive email semantics (full Unicode). */
const normalizeEmail = (email: string) => email.trim().toLowerCase();

async function saveCustomer(m: CustomerModels, c: { entity_id: number; website_id: number; email: string; firstname: string; lastname: string; store_id?: number }) {
  m.customer.save(m.customer.createInstance({ uuid: `cu:${c.entity_id}`, store_id: 1, ...c, email_normalized: normalizeEmail(c.email) }));
  await m.customer.persist();
}

describe("Customers", () => {
  // GAP — Customer/Model/ResourceModel/Customer::_beforeSave (`email = :email AND website_id = :website_id`,
  // entity_id != self) and ::loadByEmail rely on MySQL's case-insensitive collation; the schema's
  // UNIQUE(email, website_id) is case-insensitive for the same reason. The ORM has neither a case-insensitive
  // unique index nor a case-insensitive equality. Workaround (pinned): an `email_normalized` column (JS
  // toLowerCase, so Unicode folds too) carries the unique key and the lookup; the exact `email` key alone lets
  // "Roni_Cost@Example.com" register twice.
  onEveryEngine(engines, "GAP email unique per website, case-insensitive → normalized shadow column", async (backend) => {
    const { m } = await boot(backend, customerModels);
    await saveCustomer(m, { entity_id: 1, website_id: 1, email: "roni_cost@example.com", firstname: "Veronica", lastname: "Costello" });
    await saveCustomer(m, { entity_id: 2, website_id: 2, email: "roni_cost@example.com", firstname: "Veronica", lastname: "Costello" }); // other website: allowed
    await saveCustomer(m, { entity_id: 3, website_id: 1, email: "Jürgen.Müller@Example.DE", firstname: "Jürgen", lastname: "Müller" });
    const attempt = async (entity_id: number, email: string) => {
      try {
        await saveCustomer(m, { entity_id, website_id: 1, email, firstname: "x", lastname: "y" });
        return "saved";
      } catch {
        return "rejected";
      }
    };
    const exactEmailOnly = await m.customer.all().filter(and(eq("email", "ROni_Cost@Example.com"), eq("website_id", 1))).count();
    const loadByEmail = async (email: string, websiteId: number) =>
      (await m.customer.all().filter(and(eq("email_normalized", normalizeEmail(email)), eq("website_id", websiteId))).list()).map((c) => c.entity_id);
    const result = {
      exactEmailOnly,
      mixedCase: await attempt(4, "Roni_Cost@Example.com"),
      unicodeUpper: await attempt(5, "JÜRGEN.MÜLLER@example.de"),
      loadRoni: await loadByEmail("RONI_COST@EXAMPLE.COM", 1),
      loadJuergen: await loadByEmail("jürgen.müller@example.de", 1),
      count: await m.customer.all().count()
    };
    expect(result).toEqual({ exactEmailOnly: 0, mixedCase: "rejected", unicodeUpper: "rejected", loadRoni: [1], loadJuergen: [3], count: 3 });
    return result;
  });

  // GAP — the admin customer grid keyword search (customer_grid_flat FULLTEXT on MySQL, utf8_general_ci) matches
  // "müller" against "MÜLLER" and even "Muller". includesText({ caseInsensitive }) folds ASCII only (documented),
  // consistently on every engine; Unicode folding/diacritics need a normalized search column (pinned workaround).
  onEveryEngine(engines, "GAP Unicode case-insensitive search: ASCII-only folding; normalized search column works", async (backend) => {
    const { m } = await boot(backend, customerModels);
    const people: Array<[number, string, string]> = [
      [1, "Jürgen", "Müller"],
      [2, "JÜRGEN", "MÜLLER"],
      [3, "Jurgen", "Muller"],
      [4, "Émilie", "Strauß"]
    ];
    for (const [id, firstname, lastname] of people) await saveCustomer(m, { entity_id: id, website_id: 1, email: `c${id}@example.com`, firstname, lastname });
    const search = async (needle: string) =>
      (await m.customer.all().filter(or(includesText("lastname", needle, { caseInsensitive: true }), includesText("firstname", needle, { caseInsensitive: true }))).list())
        .map((c) => c.entity_id)
        .sort();
    // workaround: search key = lower-case, diacritics stripped (what general_ci compares)
    const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    const all = await m.customer.all().list();
    const folded = (needle: string) => all.filter((c) => fold(`${c.firstname} ${c.lastname}`).includes(fold(needle))).map((c) => c.entity_id).sort();
    const result = { müller: await search("müller"), MULLER: await search("MULLER"), émilie: await search("ÉMILIE"), foldedMüller: folded("müller") };
    // MySQL general_ci would return [1, 2, 3] for each of the first two
    expect(result).toEqual({ müller: [1], MULLER: [3], émilie: [4], foldedMüller: [1, 2, 3] });
    return result;
  });

  // GAP — customer_visitor.visitor_id (and catalog_product_frontend_action.action_id) are BIGINT UNSIGNED. integer()
  // is a JS number: it round-trips int unsigned (4294967295) everywhere, but anything above 2^53 is already rounded
  // before the ORM sees it, and nothing rejects an unsafe integer. There is no bigint property type. Workaround
  // (pinned on every engine): the application keeps the id as a zero-padded 20-digit decimal string in a text()
  // column (string order == numeric order) and converts BigInt ⇄ string itself. The README's own suggestion — a
  // `scalar()` with a BigInt codec — cannot be filtered on Postgres/MySQL (bugs.test.ts).
  onEveryEngine(engines, "GAP bigint unsigned ids → zero-padded string in text() (equality, range, order on 2^64-1)", async (backend) => {
    const { m } = await boot(backend, customerModels);
    const ids = [18446744073709551615n, 9007199254740993n, 4294967295n, 1n, 9007199254740992n];
    ids.forEach((id, i) =>
      m.visitor.save(m.visitor.createInstance({ uuid: `v:${i}`, visitor_id: visitorKey(id), customer_id: 4294967295, session_id: `sess-${i}`, last_visit_at: new Date(Date.UTC(2026, 0, 1 + i)) }))
    );
    await m.visitor.persist();
    const sorted = (await m.visitor.all().sort("visitor_id", true).list()).map((v) => BigInt(v.visitor_id).toString());
    const above2p53 = (await m.visitor.all().filter(gte("visitor_id", visitorKey(9007199254740993n))).list()).map((v) => BigInt(v.visitor_id).toString()).sort();
    const exact = (await m.visitor.all().filter(eq("visitor_id", visitorKey(9007199254740993n))).list()).map((v) => v.uuid);
    const intUnsignedMax = (await m.visitor.get("v:0"))!.customer_id;
    const result = { sorted, above2p53, exact, intUnsignedMax, unsafeNumberCollapses: 9007199254740993 === 9007199254740992 };
    expect(result).toEqual({
      sorted: ["18446744073709551615", "9007199254740993", "9007199254740992", "4294967295", "1"],
      above2p53: ["18446744073709551615", "9007199254740993"],
      exact: ["v:1"],
      intUnsignedMax: 4294967295,
      unsafeNumberCollapses: true // why integer() can't be the answer: 2^53 + 1 is not a JS number
    });
    return result;
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Sales: sequences, quote → order, order queries, reports
// ─────────────────────────────────────────────────────────────────────────────────────────────

const salesModels = (orm: RepositoryManager) => ({ ...defineStore(orm), ...defineInventory(orm), ...defineSales(orm) });
type SalesModels = ReturnType<typeof salesModels>;

async function seedSequences(m: SalesModels) {
  for (const [store_id, prefix, suffix] of [
    [0, "", ""],
    [1, "", ""],
    [2, "2", ""],
    [3, "UK-", "-GB"]
  ] as const) {
    m.sequence.save(m.sequence.createInstance({ uuid: `seq:order:${store_id}`, entity_type: "order", store_id, prefix, suffix, start_value: 1, step: 1, sequence_value: 0 }));
  }
  await m.sequence.persist();
}

/**
 * SalesSequence/Model/Sequence::getNextValue: INSERT into sequence_order_<store> (auto-increment), lastInsertId,
 * then sprintf("%s%'.09d%s", prefix, (last - start) * step + start, suffix). The counter row's inc() stands in for
 * the auto-increment table (sequential use; see the concurrency GAP for why this is not safe under contention).
 */
async function nextIncrementId(m: SalesModels, entityType: string, storeId: number) {
  const row = (await m.sequence.patch(`seq:${entityType}:${storeId}`, { sequence_value: inc(1) }))!;
  const value = (row.sequence_value - row.start_value) * row.step + row.start_value;
  return `${row.prefix}${String(value).padStart(9, "0")}${row.suffix}`;
}

describe("Sales", () => {
  // SUPPORTED — SalesSequence/Model/Sequence::getNextValue per (entity_type, store): store 1 → 000000001…, store 2
  // prefix "2" → 200000001, a prefix/suffix profile; independent counters per store view.
  onEveryEngine(engines, "SUPPORTED increment_id: per-store sequence with prefix/suffix and %09d padding", async (backend) => {
    const { m } = await boot(backend, salesModels);
    await seedSequences(m);
    const ids: string[] = [];
    for (const store of [1, 1, 2, 1, 3, 2]) ids.push(await nextIncrementId(m, "order", store));
    expect(ids).toEqual(["000000001", "000000002", "2000000001", "000000003", "UK-000000001-GB", "2000000002"]);
    return ids;
  });

  // SUPPORTED — Quote/Model/QuoteManagement::submitQuote (+ orderManagement->place, stock deduction by the
  // inventory observer, quote->setIsActive(false)): reserveOrderId comes from the sequence OUTSIDE the transaction
  // (sequence values are never rolled back in Magento either); everything else commits together. A second quote
  // asking for more than is in stock throws inside the transaction → no order, stock and quote untouched.
  // Only reads + save() are used inside, the subset every engine can roll back.
  onEveryEngine(engines, "SUPPORTED quote → order conversion in one transaction; insufficient stock rolls back everything", async (backend) => {
    const { orm, m } = await boot(backend, salesModels);
    await seedSequences(m);
    for (const [item_id, product_id, qty] of [
      [1, 40, 3],
      [2, 41, 10]
    ]) {
      m.stockItem.save(m.stockItem.createInstance({ uuid: `si:${item_id}`, item_id, product_id, qty, is_in_stock: 1 }));
    }
    const quoteRow = (entity_id: number, customer_id: number | undefined) =>
      m.quote.createInstance({
        uuid: `q:${entity_id}`,
        entity_id,
        store_id: 2,
        ...(customer_id === undefined ? { customer_is_guest: true } : { customer_id }),
        customer_email: "roni_cost@example.com",
        base_currency_code: "USD",
        quote_currency_code: "EUR",
        base_to_quote_rate: 0.5
      });
    m.quote.save(quoteRow(500, 7));
    m.quote.save(quoteRow(501, undefined));
    for (const [item_id, quote_id, product_id, sku, qty, base_price] of [
      [1, 500, 40, "24-MB01", 2, 34],
      [2, 500, 41, "24-WG080", 1, 45.5],
      [3, 501, 40, "24-MB01", 5, 34]
    ] as const) {
      m.quoteItem.save(
        m.quoteItem.createInstance({ uuid: `qi:${item_id}`, item_id, quote_id, product_id, sku, name: sku, qty, base_price, price: base_price * 0.5, base_row_total: base_price * qty, row_total: base_price * qty * 0.5, product_type: "simple" })
      );
    }
    await m.quote.persist();

    let nextOrderId = 1000;
    const submitQuote = async (quoteId: number) => {
      const reserved = await nextIncrementId(m, "order", 2);
      const entityId = ++nextOrderId;
      await orm.transaction(async (tx) => {
        const quotes = tx.repository<SalesModels["quote"]>("mg_quote");
        const quoteItems = tx.repository<SalesModels["quoteItem"]>("mg_quote_item");
        const stock = tx.repository<SalesModels["stockItem"]>("mg_cataloginventory_stock_item");
        const orders = tx.repository<SalesModels["order"]>("mg_sales_order");
        const orderItems = tx.repository<SalesModels["orderItem"]>("mg_sales_order_item");
        const addresses = tx.repository<SalesModels["orderAddress"]>("mg_sales_order_address");
        const quote = (await quotes.all().filter(eq("entity_id", quoteId)).list())[0]!;
        const items = await quoteItems.all().filter(eq("quote_id", quoteId)).sort("item_id").list();
        for (const item of items) {
          const [stockItem] = await stock.all().filter(and(eq("product_id", item.product_id), eq("website_id", 0))).list();
          if (!stockItem || (stockItem.qty ?? 0) < item.qty) throw new Error(`The requested qty of "${item.sku}" is not available`);
          stock.save({ ...stockItem, qty: stockItem.qty - item.qty, is_in_stock: stockItem.qty - item.qty > stockItem.min_qty ? 1 : 0 });
        }
        const baseSubtotal = items.reduce((s, i) => s + i.base_row_total, 0);
        const order = orders.createInstance({
          uuid: `o:${entityId}`,
          entity_id: entityId,
          increment_id: reserved,
          store_id: quote.store_id,
          state: "new",
          status: "pending",
          quote_id: quote.entity_id,
          ...(quote.customer_id == null ? { customer_is_guest: true } : { customer_id: quote.customer_id }),
          customer_email: quote.customer_email,
          base_currency_code: quote.base_currency_code,
          order_currency_code: quote.quote_currency_code,
          global_currency_code: "USD",
          base_to_global_rate: 1,
          base_to_order_rate: quote.base_to_quote_rate,
          base_subtotal: baseSubtotal,
          subtotal: baseSubtotal * quote.base_to_quote_rate,
          base_grand_total: baseSubtotal + 5,
          grand_total: (baseSubtotal + 5) * quote.base_to_quote_rate,
          total_qty_ordered: items.reduce((s, i) => s + i.qty, 0),
          payment_method: "checkmo",
          payment_additional_information: { method_title: "Check / Money order" },
          created_at: new Date(Date.UTC(2026, 10, 3, 12)),
          updated_at: new Date(Date.UTC(2026, 10, 3, 12))
        });
        orders.save(order);
        items.forEach((item, i) =>
          orderItems.save(
            orderItems.createInstance({
              uuid: `oi:${entityId}:${i}`,
              item_id: entityId * 10 + i,
              order_id: entityId,
              quote_item_id: item.item_id,
              product_id: item.product_id,
              sku: item.sku,
              name: item.name,
              qty_ordered: item.qty,
              base_price: item.base_price,
              price: item.price,
              base_row_total: item.base_row_total,
              row_total: item.row_total,
              product_options: { info_buyRequest: { qty: item.qty, product: item.product_id } },
              order
            })
          )
        );
        for (const [i, address_type] of (["shipping", "billing"] as const).entries()) {
          addresses.save(
            addresses.createInstance({ uuid: `oa:${entityId}:${i}`, entity_id: entityId * 10 + i, parent_id: entityId, address_type, firstname: "Veronica", lastname: "Costello", city: "Calder", country_id: "US" })
          );
        }
        quotes.save({ ...quote, is_active: false, reserved_order_id: reserved });
      });
      return reserved;
    };

    const placed = await submitQuote(500);
    let failure = "";
    try {
      await submitQuote(501); // 5 × 24-MB01 but only 1 left
    } catch (error) {
      failure = (error as Error).message;
    }
    const orders = await m.order.all().sort("entity_id").list();
    const result = {
      placed,
      failure,
      orders: orders.map((o) => [o.increment_id, o.store_id, o.base_grand_total, o.grand_total, o.order_currency_code, o.customer_id ?? null, o.payment_additional_information]),
      items: (await m.orderItem.all().sort("item_id").list()).map((i) => [i.order_id, i.sku, i.qty_ordered, i.row_total, i.product_options]),
      addresses: (await m.orderAddress.all().sort("entity_id").list()).map((a) => [a.parent_id, a.address_type]),
      stock: (await m.stockItem.all().sort("item_id").list()).map((s) => [s.product_id, s.qty, s.is_in_stock]),
      quotes: (await m.quote.all().sort("entity_id").list()).map((q) => [q.entity_id, q.is_active, q.reserved_order_id ?? null]),
      // the sequence moved for the failed attempt too, exactly like Magento's sequence table (gaps are normal)
      nextId: await nextIncrementId(m, "order", 2)
    };
    expect(result.placed).toBe("2000000001");
    expect(result.failure).toBe('The requested qty of "24-MB01" is not available');
    expect(result.orders).toEqual([["2000000001", 2, 118.5, 59.25, "EUR", 7, { method_title: "Check / Money order" }]]);
    expect(result.stock).toEqual([[40, 1, 1], [41, 9, 1]]); // the failed quote's decrement was rolled back
    expect(result.quotes).toEqual([[500, false, "2000000001"], [501, true, null]]);
    expect(result.nextId).toBe("2000000003");
    return result;
  });
});

/** Orders for the history / grid / report cases. Amounts are dyadic so float sums are exact (see bugs.test.ts). */
async function seedOrders(m: SalesModels) {
  await seedStores(m);
  const t = (iso: string) => new Date(iso);
  const rows: Array<Partial<Model<SalesModels["order"]>>> = [
    { entity_id: 1, increment_id: "000000001", store_id: 1, state: "complete", status: "complete", customer_id: 7, customer_email: "roni_cost@example.com", customer_firstname: "Veronica", customer_lastname: "Costello", base_grand_total: 39.5, base_total_invoiced: 39.5, base_to_global_rate: 1, created_at: t("2026-11-02T07:30:00Z") },
    { entity_id: 2, increment_id: "000000002", store_id: 1, state: "processing", status: "processing", customer_id: 7, customer_email: "roni_cost@example.com", customer_firstname: "Veronica", customer_lastname: "Costello", base_grand_total: 120.25, base_total_invoiced: 120.25, base_to_global_rate: 1, created_at: t("2026-11-02T07:30:00Z") },
    { entity_id: 3, increment_id: "000000003", store_id: 1, state: "canceled", status: "canceled", customer_id: 7, customer_email: "roni_cost@example.com", customer_firstname: "Veronica", customer_lastname: "Costello", base_grand_total: 64, base_total_canceled: 64, base_to_global_rate: 1, created_at: t("2026-11-03T23:30:00Z") },
    { entity_id: 4, increment_id: "2000000001", store_id: 2, state: "complete", status: "complete", customer_is_guest: true, customer_email: "gast@example.de", customer_firstname: "Jürgen", customer_lastname: "Müller", base_grand_total: 80, base_total_invoiced: 80, base_to_global_rate: 1.25, order_currency_code: "EUR", created_at: t("2026-11-03T23:30:00Z"), customer_note: "Bitte nicht klingeln 🔕" },
    { entity_id: 5, increment_id: "000000004", store_id: 1, state: "new", status: "pending", customer_id: 8, customer_email: "john@example.com", customer_firstname: "John", customer_lastname: "Smith", base_grand_total: 15.75, base_to_global_rate: 1, created_at: t("2026-11-04T10:00:00Z") },
    { entity_id: 6, increment_id: "000000005", store_id: 1, state: "processing", status: "processing", customer_is_guest: true, customer_email: "guest@example.com", customer_firstname: "Ann", customer_lastname: "Guest", base_grand_total: 22.5, base_total_invoiced: 22.5, base_to_global_rate: 1, created_at: t("2026-11-05T01:00:00Z") },
    { entity_id: 7, increment_id: "000000006", store_id: 1, state: "complete", status: "complete", customer_id: 7, customer_email: "roni_cost@example.com", customer_firstname: "Veronica", customer_lastname: "Costello", base_grand_total: 10, base_total_invoiced: 10, created_at: t("2026-11-06T12:00:00Z") } // base_to_global_rate missing → IFNULL(…, 0)
  ];
  for (const row of rows) m.order.save(m.order.createInstance({ uuid: `o:${row.entity_id}`, base_currency_code: "USD", order_currency_code: "USD", global_currency_code: "USD", ...row }));
  await m.order.persist();
}

describe("Sales order queries", () => {
  // SUPPORTED — Sales/Block/Order/History::getOrders: customer_id = ? AND status IN (visible on front) ORDER BY
  // created_at DESC (+ entity_id DESC as the tie-breaker the ORM's keyset adds) with paging; guest orders
  // (customer_id NULL) via isNull, `customer_id != 7` keeps the NULL rows (reference semantics), nullable TEXT note.
  onEveryEngine(engines, "SUPPORTED order history: customer + status IN, created_at DESC with ties, paging; NULL customer_id", async (backend) => {
    const { m } = await boot(backend, salesModels);
    await seedOrders(m);
    const history = () =>
      m.order
        .all()
        .filter(and(eq("customer_id", 7), inList("status", ["pending", "processing", "complete", "canceled", "closed"])))
        .sort("created_at", true)
        .sort("entity_id", true);
    const page1 = await history().page({ limit: 2 });
    const page2 = await history().page({ limit: 2, after: page1.nextCursor });
    const result = {
      page1: page1.items.map((o) => o.increment_id),
      page2: page2.items.map((o) => o.increment_id),
      hasMore: page2.hasMore,
      guests: (await m.order.all().filter(isNull("customer_id")).sort("entity_id").list()).map((o) => o.entity_id),
      notRoni: (await m.order.all().filter(neq("customer_id", 7)).sort("entity_id").list()).map((o) => o.entity_id),
      registered: await m.order.all().filter(isNotNull("customer_id")).count(),
      notes: (await m.order.all().filter(isNotNull("customer_note")).list()).map((o) => o.customer_note)
    };
    expect(result).toEqual({
      page1: ["000000006", "000000003"],
      page2: ["000000002", "000000001"], // created_at ties broken by entity_id DESC
      hasMore: false,
      guests: [4, 6],
      notRoni: [4, 5, 6], // NULL customer_id rows match `!=` (reference semantics)
      registered: 5,
      notes: ["Bitte nicht klingeln 🔕"]
    });
    return result;
  });

  // SUPPORTED — the admin order grid (Sales/Model/ResourceModel/Order/Grid/Collection over sales_order_grid):
  // created_at from/to (inclusive, store-local midnight → UTC bounds), status IN, store_id, plus the keyword
  // search, which Magento runs as MATCH … AGAINST on FTI over (increment_id, billing_name, …, customer_email).
  // The ORM has no runtime full-text search (text indexes are Mongo-only declarations), so the keyword is an OR
  // of case-insensitive substring matches — same rows for a single term, no relevance ranking.
  onEveryEngine(engines, "SUPPORTED order grid: date range + status IN + store + keyword (OR of substring matches)", async (backend) => {
    const { m } = await boot(backend, salesModels);
    await seedOrders(m);
    const from = new Date("2026-11-03T00:00:00Z");
    const to = new Date("2026-11-05T23:59:59Z");
    const keyword = (q: string) =>
      or(
        includesText("increment_id", q, { caseInsensitive: true }),
        includesText("customer_email", q, { caseInsensitive: true }),
        includesText("customer_firstname", q, { caseInsensitive: true }),
        includesText("customer_lastname", q, { caseInsensitive: true })
      );
    const result = {
      range: (await m.order.all().filter(between("created_at", from, to)).sort("created_at").sort("entity_id").list()).map((o) => o.entity_id),
      rangeOpen: await m.order.all().filter(and(gte("created_at", from), lt("created_at", new Date("2026-11-04T00:00:00Z")))).count(),
      processingInStore1: (await m.order.all().filter(and(inList("status", ["processing", "pending"]), eq("store_id", 1))).sort("entity_id").list()).map((o) => o.entity_id),
      searchCostello: (await m.order.all().filter(keyword("COSTELLO")).sort("entity_id").list()).map((o) => o.entity_id),
      searchIncrement: (await m.order.all().filter(keyword("2000")).list()).map((o) => o.entity_id),
      searchEmailDomain: await m.order.all().filter(keyword("@example.de")).count()
    };
    expect(result).toEqual({ range: [3, 4, 5, 6], rangeOpen: 2, processingInStore1: [2, 5, 6], searchCostello: [1, 2, 3, 7], searchIncrement: [4], searchEmailDomain: 1 });
    return result;
  });

  // SUPPORTED — Sales/Model/ResourceModel/Report/Order/Createdat::_aggregateByField: GROUP BY (period, store_id,
  // status) WHERE state NOT IN ('pending_payment','new') with COUNT and SUM((IFNULL(base_grand_total,0) −
  // IFNULL(base_total_canceled,0)) × IFNULL(base_to_global_rate,0)) / SUM(IFNULL(base_total_invoiced,0) × rate).
  // The period is the order date in the store's timezone (getStoreTZOffsetQuery); a zoned dateToString is not
  // available on SQLite (documented), so the SUPPORTED form buckets by UTC date and the zoned one is the GAP below.
  // Amounts are dyadic on purpose — with ordinary cents the sums disagree across engines (bugs.test.ts).
  onEveryEngine(engines, "SUPPORTED sales report: groupByMany(day, store, status) with IFNULL/arith sums, multi-currency rate", async (backend) => {
    const { m } = await boot(backend, salesModels);
    await seedOrders(m);
    const ifnull = (f: string) => coalesce(field(f), 0);
    const groups = await m.order
      .all()
      .filter(notInList("state", ["pending_payment", "new"]))
      .groupByMany([dateToString(field("created_at"), "%Y-%m-%d"), field("store_id"), field("status")], (a) => ({
        orders_count: a.count(),
        total_income_amount: a.sum(mul(sub(ifnull("base_grand_total"), ifnull("base_total_canceled")), ifnull("base_to_global_rate"))),
        total_invoiced_amount: a.sum(mul(ifnull("base_total_invoiced"), ifnull("base_to_global_rate")))
      }));
    // Number(store_id): see the Postgres group-key BUG
    const report = groups
      .map((g) => [g.key[0], Number(g.key[1]), g.key[2], g.orders_count, g.total_income_amount, g.total_invoiced_amount])
      .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
    expect(report).toEqual([
      ["2026-11-02", 1, "complete", 1, 39.5, 39.5],
      ["2026-11-02", 1, "processing", 1, 120.25, 120.25],
      ["2026-11-03", 1, "canceled", 1, 0, 0],
      ["2026-11-03", 2, "complete", 1, 100, 100], // 80 USD base × 1.25 base_to_global_rate
      ["2026-11-05", 1, "processing", 1, 22.5, 22.5],
      ["2026-11-06", 1, "complete", 1, 0, 0] // base_to_global_rate NULL → IFNULL(…, 0)
    ]);
    return report;
  });

  // GAP — the same report bucketed in the store timezone (Magento's getStoreTZOffsetQuery, DST-aware). Zoned
  // dateToString works on the reference, IndexedDB, Postgres, MySQL and Mongo but SQLite throws (documented:
  // strftime has no IANA zones). Pinned on SQLite directly; Europe/Berlin moves the 23:30Z orders to the next day.
  it("GAP zoned report buckets: SQLite rejects dateToString(…, tz); the reference buckets by local day", async () => {
    const run = async (backend: Backend) => {
      const { m } = await boot(backend, salesModels);
      await seedOrders(m);
      const groups = await m.order.all().groupByExpr(dateToString(field("created_at"), "%Y-%m-%d", "Europe/Berlin"), (a) => ({ n: a.count() }));
      return groups.map((g) => [g.key, g.n]).sort();
    };
    expect(await run(engines.reference())).toEqual([
      ["2026-11-02", 2],
      ["2026-11-04", 3],
      ["2026-11-05", 1],
      ["2026-11-06", 1]
    ]);
    const sqlite = await engines.list.find((e) => e.name === "SQLite")!.open();
    await expect(run(sqlite!)).rejects.toThrow(/SQLite can't format a date in timezone/);
  });

  // SUPPORTED — sales_order ⇄ sales_order_item as ORM relations (besides order_id): eager-loaded items (batched,
  // no N+1) read through a second manager with a cold identity map, and the inverse side kept on save.
  onEveryEngine(engines, "SUPPORTED order ⇄ items relations: eager load (cold identity map), inverse side", async (backend) => {
    const { m } = await boot(backend, salesModels);
    await seedOrders(m);
    const orders = await m.order.all().filter(inList("entity_id", [1, 2, 4])).sort("entity_id").list();
    const lines: Array<[number, string, number, number]> = [
      [1, "24-MB01", 1, 34],
      [1, "24-WG080", 1, 5.5],
      [2, "MH01-XS-Black", 2, 52],
      [4, "24-UG06", 4, 20]
    ];
    lines.forEach(([orderId, sku, qty, price], i) => {
      const order = orders.find((o) => o.entity_id === orderId)!;
      m.orderItem.save(m.orderItem.createInstance({ uuid: `oi:${i}`, item_id: 100 + i, order_id: orderId, sku, qty_ordered: qty, price, row_total: qty * price, order }));
    });
    await m.orderItem.persist();
    // a second manager (cold identity map) proves the items come from the store, not from memory
    const fresh = new RepositoryManager({ backend });
    const r = salesModels(fresh);
    await fresh.ready();
    const loaded = await r.order.all().filter(inList("entity_id", [1, 2, 4])).sort("entity_id").list();
    const result = {
      items: loaded.map((o) => [o.increment_id, o.items.map((i) => i.sku).sort()]),
      inverse: loaded.flatMap((o) => o.items.map((i) => i.order?.entity_id === o.entity_id)),
      // the Magento-style integer FK, two queries: complete orders → their items
      completeLines: (await r.orderItem.all().filter(inList("order_id", (await r.order.all().filter(eq("status", "complete")).list()).map((o) => o.entity_id))).sort("item_id").list()).map((i) => [i.sku, i.order?.increment_id])
    };
    expect(result).toEqual({
      items: [["000000001", ["24-MB01", "24-WG080"]], ["000000002", ["MH01-XS-Black"]], ["2000000001", ["24-UG06"]]],
      inverse: [true, true, true, true],
      completeLines: [["24-MB01", "000000001"], ["24-WG080", "000000001"], ["24-UG06", "2000000001"]]
    });
    return result;
  });

  // SUPPORTED (BUG on pg-mem) — Reports bestsellers / "items of complete orders" (sales_order_item JOIN
  // sales_order ON status): the cross-relation filter `eq("order.status", …)` is rewritten to an IN over the related
  // uuids, also under a groupBy. Holds on every engine but pg-mem, whose parser rejects the `#>` the pushed-down
  // to-one reference filter compiles to (bugs.test.ts) — so this case loops over the engines itself.
  it("SUPPORTED cross-relation filter order.status (+ groupBy) agrees with the reference (pg-mem excluded: BUG)", async () => {
    const scenario = async (backend: Backend) => {
      const { m } = await boot(backend, salesModels);
      await seedOrders(m);
      const orders = await m.order.all().filter(inList("entity_id", [1, 2, 4])).sort("entity_id").list();
      for (const [i, [orderId, sku, qty]] of ([[1, "24-MB01", 1], [1, "24-WG080", 1], [2, "MH01-XS-Black", 2], [4, "24-UG06", 4]] as const).entries()) {
        m.orderItem.save(m.orderItem.createInstance({ uuid: `oi:${i}`, item_id: 100 + i, order_id: orderId, sku, qty_ordered: qty, order: orders.find((o) => o.entity_id === orderId)! }));
      }
      await m.orderItem.persist();
      const completeLines = await m.orderItem.all().filter(eq("order.status", "complete")).sort("item_id").list();
      const bestsellers = await m.orderItem.all().filter(eq("order.status", "complete")).groupBy("sku", (a) => ({ qty: a.sum("qty_ordered") }));
      return { completeLines: completeLines.map((i) => i.sku), bestsellers: bestsellers.map((g) => [g.key, g.qty]).sort() };
    };
    const expected = await scenario(engines.reference());
    expect(expected).toEqual({ completeLines: ["24-MB01", "24-WG080", "24-UG06"], bestsellers: [["24-MB01", 1], ["24-UG06", 4], ["24-WG080", 1]] });
    for (const engine of engines.list.filter((e) => e.name !== "Postgres (pg-mem)")) {
      const backend = await engine.open();
      if (!backend) continue;
      try {
        expect([engine.name, await scenario(backend)]).toEqual([engine.name, expected]);
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    }
  }, 120_000);

  // SUPPORTED — long text + Unicode: catalog_product_entity_text.value is MEDIUMTEXT (Page Builder HTML
  // descriptions), sales_order_item.product_options LONGTEXT JSON. ~40 KB of multi-byte text (CJK, emoji, RTL)
  // round-trips unchanged on every engine. Above 65,535 bytes MySQL rejects it — see bugs.test.ts.
  onEveryEngine(engines, "SUPPORTED long Unicode text (40 KB description) and JSON product_options round-trip", async (backend) => {
    const { m } = await boot(backend, (orm) => ({ ...catalogModels(orm), ...defineSales(orm) }));
    const chunk = '<p data-content-type="text">日本語の説明 — Größe XL 🧳 مرحبا</p>\n';
    const description = chunk.repeat(Math.floor(40_000 / Buffer.byteLength(chunk)));
    setValue(m, "description", 1, 0, description);
    const product_options = { info_buyRequest: { qty: 1, super_attribute: { 93: 49, 144: 167 } }, attributes_info: [{ label: "Farbe", value: "Schwarz ⚫" }] };
    m.orderItem.save(m.orderItem.createInstance({ uuid: "oi:1", item_id: 1, order_id: 1, sku: "MH01-XS-Black", product_options }));
    await m.orderItem.persist();
    const back = (await m.productText.all().filter(eq("attribute_id", ATTR.description.attribute_id)).list())[0]!.value as string;
    const item = (await m.orderItem.all().list())[0]!;
    const result = { bytes: Buffer.byteLength(back), same: back === description, options: item.product_options };
    expect(result.same).toBe(true);
    expect(result.bytes).toBeGreaterThan(39_000);
    return result;
  });

  // GAP — money is decimal(20,4) (quantities decimal(12,4)) in Magento, so row_total = price × qty and the sums in
  // the totals collectors are exact. The ORM has only float(): 1.1 × 3 = 3.3000000000000003 on every engine
  // (pinned). Workaround (pinned): store amounts as integer ten-thousandths (×10⁴) and convert at the edge —
  // exact, and SUM agrees on every engine.
  onEveryEngine(engines, "GAP decimal(20,4) money: float artifacts; scaled-integer workaround is exact", async (backend) => {
    const { m } = await boot(backend, (orm) => ({
      ...salesModels(orm),
      // the workaround: the same amounts as integer ten-thousandths (decimal(20,4) × 10⁴)
      itemE4: orm.define({ name: "mg_sales_order_item_e4", properties: { item_id: integer({ unique: true }), order_id: integer(), price_e4: integer(), qty_e4: integer(), row_total_e4: integer() } })
    }));
    const lines: Array<[number, number, number]> = [
      [1, 1.1, 3],
      [2, 0.1, 3],
      [3, 19.99, 3]
    ];
    for (const [i, price, qty] of lines) {
      m.orderItem.save(m.orderItem.createInstance({ uuid: `oi:${i}`, item_id: i, order_id: 1, price, qty_ordered: qty, row_total: 0 }));
      m.itemE4.save(m.itemE4.createInstance({ uuid: `e4:${i}`, item_id: i, order_id: 1, price_e4: Math.round(price * 1e4), qty_e4: qty * 1e4, row_total_e4: 0 }));
    }
    await m.orderItem.persist();
    await m.orderItem.patchWhere(eq("order_id", 1), { row_total: mul(field("price"), field("qty_ordered")) });
    // price_e4 × qty_e4 is in 10⁻⁸ units; divide back to 10⁻⁴ (exact here: qty has no fraction)
    await m.itemE4.patchWhere(eq("order_id", 1), { row_total_e4: mul(field("price_e4"), field("qty_e4")) });
    const floatTotals = (await m.orderItem.all().sort("item_id").list()).map((i) => i.row_total);
    const e4 = (await m.itemE4.all().sort("item_id").list()).map((i) => i.row_total_e4 / 1e4);
    const { sumE4 } = await m.itemE4.all().aggregate((a) => ({ sumE4: a.sum("row_total_e4") }));
    const result = { floatTotals, scaledTotals: e4.map((x) => x / 1e4), scaledSum: sumE4 / 1e8 };
    expect(result).toEqual({ floatTotals: [3.3000000000000003, 0.30000000000000004, 59.97], scaledTotals: [3.3, 0.3, 59.97], scaledSum: 63.57 });
    return result;
  });
});
