import { migrationTarget, type Backend, type IndexSpec, type SchemaAwareBackend } from "../../core/Backend.ts";

/** The indexes `model` is registered with at the store beneath `backend`, whatever wraps it; `undefined` where it can't say. */
export function registeredIndexes(backend: Backend, model: string): IndexSpec[] | undefined {
  try {
    return (migrationTarget(backend) as Backend & Partial<SchemaAwareBackend>).registeredIndexes?.(model);
  } catch {
    return undefined; // more than one store
  }
}
