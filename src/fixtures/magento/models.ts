/**
 * A slice of Magento 2's MySQL schema (app/code/Magento/{Store,Eav,Catalog,ConfigurableProduct,
 * CatalogInventory,UrlRewrite,Customer,SalesSequence,Quote,Sales}/etc/db_schema.xml at magento/magento2
 * 20994ef879ae2c4e4c99c2b78f3eac3fd741d3ea) rebuilt on object-repository's public API — the data layer an
 * application author would write to port Magento's hardest structures. Every model is prefixed `mg_`
 * (the engine harness drops the tables with that prefix between cases).
 *
 * Modeling decisions (each is a data point for the README's pattern table, not glossed over):
 * - Magento's integer surrogate keys (`entity_id`, `attribute_id`, …) stay as real `integer()` columns,
 *   because the application filters, joins and orders by them (`ORDER BY e.entity_id DESC`). The ORM's
 *   own `uuid` is set to a deterministic natural key (`"p:12"`, `"12:73:1"` for an EAV value row), so a
 *   write is idempotent and a composite primary key (`catalog_product_website`, the EAV value tables)
 *   needs no separate column.
 * - Composite unique keys (`(request_path, store_id)`, `(entity_id, attribute_id, store_id)`, …) are
 *   model-level `unique` indexes, exactly as in db_schema.xml.
 * - `decimal(20,4)` money and `decimal(12,4)` quantities are `float()` — the ORM has no decimal type
 *   (see the decimal GAP in app.test.ts).
 * - `timestamp` columns are `date()` (epoch ms). `bigint unsigned` ids beyond 2^53 cannot be `integer()`
 *   (a JS number); `customer_visitor.visitor_id` is a zero-padded decimal string in a `text()` column.
 * - EAV: one value model per backend type (`_varchar`, `_int`, `_decimal`, `_text`), each
 *   `(entity_id, attribute_id, store_id, value)` with the same unique key Magento declares. Store 0 is the
 *   admin/default scope every store view falls back to.
 * - Category EAV values that the tree code reads (`name`, `is_active`) are folded into the category row
 *   for this slice; the EAV store-fallback pattern is exercised on products.
 * - `sales_sequence_meta` + `sales_sequence_profile` + the per-store `sequence_order_N` table collapse into
 *   one counter row per (entity_type, store_id): the ORM has no auto-increment, which is what
 *   `sequence_order_N` exists for.
 * - Payment (`sales_order_payment`) is folded into the order row (`payment_method` +
 *   `payment_additional_information` json), as Magento's order grid denormalizes it.
 * - `sales_order` ⇄ `sales_order_item` additionally carry ORM relations (`items` / `order`) besides the
 *   Magento-style integer `order_id`, to exercise eager loading, inverse maintenance and cross-relation
 *   filters.
 */
import { z } from "zod";
import type { RepositoryManager } from "../../repository/RepositoryManager.ts";
import type { Repository } from "../../repository/Repository.ts";
import type { InferModel, PropertyMap } from "../../properties/infer.ts";
import { text, integer, float, boolean, date, json, relationToMany, relationToOne } from "../../properties/factories.ts";
import type { ScalarProperty } from "../../properties/ScalarProperty.ts";

/** Magento's admin/default scope: every store-scoped EAV value falls back to this store's row. */
export const DEFAULT_STORE_ID = 0;

/** eav_entity_type ids as Magento installs them (Customer/Catalog setup). */
export const ENTITY_TYPE = { customer: 1, category: 3, product: 4 } as const;

/** catalog_eav_attribute.is_global */
export const SCOPE = { store: 0, global: 1, website: 2 } as const;

export const BACKEND_TYPES = ["varchar", "int", "decimal", "text"] as const;
export type BackendType = (typeof BACKEND_TYPES)[number];

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Store
// ─────────────────────────────────────────────────────────────────────────────────────────────

