import { Effect } from "effect";
import * as v from "valibot";
import { storageShutdownSignal } from "../../utils/fatal-storage";
import { originPatternFromUrl } from "../../utils/backend-permissions";
import {
  BrowserFailure,
  CredentialsFailure,
  HttpFailure,
  InvalidResponseFailure,
  NetworkFailure,
  PermissionFailure,
  ProviderFailure,
  RateLimitFailure,
  TimeoutFailure,
  recordMutationSuccess,
  recordMutationOutcome,
  storageHealthy,
  type TransportError,
} from "./effect-adapter";
import { reportRemoteOutcome } from "../../utils/fatal-storage";

export function isOAuthRejection(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    "error" in data &&
    ["invalid_grant", "invalid_client", "unauthorized_client", "access_denied"].includes(
      String(data.error),
    )
  );
}

export function validate<S extends v.GenericSchema>(schema: S, data: unknown, operation: string) {
  const parsed = v.safeParse(schema, data);
  return parsed.success
    ? Effect.succeed(parsed.output)
    : Effect.fail(new InvalidResponseFailure(operation));
}

export const MAX_AUTO_RETRY_MS = 60_000;
const MILLISECOND_EPOCH_THRESHOLD = 1e12;

/** True when a failure may resolve on a bounded retry without user action. */
export function isTransientError(error: unknown): boolean {
  if (error instanceof NetworkFailure || error instanceof TimeoutFailure) return true;
  if (error instanceof RateLimitFailure) return error.retryAfterMs <= MAX_AUTO_RETRY_MS;
  if (error instanceof HttpFailure || error instanceof ProviderFailure) {
    const status = error.status ?? 0;
    return status === 408 || status === 429 || (status >= 500 && status <= 599);
  }
  return false;
}

function parseRetryAfterHeader(headers: Headers, now = Date.now()): number | undefined {
  const value = headers.get("Retry-After");
  if (value !== null) {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const delay = Number(trimmed) * 1000;
      return Number.isFinite(delay) ? delay : undefined;
    }
    if (!/[a-zA-Z]/.test(trimmed)) return undefined;
    const date = Date.parse(trimmed);
    if (Number.isFinite(date)) {
      const delay = date - now;
      return delay > 0 ? delay : undefined;
    }
    return undefined;
  }
  const resetHeader = headers.get("X-RateLimit-Reset");
  if (resetHeader === null || resetHeader.trim() === "") return undefined;
  const reset = Number(resetHeader);
  if (reset > 0 && Number.isFinite(reset)) {
    const resetMs = reset > MILLISECOND_EPOCH_THRESHOLD ? reset : reset * 1000;
    const delay = resetMs - now;
    return delay > 0 ? delay : undefined;
  }
  return undefined;
}

export function retryAfterDelay(headers: Headers, fallback: number, now = Date.now()): number {
  return parseRetryAfterHeader(headers, now) ?? fallback;
}

export function checkHostPermission(url: string, operation: string) {
  return Effect.gen(function* () {
    yield* storageHealthy;
    const origin = originPatternFromUrl(url);
    if (!origin) return yield* Effect.fail(new PermissionFailure(operation, "server access"));
    const granted = yield* Effect.tryPromise({
      try: () => browser.permissions.contains({ origins: [origin] }),
      catch: () => new BrowserFailure(operation, "unavailable"),
    });
    if (!granted) return yield* Effect.fail(new PermissionFailure(operation, "server access"));
  });
}

export interface EffectRequest {
  readonly operation: string;
  readonly url: string;
  readonly init?: RequestInit;
  readonly timeoutMs?: number;
  readonly rateRetries?: number;
  readonly rateDelayMs?: number;
  readonly authRetries?: number;
  readonly transientRetries?: number;
  readonly transientDelayMs?: number;
  readonly authorization?: Effect.Effect<string, TransportError>;
  readonly onAuthRejected?: (
    authorization: string | undefined,
  ) => Effect.Effect<void, TransportError>;
  readonly recoverAuth?: Effect.Effect<void, TransportError>;
  readonly mutation?: "save" | "delete";
  /** Receives the server's own clock from each successful response. */
  readonly onServerTime?: (time: string) => void;
  readonly beforeAttempt?: Effect.Effect<void, TransportError>;
  readonly responseKind?: "token" | "response";
  /** Returns the raw body instead of parsing JSON. */
  readonly format?: "text";
  /** Maps a provider error envelope in any parsed body to a definitive rejection. */
  readonly providerFailure?: (
    data: unknown,
    status: number,
  ) => ProviderFailure | RateLimitFailure | undefined;
  /**
   * Optional classifier for HTTP 401 JSON responses when a provider reuses 401 for a
   * non-credential rejection. Returning a failure bypasses `onAuthRejected` and `CredentialsFailure`.
   */
  readonly classifyUnauthorized?: (data: unknown) => TransportError | undefined;
  /**
   * A parsed body this rejects is an invalid response; a mutation's outcome stays unknown.
   * A body it accepts is a confirmed success, even if it carries an `error` key.
   */
  readonly confirms?: (data: unknown, status: number) => boolean;
}

