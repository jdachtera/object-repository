/**
 * Core contracts for the composable backend architecture.
 *
 * These are the stable seams every layer implements (ARCHITECTURE.md): runtime-free type
 * declarations that the concrete stores, decorators, transports and sync engine are built against.
 */
export type {
  SchemaVersioning,
  JsonValue,
  JsonObject,
  Uuid,
  Context,
  Identity,
  Capabilities,
  SortKey,
  Paging
} from "./types.ts";
export { SYSTEM_CONTEXT } from "./types.ts";
export { generateUuid } from "./uuid.ts";

export type {
  ExpressionNode,
  Comparator,
  QueryPlan,
  ValueNode,
  TextMode,
  ArithOp,
  DatePart,
  AggregatePlan,
  AggregateStage,
  AggregateOp,
  AggregateResultRow,
  WindowPlan,
  WindowFn,
  WindowFnKind
} from "./QueryPlan.ts";

export type {
  Backend,
  CompilingBackend,
  PersistResult,
  PersistedChange,
  InsertMode,
  UnmetRemoval,
  PendingQueue,
  IndexSpec,
  IndexField,
  FieldSpec,
  SchemaAwareBackend,
  CountingBackend,
  AggregatingBackend,
  WindowingBackend,
  PatchOp,
  PatchingBackend,
  MultiPatchingBackend,
  RewritingBackend,
  CheckingBackend,
  SerialPatchingBackend,
  Rewritten,
  UpsertingBackend,
  RawQueryable,
  TransactionalBackend,
  LeasingBackend,
  MigrationLoweringBackend,
  MigrationTargeting,
  RelatedPushdownBackend,
  RecursingBackend,
  JoiningBackend,
  TextSearchingBackend,
  TextSearchOptions,
  VectorSearchingBackend,
  VectorSearch,
  ChangeEvent,
  ChangeListener,
  Unsubscribe
} from "./Backend.ts";
export {
  ProvisionWarning,
  isProvisionWarning,
  isSchemaAware,
  isCounting,
  isRelatedPushdown,
  isRecursing,
  isJoining,
  isTextSearching,
  isVectorSearching,
  isAggregating,
  isWindowing,
  isPatching,
  isMultiPatching,
  isRewriting,
  isChecking,
  isSerialPatching,
  isUpserting,
  isRawQueryable,
  isTransactional,
  isLeasing,
  isMigrationLowering,
  isReservedModel,
  migrationTarget
} from "./Backend.ts";

export type { VectorMetric } from "./vector.ts";
export {
  ObjectRepositoryError, ReferenceRestrictError, RemoteError, RemovalConditionError, ScanLimitError, TransactionConflictError, isObjectRepositoryError
} from "./errors.ts";

export type {
  SyncTarget,
  SyncCursor,
  SyncChange,
  SyncHandshake,
  SyncPullOptions,
  SyncPushOptions,
  SyncJudge,
  SyncLogged,
  SyncPullResult,
  SyncPushResult,
  SyncRejection,
  SyncIgnored,
  SyncChangesListener,
  ConflictPolicy
} from "./SyncTarget.ts";

export type {
  Transport,
  TransportAdapter,
  WireMethod,
  WireRequest,
  WireResponse,
  WireError,
  WireUnsubscribe
} from "./Transport.ts";
export { checkSchemaCompatibility, enforceSchema, isSchemaRefusal, type SchemaAdvertisement, type SchemaCompatibility, type SchemaRefusalCode } from "./schema.ts";
