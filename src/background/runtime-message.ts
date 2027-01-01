import * as v from "valibot";
import { settingsSchema } from "../utils/settings";
import { FatalStorageError } from "../utils/fatal-storage";
import { KINDLE_LIMIT, kindleAddress, kindleId, scriptConfig, scriptSecret } from "../utils/kindle";
import { isAdapterError, OperationDefect, OperationInterrupted } from "./api/effect-adapter";

const messageSchema = v.variant("type", [
  v.object({ type: v.literal("getStorageDiagnostic") }),
  v.object({ type: v.literal("getKindleStatus") }),
  v.object({
    type: v.literal("connectKindle"),
    payload: v.object({ owner: v.string(), recipient: kindleAddress }),
  }),
  v.object({
    type: v.literal("connectKindleScript"),
    payload: v.object({ owner: v.string(), config: scriptConfig, secret: scriptSecret }),
  }),
  v.object({ type: v.literal("disconnectKindle"), payload: v.object({ id: kindleId }) }),
  v.object({
    type: v.literal("sendToKindle"),
    payload: v.object({
      owner: v.string(),
      id: kindleId,
      fileName: v.pipe(v.string(), v.maxLength(256), v.endsWith(".epub")),
      epub: v.pipe(
        v.string(),
        v.nonEmpty(),
        v.maxLength(Math.ceil(KINDLE_LIMIT / 3) * 4),
        v.check((data) => {
          const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
          return data.length % 4 === 0 && (data.length / 4) * 3 - padding <= KINDLE_LIMIT;
        }),
      ),
      omittedImages: v.optional(v.boolean()),
    }),
  }),
  v.object({
    type: v.literal("saveArticle"),
    payload: v.object({ url: v.string(), title: v.optional(v.string(), "") }),
  }),
  v.object({ type: v.literal("checkArticle"), payload: v.object({ url: v.string() }) }),
  v.object({
    type: v.literal("deleteArticle"),
    payload: v.object({ articleId: v.union([v.string(), v.number()]) }),
  }),
  v.object({
    type: v.literal("getArticles"),
    payload: v.object({
      page: v.optional(v.number()),
      perPage: v.optional(v.number()),
      search: v.optional(v.string()),
    }),
  }),
  v.object({
    type: v.literal("getPopupState"),
    payload: v.optional(
      v.object({
        url: v.optional(v.string()),
      }),
      {},
    ),
  }),
  v.object({
    type: v.literal("saveSettings"),
    payload: v.object({
      settings: settingsSchema,
      previousQueue: v.optional(v.string()),
      sameAccount: v.optional(v.boolean()),
    }),
  }),
  v.object({ type: v.literal("testConnection"), payload: v.object({ settings: settingsSchema }) }),
]);

export class InvalidRequest extends Error {
  readonly _tag = "InvalidRequest";
  constructor(message = "Invalid runtime request") {
    super(message);
  }
}
export function parseRuntimeMessage(message: unknown) {
  const parsed = v.safeParse(messageSchema, message);
  if (!parsed.success) throw new InvalidRequest();
  return parsed.output;
}

export function invalidRequest(message: string) {
  return { error: message, code: "INVALID_REQUEST", details: {} };
}

const detail = v.union([v.string(), v.number(), v.boolean(), v.object({ name: v.string() })]);
/** What crosses the runtime message boundary: plain, cloneable and free of provider payloads. */
const errorResponseSchema = v.looseObject({
  error: v.string(),
  code: v.pipe(v.string(), v.regex(/^[A-Za-z_]+$/)),
  details: v.record(
    v.string(),
    v.optional(v.union([detail, v.object({ name: v.string(), message: v.string() })])),
  ),
});

/** Classifies a boundary failure: operational (adapter tag), fatal storage, interruption or defect. */
export function errorResponse(error: unknown) {
  const response = classify(error);
  const parsed = v.safeParse(errorResponseSchema, response);
  return parsed.success
    ? response
    : {
        error: "Unexpected background error. Check the extension diagnostics.",
        code: "INTERNAL_DEFECT",
        details: {},
      };
}

function classify(error: unknown) {
  if (error instanceof FatalStorageError) {
    const { operation, cause, remoteOutcome, remoteOperation } = error.diagnostic;
    return { ...error.diagnostic, details: { operation, cause, remoteOutcome, remoteOperation } };
  }
  if (isAdapterError(error) && error._tag !== "FatalStorageFailure") {
    return {
      error: error.message,
      code: error._tag,
      details: {
        operation: error.operation,
        ...(error._tag === "HttpFailure" ? { status: error.status } : {}),
        ...(error._tag === "RateLimitFailure" ? { retryAfterMs: error.retryAfterMs } : {}),
        ...(error._tag === "TimeoutFailure" ? { timeoutMs: error.timeoutMs } : {}),
        ...(error._tag === "InvalidResponseFailure" ? { responseKind: error.responseKind } : {}),
        ...(error._tag === "ProviderFailure" && error.providerCode !== undefined
          ? { providerCode: error.providerCode }
          : {}),
        ...error.mutation,
        ...(error._tag === "BrowserFailure"
          ? { reason: error.reason, ...(error.cause ? { cause: error.cause } : {}) }
          : {}),
        ...(error._tag === "PermissionFailure" ? { permission: error.permission } : {}),
      },
    };
  }
  if (error instanceof InvalidRequest) return invalidRequest(error.message);
  if (error instanceof OperationInterrupted)
    return { error: error.message, code: "OPERATION_INTERRUPTED", details: error.mutation ?? {} };
  if (error instanceof OperationDefect)
    return { error: error.message, code: "INTERNAL_DEFECT", details: error.mutation ?? {} };
  // runOperation classifies every failure above; anything else is a defect.
  return {
    error: "Unexpected background error. Check the extension diagnostics.",
    code: "INTERNAL_DEFECT",
    details: {},
  };
}