// Native fetch stays private; timeout covers headers and the consumed body in one attempt.
export const requestJson = Effect.fn("transport.request")(function* (request: EffectRequest) {
  const { operation, url, mutation } = request;
  const timeoutMs = request.timeoutMs ?? 30000;
  let confirmed = false;
  const unknownOutcome = (
    failure:
      | NetworkFailure
      | TimeoutFailure
      | InvalidResponseFailure
      | HttpFailure
      | ProviderFailure,
  ) =>
    mutation && !confirmed
      ? failure.withMutation({ remoteOperation: mutation, remoteOutcome: "unknown" })
      : failure;
  const attempt = Effect.gen(function* () {
    yield* checkHostPermission(url, operation).pipe(Effect.interruptible);
    if (request.beforeAttempt) yield* request.beforeAttempt.pipe(Effect.interruptible);
    const authorization = request.authorization
      ? yield* request.authorization.pipe(Effect.interruptible)
      : undefined;
    const headers = yield* Effect.try({
      try: () => {
        const headers = new Headers(request.init?.headers);
        if (authorization !== undefined) headers.set("Authorization", authorization);
        return headers;
      },
      catch: () =>
        new InvalidResponseFailure(operation, authorization !== undefined ? "token" : "response"),
    });
    yield* storageHealthy;
    return yield* Effect.gen(function* () {
      const controller = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (controller) => Effect.sync(() => controller.abort()),
      );
      if (mutation)
        yield* recordMutationOutcome({ remoteOperation: mutation, remoteOutcome: "unknown" });
      const response = yield* Effect.tryPromise({
        try: () =>
          fetch(url, {
            ...request.init,
            headers,
            signal: AbortSignal.any([controller.signal, storageShutdownSignal()]),
          }),
        catch: () => unknownOutcome(new NetworkFailure(operation)),
      });
      if (mutation && !response.ok && response.status < 500) yield* recordMutationOutcome();
      if (!response.ok) yield* storageHealthy;
      if (response.status === 401) {
        if (request.classifyUnauthorized) {
          const data = yield* Effect.tryPromise(
            async (): Promise<unknown> => JSON.parse(await response.text()),
          ).pipe(Effect.orElseSucceed(() => undefined));
          const classified = request.classifyUnauthorized(data);
          if (classified) return yield* Effect.fail(classified);
        }
        if (request.onAuthRejected) yield* request.onAuthRejected(authorization);
        return yield* Effect.fail(new CredentialsFailure(operation, true));
      }
      if (response.status === 403) {
        return yield* Effect.fail(new CredentialsFailure(operation, false));
      }
      if (response.status === 429) {
        const headerDelay = parseRetryAfterHeader(response.headers);
        return yield* Effect.fail(
          new RateLimitFailure(
            operation,
            headerDelay ?? request.rateDelayMs ?? 1000,
            headerDelay !== undefined,
          ),
        );
      }
      if (!response.ok) {
        if (request.responseKind === "token" && response.status === 400) {
          const text = yield* Effect.tryPromise({
            try: () => response.text(),
            catch: () => new NetworkFailure(operation),
          });
          const data = yield* Effect.try({
            try: (): unknown => JSON.parse(text),
            catch: () => new InvalidResponseFailure(operation, "token"),
          });
          if (isOAuthRejection(data)) return yield* Effect.fail(new CredentialsFailure(operation));
        }
        if (request.providerFailure) {
          // Best effort: an unreadable rejection body still fails with its HTTP status.
          const data = yield* Effect.tryPromise(
            async (): Promise<unknown> => JSON.parse(await response.text()),
          ).pipe(Effect.orElseSucceed(() => undefined));
          const provider = request.providerFailure(data, response.status);
          if (provider instanceof ProviderFailure) provider.status = response.status;
          if (provider?._tag === "ProviderFailure" && response.status >= 500)
            return yield* Effect.fail(unknownOutcome(provider));
          if (provider) {
            // A rate limit is a definite rejection even with a server-error status.
            if (mutation) yield* recordMutationOutcome();
            return yield* Effect.fail(provider);
          }
        }
        return yield* Effect.fail(
          response.status >= 500
            ? unknownOutcome(new HttpFailure(operation, response.status))
            : new HttpFailure(operation, response.status),
        );
      }
      const serverDate = Date.parse(response.headers.get("Date") ?? "");
      if (Number.isFinite(serverDate)) request.onServerTime?.(new Date(serverDate).toISOString());
      const finishEmptySuccess = Effect.gen(function* () {
        if (mutation) {
          confirmed = true;
          reportRemoteOutcome(mutation, "succeeded");
          yield* recordMutationSuccess(mutation);
        }
        yield* storageHealthy;
        return undefined;
      });
      if (response.status === 204 || response.status === 205) {
        return yield* finishEmptySuccess;
      }
      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: () => unknownOutcome(new NetworkFailure(operation)),
      });
      if (request.format !== "text" && mutation && !request.confirms && text.trim() === "") {
        return yield* finishEmptySuccess;
      }
      const data = yield* Effect.try({
        try: (): unknown => (request.format === "text" ? text : JSON.parse(text)),
        catch: () => unknownOutcome(new InvalidResponseFailure(operation, request.responseKind)),
      });
      const provider = request.providerFailure?.(data, response.status);
      if (provider) {
        if (mutation) yield* recordMutationOutcome();
        yield* storageHealthy;
        return yield* Effect.fail(provider);
      }
      if (request.confirms && !request.confirms(data, response.status)) {
        yield* storageHealthy;
        return yield* Effect.fail(
          unknownOutcome(new InvalidResponseFailure(operation, request.responseKind)),
        );
      }
      if (
        mutation &&
        !request.confirms &&
        typeof data === "object" &&
        data !== null &&
        "error" in data
      ) {
        yield* recordMutationOutcome();
        yield* storageHealthy;
        return yield* Effect.fail(new HttpFailure(operation, response.status));
      }
      if (mutation) {
        confirmed = true;
        reportRemoteOutcome(mutation, "succeeded");
        yield* recordMutationSuccess(mutation);
      }
      yield* storageHealthy;
      return data;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () => Effect.fail(unknownOutcome(new TimeoutFailure(operation, timeoutMs))),
      }),
      Effect.interruptible,
    );
  });

  let authRetries = request.authRetries ?? 0;
  let rateRetries = request.rateRetries ?? 3;
  let transientRetries = request.transientRetries ?? 0;
  const transientBaseDelayMs = request.transientDelayMs ?? 500;
  let backoffAttempt = 0;
  let transientAttempt = 0;
  return yield* attempt.pipe(
    Effect.retry({
      while: (error) =>
        Effect.gen(function* () {
          if (
            error instanceof CredentialsFailure &&
            error.recoverable &&
            request.recoverAuth &&
            authRetries > 0
          ) {
            authRetries--;
            yield* request.recoverAuth;
            return true;
          }
          if (error instanceof RateLimitFailure && rateRetries > 0) {
            if (error.retryAfterMs > MAX_AUTO_RETRY_MS) return false;
            const delayMs = error.serverDirected
              ? error.retryAfterMs
              : Math.min(MAX_AUTO_RETRY_MS, error.retryAfterMs * 2 ** backoffAttempt++);
            rateRetries--;
            yield* Effect.sleep(delayMs);
            return true;
          }
          if (
            transientRetries > 0 &&
            !(error instanceof RateLimitFailure) &&
            isTransientError(error)
          ) {
            const delayMs = Math.min(
              MAX_AUTO_RETRY_MS,
              transientBaseDelayMs * 2 ** transientAttempt++,
            );
            transientRetries--;
            yield* Effect.sleep(delayMs);
            return true;
          }
          return false;
        }),
    }),
    Effect.tapError(() => storageHealthy),
    Effect.interruptible,
  );
});