export function defineStore(orm: RepositoryManager) {
  const store = orm.define({
    name: "mg_store",
    properties: {
      store_id: integer({ unique: true }),
      code: text({ unique: true }),
      website_id: integer({ index: true }),
      group_id: integer(),
      name: text(),
      sort_order: integer({ default: 0 }),
      is_active: boolean({ default: true }),
      /** general/locale/timezone config, resolved per store (core_config_data in Magento) */
      timezone: text({ default: "UTC" })
    },
    indexes: [{ name: "is_active_sort_order", fields: ["is_active", "sort_order"] }]
  });
  return { store };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// EAV metadata + product entity and its per-backend-type value tables
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** One EAV value model per backend type, all with Magento's `(entity_id, attribute_id, store_id)` key. */
function eavValueModel<V extends ScalarProperty<any, any>>(orm: RepositoryManager, name: string, value: V) {
  return orm.define({
    name,
    properties: {
      entity_id: integer(),
      attribute_id: integer({ index: true }),
      store_id: integer({ index: true }),
      value
    },
    indexes: [{ name: "entity_attribute_store", fields: ["entity_id", "attribute_id", "store_id"], unique: true }]
  });
}

export function defineEav(orm: RepositoryManager) {
  const eavAttribute = orm.define({
    name: "mg_eav_attribute",
    properties: {
      attribute_id: integer({ unique: true }),
      entity_type_id: integer(),
      attribute_code: text(),
      backend_type: text({ schema: z.enum(["static", ...BACKEND_TYPES, "datetime"]) }),
      frontend_input: text(),
      frontend_label: text(),
      is_required: boolean({ default: false }),
      is_user_defined: boolean({ default: true }),
      is_unique: boolean({ default: false }),
      /** catalog_eav_attribute.is_global (folded in): 0 store view, 1 global, 2 website */
      is_global: integer({ default: SCOPE.store })
    },
    indexes: [
      { name: "entity_type_attribute_code", fields: ["entity_type_id", "attribute_code"], unique: true },
      { name: "frontend_input_entity_type_user_defined", fields: ["frontend_input", "entity_type_id", "is_user_defined"] }
    ]
  });

  // eav_entity_attribute — which attributes an attribute set carries, in which group, in what order.
  const eavEntityAttribute = orm.define({
    name: "mg_eav_entity_attribute",
    properties: {
      entity_type_id: integer(),
      attribute_set_id: integer(),
      attribute_group_id: integer(),
      attribute_id: integer({ index: true }),
      sort_order: integer({ default: 0 })
    },
    indexes: [
      { name: "attribute_set_attribute", fields: ["attribute_set_id", "attribute_id"], unique: true },
      { name: "attribute_group_attribute", fields: ["attribute_group_id", "attribute_id"], unique: true },
      { name: "attribute_set_sort_order", fields: ["attribute_set_id", "sort_order"] }
    ]
  });

  // eav_attribute_group — the tabs/fieldsets of an attribute set.
  const eavAttributeGroup = orm.define({
    name: "mg_eav_attribute_group",
    properties: {
      attribute_group_id: integer({ unique: true }),
      attribute_set_id: integer(),
      attribute_group_name: text(),
      attribute_group_code: text(),
      sort_order: integer({ default: 0 })
    },
    indexes: [
      { name: "set_group_code", fields: ["attribute_set_id", "attribute_group_code"], unique: true },
      { name: "set_sort_order", fields: ["attribute_set_id", "sort_order"] }
    ]
  });

  // eav_attribute_option + eav_attribute_option_value — select/multiselect options and their per-store labels.
  const eavAttributeOption = orm.define({
    name: "mg_eav_attribute_option",
    properties: { option_id: integer({ unique: true }), attribute_id: integer({ index: true }), sort_order: integer({ default: 0 }) }
  });
  const eavAttributeOptionValue = orm.define({
    name: "mg_eav_attribute_option_value",
    properties: { option_id: integer({ index: true }), store_id: integer({ index: true }), value: text() },
    indexes: [{ name: "store_option", fields: ["store_id", "option_id"], unique: true }]
  });

  return { eavAttribute, eavEntityAttribute, eavAttributeGroup, eavAttributeOption, eavAttributeOptionValue };
}

export function defineCatalog(orm: RepositoryManager) {
  const product = orm.define({
    name: "mg_catalog_product_entity",
    timestamps: true, // created_at / updated_at (named createdAt / updatedAt here)
    properties: {
      entity_id: integer({ unique: true }),
      attribute_set_id: integer({ index: true }),
      type_id: text({ schema: z.enum(["simple", "configurable", "virtual", "bundle", "grouped", "downloadable"]), default: "simple" }),
      sku: text({ unique: true }),
      has_options: boolean({ default: false }),
      required_options: boolean({ default: false })
    }
  });

  // catalog_product_entity_{varchar,int,decimal,text}: varchar(255) / int / decimal(20,6) / mediumtext.
  const productVarchar = eavValueModel(orm, "mg_catalog_product_entity_varchar", text({ length: 255 }));
  const productInt = eavValueModel(orm, "mg_catalog_product_entity_int", integer());
  const productDecimal = eavValueModel(orm, "mg_catalog_product_entity_decimal", float());
  const productText = eavValueModel(orm, "mg_catalog_product_entity_text", text());

  // catalog_product_website — composite PK (product_id, website_id) → deterministic uuid "p:w".
  const productWebsite = orm.define({
    name: "mg_catalog_product_website",
    properties: { product_id: integer(), website_id: integer({ index: true }) },
    indexes: [{ name: "product_website", fields: ["product_id", "website_id"], unique: true }]
  });

  const category = orm.define({
    name: "mg_catalog_category_entity",
    timestamps: true,
    properties: {
      entity_id: integer({ unique: true }),
      attribute_set_id: integer({ default: 3 }),
      parent_id: integer({ default: 0 }),
      /** materialized path of entity ids: "1/2/5" */
      path: text({ index: true }),
      position: integer(),
      level: integer({ index: true, default: 0 }),
      children_count: integer({ default: 0 }),
      // EAV in Magento (catalog_category_entity_varchar/int), folded in for this slice:
      name: text(),
      is_active: boolean({ default: true })
    },
    indexes: [{ name: "parent_id_level_position", fields: ["parent_id", "level", "position"] }]
  });

  // catalog_category_product — product ↔ category with a per-category position.
  const categoryProduct = orm.define({
    name: "mg_catalog_category_product",
    properties: { category_id: integer(), product_id: integer({ index: true }), position: integer({ default: 0 }) },
    indexes: [
      { name: "category_product", fields: ["category_id", "product_id"], unique: true },
      { name: "category_product_position", fields: ["category_id", "product_id", "position"] }
    ]
  });

  // ConfigurableProduct: catalog_product_super_link (child → parent) and catalog_product_super_attribute.
  const superLink = orm.define({
    name: "mg_catalog_product_super_link",
    properties: { product_id: integer(), parent_id: integer({ index: true }) },
    indexes: [{ name: "product_parent", fields: ["product_id", "parent_id"], unique: true }]
  });
  const superAttribute = orm.define({
    name: "mg_catalog_product_super_attribute",
    properties: { product_id: integer(), attribute_id: integer(), position: integer({ default: 0 }) },
    indexes: [{ name: "product_attribute", fields: ["product_id", "attribute_id"], unique: true }]
  });

  return { product, productVarchar, productInt, productDecimal, productText, productWebsite, category, categoryProduct, superLink, superAttribute };
}

export type ProductValueModels = Pick<ReturnType<typeof defineCatalog>, "productVarchar" | "productInt" | "productDecimal" | "productText">;

/** The value repository for a backend type — how Magento picks `catalog_product_entity_<type>`. */
export function valueTable(models: ProductValueModels, type: BackendType) {
  return { varchar: models.productVarchar, int: models.productInt, decimal: models.productDecimal, text: models.productText }[type] as Repository<
    PropertyMap & { entity_id: ScalarProperty<number, number>; attribute_id: ScalarProperty<number, number>; store_id: ScalarProperty<number, number>; value: ScalarProperty<any, any> }
  >;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Inventory + URL rewrites
// ─────────────────────────────────────────────────────────────────────────────────────────────

export function defineInventory(orm: RepositoryManager) {
  const stockItem = orm.define({
    name: "mg_cataloginventory_stock_item",
    properties: {
      item_id: integer({ unique: true }),
      product_id: integer(),
      stock_id: integer({ default: 1 }),
      website_id: integer({ default: 0 }),
      qty: float(), // decimal(12,4), nullable
      min_qty: float({ default: 0 }),
      is_in_stock: integer({ default: 0 }), // smallint 0/1, as Magento declares it (and compares `= 1`)
      manage_stock: boolean({ default: true }),
      backorders: integer({ default: 0 }),
      low_stock_date: date()
    },
    indexes: [
      { name: "product_stock", fields: ["product_id", "stock_id"], unique: true },
      { name: "website_product", fields: ["website_id", "product_id"] }
    ]
  });
  return { stockItem };
}

export function defineUrlRewrite(orm: RepositoryManager) {
  const urlRewrite = orm.define({
    name: "mg_url_rewrite",
    properties: {
      url_rewrite_id: integer({ unique: true }),
      entity_type: text(), // 'product' | 'category' | 'cms-page' | 'custom' — a polymorphic reference
      entity_id: integer({ index: true }),
      request_path: text(),
      target_path: text({ index: true }),
      redirect_type: integer({ default: 0 }), // 0 | 301 | 302
      store_id: integer(),
      description: text(),
      is_autogenerated: boolean({ default: false }),
      metadata: text() // serialized JSON, e.g. {"category_id":"3"} — compared as a string, like the varchar column
    },
    indexes: [
      { name: "request_path_store_id", fields: ["request_path", "store_id"], unique: true },
      { name: "store_id_entity_id", fields: ["store_id", "entity_id"] },
      { name: "entity_type_metadata_is_autogenerated", fields: ["entity_type", "metadata", "is_autogenerated"] }
    ]
  });
  return { urlRewrite };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Customer, sequences, quote, order
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * An unsigned 64-bit id (`bigint unsigned`) as the application stores it: a 20-digit zero-padded decimal string
 * in a text() column, so string order == numeric order on every engine. The ORM has no bigint type, and a
 * `scalar()` with a BigInt codec can't be filtered on the SQL engines (see bugs.test.ts).
 */
export const visitorKey = (id: bigint): string => {
  if (id < 0n || id > 18446744073709551615n) throw new RangeError("not an unsigned 64-bit id");
  return id.toString().padStart(20, "0");
};

export function defineCustomer(orm: RepositoryManager) {
  const customer = orm.define({
    name: "mg_customer_entity",
    timestamps: true,
    properties: {
      entity_id: integer({ unique: true }),
      website_id: integer({ index: true }),
      email: text(),
      /**
       * Workaround column: Magento's `email = :email` check and the UNIQUE(email, website_id) key are
       * case-insensitive because MySQL's utf8_general_ci collation folds case. The ORM compares strings
       * exactly on every engine, so the application keeps a normalized copy and puts the unique key on it.
       */
      email_normalized: text(),
      group_id: integer({ default: 1 }),
      store_id: integer(),
      firstname: text(),
      lastname: text(),
      is_active: boolean({ default: true }),
      dob: date()
    },
    indexes: [
      { name: "email_website_id", fields: ["email", "website_id"], unique: true },
      { name: "email_normalized_website_id", fields: ["email_normalized", "website_id"], unique: true },
      { name: "firstname", fields: ["firstname"] },
      { name: "lastname", fields: ["lastname"] }
    ]
  });

  // customer_visitor — visitor_id is `bigint unsigned` identity.
  const visitor = orm.define({
    name: "mg_customer_visitor",
    properties: {
      visitor_id: text({ unique: true }), // bigint unsigned → visitorKey()
      customer_id: integer(),
      session_id: text(),
      last_visit_at: date({ index: true })
    }
  });
  return { customer, visitor };
}

export function defineSales(orm: RepositoryManager) {
  // sales_sequence_meta + sales_sequence_profile + sequence_<entity>_<store>, collapsed into one counter row.
  const sequence = orm.define({
    name: "mg_sales_sequence",
    properties: {
      entity_type: text(), // 'order' | 'invoice' | 'creditmemo' | 'shipment'
      store_id: integer(),
      prefix: text(),
      suffix: text(),
      start_value: integer({ default: 1 }),
      step: integer({ default: 1 }),
      /** last value handed out (the auto-increment of sequence_<entity>_<store>) */
      sequence_value: integer({ default: 0 })
    },
    indexes: [{ name: "entity_type_store_id", fields: ["entity_type", "store_id"], unique: true }]
  });

  const quote = orm.define({
    name: "mg_quote",
    timestamps: true,
    properties: {
      entity_id: integer({ unique: true }),
      store_id: integer(),
      customer_id: integer(), // null for a guest cart
      customer_email: text(),
      customer_is_guest: boolean({ default: false }),
      is_active: boolean({ default: true }),
      reserved_order_id: text(),
      base_currency_code: text(),
      quote_currency_code: text(),
      base_to_quote_rate: float({ default: 1 }),
      items_count: integer({ default: 0 }),
      items_qty: float({ default: 0 }),
      grand_total: float({ default: 0 }),
      base_grand_total: float({ default: 0 })
    },
    indexes: [{ name: "customer_id_store_id_is_active", fields: ["customer_id", "store_id", "is_active"] }]
  });

  const quoteItem = orm.define({
    name: "mg_quote_item",
    properties: {
      item_id: integer({ unique: true }),
      quote_id: integer({ index: true }),
      product_id: integer(),
      parent_item_id: integer(),
      product_type: text(),
      sku: text(),
      name: text(),
      qty: float(),
      price: float(),
      base_price: float(),
      row_total: float(),
      base_row_total: float()
    }
  });

  const order = orm.define({
    name: "mg_sales_order",
    properties: {
      ...orderScalars(),
      items: relationToMany<OrderItemModel>({ model: "mg_sales_order_item", remoteProperty: "order" })
    },
    indexes: [
      { name: "increment_id_store_id", fields: ["increment_id", "store_id"], unique: true },
      { name: "status", fields: ["status"] },
      { name: "state", fields: ["state"] },
      { name: "customer_id", fields: ["customer_id"] },
      { name: "store_state_created", fields: ["store_id", "state", "created_at"] },
      { name: "customer_email_is_guest_store", fields: ["customer_email", "customer_is_guest", "store_id"] }
    ]
  });

  const orderItem = orm.define({
    name: "mg_sales_order_item",
    properties: {
      ...orderItemScalars(),
      order: relationToOne<OrderModel>({ model: "mg_sales_order", remoteProperty: "items" })
    }
  });

  const orderAddress = orm.define({
    name: "mg_sales_order_address",
    properties: {
      entity_id: integer({ unique: true }),
      parent_id: integer({ index: true }),
      quote_address_id: integer(),
      address_type: text({ schema: z.enum(["billing", "shipping"]) }),
      firstname: text(),
      lastname: text(),
      street: text(),
      city: text(),
      postcode: text(),
      country_id: text(),
      email: text(),
      telephone: text()
    }
  });

  return { sequence, quote, quoteItem, order, orderItem, orderAddress };
}

// sales_order / sales_order_item scalar columns, kept apart so the relation target types can be named
// (a mutually-recursive Order ⇄ Item type can't infer itself mid-definition — see README "Relations").
function orderScalars() {
  return {
    entity_id: integer({ unique: true }),
    increment_id: text(),
    store_id: integer(),
    state: text(),
    status: text(),
    quote_id: integer(),
    customer_id: integer(), // null for guests
    customer_is_guest: boolean({ default: false }),
    customer_email: text(),
    customer_firstname: text(),
    customer_lastname: text(),
    customer_note: text(), // nullable TEXT
    base_currency_code: text(),
    order_currency_code: text(),
    global_currency_code: text(),
    base_to_global_rate: float(),
    base_to_order_rate: float(),
    base_grand_total: float(),
    grand_total: float(),
    base_subtotal: float(),
    subtotal: float(),
    base_total_canceled: float(),
    base_total_invoiced: float(),
    base_total_paid: float(),
    base_total_refunded: float(),
    total_qty_ordered: float(),
    payment_method: text(),
    payment_additional_information: json<Record<string, string | number | null>>(),
    created_at: date({ index: true }),
    updated_at: date()
  };
}

function orderItemScalars() {
  return {
    item_id: integer({ unique: true }),
    order_id: integer({ index: true }),
    parent_item_id: integer(),
    quote_item_id: integer(),
    store_id: integer(),
    product_id: integer(),
    product_type: text(),
    sku: text(),
    name: text(),
    /** longtext serialized buy request / configurable options */
    product_options: json<Record<string, unknown>>(),
    qty_ordered: float(),
    price: float(),
    base_price: float(),
    row_total: float(),
    base_row_total: float()
  };
}

export type OrderModel = InferModel<ReturnType<typeof orderScalars>> & { items: OrderItemModel[] };
export type OrderItemModel = InferModel<ReturnType<typeof orderItemScalars>> & { order: OrderModel | null };

/** Every model of the slice (the full schema, as the app would boot it). */
export function defineMagentoModels(orm: RepositoryManager) {
  return {
    ...defineStore(orm),
    ...defineEav(orm),
    ...defineCatalog(orm),
    ...defineInventory(orm),
    ...defineUrlRewrite(orm),
    ...defineCustomer(orm),
    ...defineSales(orm)
  };
}
