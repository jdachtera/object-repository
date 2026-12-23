import { migrationTarget, type Backend, type IndexSpec, type SchemaAwareBackend } from "../../core/Backend.ts";

/** The indexes `model` is registered with at the store beneath `backend`, whatever wraps it; `undefined` where it can't say. */
export function registeredIndexes(backend: Backend, model: string): IndexSpec[] | undefined {
  try {
    return (migrationTarget(backend) as Backend & Partial<SchemaAwareBackend>).registeredIndexes?.(model);
  } catch {
    return undefined; // more than one store
  }
}

/** The model registered with the store beneath `backend` that `model` names there (`SchemaAwareBackend.registeredAs`). */
export function registeredAs(backend: Backend, model: string): string | undefined {
  try {
    const store = migrationTarget(backend) as Backend & Partial<SchemaAwareBackend>;
    return store.registeredAs ? store.registeredAs(model) : store.registeredIndexes?.(model) && model;
  } catch {
    return undefined; // more than one store
  }
}
