/**
 * Relation properties (ARCHITECTURE.md §6).
 *
 * Unlike scalars, relations carry no validator — they are ORM metadata: the target model name
 * (resolved via the RepositoryManager registry at load/save time, so mutual relations have no
 * definition-order problem), the inverse property name for back-reference maintenance, and a
 * lazy flag.
 *
 * The `M` type parameter is the related model's instance type, supplied explicitly by the caller
 * (cross-model inference would require a global type registry). A phantom `__model` field keeps
 * `M` structurally present so `InferModel` can recover it via `infer M`.
 */
/**
 * How a relation is physically stored — the aggregate boundary (ARCHITECTURE.md §6):
 *  - `reference` (default): store uuid(s) and resolve the shared entity by lookup/join/stitch.
 *  - `embed`: store the owned child/children inline as nested documents (composition); reads need
 *    no lookup and the child's lifecycle is tied to the parent. Use only for owned data, never for
 *    shared entities (which would create update anomalies). The child is an instance of its own, never the one that
 *    its model's repository has for that uuid: it says what whoever wrote the parent says.
 */
export type RelationStorage = "embed" | "reference";

/**
 * What removing a related record does to the records referencing it through this relation
 * (`onDelete`), resolved when the removal is persisted and written in the same batch:
 *  - `cascade`: remove them too (and what references them, in turn). Soft-delete is not consulted: they
 *    are deleted, as `ON DELETE CASCADE` deletes.
 *  - `setNull`: clear the reference — a to-one relation becomes `null`, a to-many one drops the id.
 *  - `restrict`: refuse the removal while any record still references it (`ReferenceRestrictError`).
 * Only a hard removal triggers it: a soft-deleted record can be restored, so its references stay.
 */
export type OnDelete = "cascade" | "setNull" | "restrict";

export interface RelationConfig {
  /** Target model name, resolved to a repository at load/save time. */
  model: string;
  /** Inverse property on the related model, kept in sync on save (back-reference maintenance). */
  remoteProperty?: string;
  /** Physical storage strategy; defaults to `reference`. */
  storage?: RelationStorage;
  /** Defer loading until explicitly requested (not yet honoured — relations load eagerly). */
  lazy?: boolean;
  /** What removing the related record does to this one (`reference` storage only; see `OnDelete`). */
  onDelete?: OnDelete;
  /**
   * Resolve a soft-deleted target too (with its marker set) instead of leaving the relation empty — for
   * a reference that must keep showing what it pointed at (an old ticket's deleted form, a post's deleted
   * author). Default `false`: a soft-deleted target reads as missing, as in a query.
   */
  includeDeleted?: boolean;
}

function onDeleteOf(config: RelationConfig): OnDelete | undefined {
  if (config.onDelete !== undefined && config.storage === "embed") {
    throw new Error(`onDelete on an embedded relation to "${config.model}": an embedded child is removed with its parent already.`);
  }
  if (config.onDelete !== undefined && !["cascade", "setNull", "restrict"].includes(config.onDelete)) {
    throw new Error(`onDelete must be "cascade", "setNull" or "restrict", not ${JSON.stringify(config.onDelete)}.`);
  }
  return config.onDelete;
}

export class RelationToOneProperty<M = unknown> {
  readonly kind = "relationToOne" as const;
  readonly targetModel: string;
  readonly remoteProperty: string | undefined;
  readonly storage: RelationStorage;
  readonly lazy: boolean;
  readonly onDelete: OnDelete | undefined;
  readonly includeDeleted: boolean;
  declare readonly __model: M;

  constructor(config: RelationConfig) {
    this.targetModel = config.model;
    this.remoteProperty = config.remoteProperty;
    this.storage = config.storage ?? "reference";
    this.lazy = config.lazy ?? false;
    this.onDelete = onDeleteOf(config);
    this.includeDeleted = config.includeDeleted ?? false;
  }
}

export class RelationToManyProperty<M = unknown> {
  readonly kind = "relationToMany" as const;
  readonly targetModel: string;
  readonly remoteProperty: string | undefined;
  readonly storage: RelationStorage;
  readonly lazy: boolean;
  readonly onDelete: OnDelete | undefined;
  readonly includeDeleted: boolean;
  declare readonly __model: M;

  constructor(config: RelationConfig) {
    this.targetModel = config.model;
    this.remoteProperty = config.remoteProperty;
    this.storage = config.storage ?? "reference";
    this.lazy = config.lazy ?? false;
    this.onDelete = onDeleteOf(config);
    this.includeDeleted = config.includeDeleted ?? false;
  }
}
