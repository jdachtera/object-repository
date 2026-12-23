import type { Backend, FieldSpec, IndexSpec, MigrationTargeting } from "../../core/Backend.ts";

/** A model as its store is told of it (`SchemaAwareBackend.registerModel`). */
export interface DeclaredModel {
  fields: readonly FieldSpec[];
  indexes: readonly IndexSpec[];
}

/** By store, its models as the manager that defined them last declared them. */
const declared = new WeakMap<Backend, Map<string, DeclaredModel>>();

/** The store beneath all layers of `backend`. A layer over more than one store stands for them. */
function storeBeneath(backend: Backend): Backend {
  for (let current = backend; ; ) {
    try {
      const next = (current as Partial<MigrationTargeting>).migrationTarget?.();
      if (!next || next === current) return current;
      current = next;
    } catch {
      return current;
    }
  }
}

/**
 * A manager over `backend` has defined `model` so. That is told to the backend by `registerModel` as well, though later where
 * the model waits for the journal, and only to the layers the manager is over: an access policy may be another one over the
 * same store, and has to know which field holds the value of a renamed one (`FieldSpec.mirroredBy`).
 */
export function declareModel(backend: Backend, model: string, layout: DeclaredModel): void {
  const store = storeBeneath(backend);
  declared.set(store, (declared.get(store) ?? new Map<string, DeclaredModel>()).set(model, layout));
}

/** `model` as a manager over the store beneath `backend` has declared it (`declareModel`). */
export const declaredModel = (backend: Backend, model: string): DeclaredModel | undefined =>
  declared.get(storeBeneath(backend))?.get(model);
