export type RemoteOutcome = "succeeded" | "failed" | "unknown";
export interface StorageDiagnostic {
  code: "FATAL_LOCAL_STORAGE";
  operation: string;
  cause: { name: string; message: string };
  remoteOutcome: RemoteOutcome;
  remoteOperation?: string;
  error: string;
}

export class FatalStorageError extends Error {
  readonly _tag = "FatalStorageFailure";
  constructor(readonly diagnostic: StorageDiagnostic) {
    super(diagnostic.error);
    this.name = "FatalStorageError";
  }
}

let fatal: FatalStorageError | undefined;
const shutdown = new AbortController();
const listeners = new Set<(diagnostic: StorageDiagnostic) => void>();

export function getStorageDiagnostic(): StorageDiagnostic | undefined {
  return fatal?.diagnostic;
}

export function assertStorageHealthy(
  remoteOutcome?: RemoteOutcome,
  remoteOperation?: string,
): void {
  if (fatal) {
    if (remoteOutcome && remoteOperation) {
      reportRemoteOutcome(remoteOperation, remoteOutcome);
      throw new FatalStorageError({ ...fatal.diagnostic, remoteOutcome, remoteOperation });
    }
    throw fatal;
  }
}

export function onFatalStorage(listener: (diagnostic: StorageDiagnostic) => void): void {
  listeners.add(listener);
  if (fatal) listener(fatal.diagnostic);
}

export function storageShutdownSignal(): AbortSignal {
  return shutdown.signal;
}

/** The known storage reason in a browser rejection, or undefined if it names none. */
export function browserReportedReason(error: unknown): string | undefined {
  // Browser errors can contain URLs or serialized values. Only expose known storage reasons.
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const reason =
    /QUOTA_BYTES|quota(?: exceeded)?|max(?:imum)? write|disk|space|denied|permission|unavailable|disabled/i.exec(
      message,
    );
  return reason ? `Browser reported: ${reason[0].toLowerCase()}` : undefined;
}

export function safeCause(error: unknown): StorageDiagnostic["cause"] {
  const name = error instanceof Error ? error.name : "StorageError";
  return {
    name: /^[a-zA-Z]{1,64}$/.test(name) ? name : "StorageError",
    message: browserReportedReason(error) ?? "Browser rejected the local storage operation",
  };
}

function publishDiagnostic(): void {
  if (!fatal) return;
  for (const listener of listeners) {
    try {
      listener(fatal.diagnostic);
    } catch {
      /* Diagnostics must not replace the storage failure. */
    }
  }
}

function stopStorage(
  operation: string,
  error: unknown,
  remoteOutcome: RemoteOutcome,
  remoteOperation?: string,
): FatalStorageError {
  if (!fatal) {
    const cause = safeCause(error);
    const remote =
      remoteOutcome === "succeeded"
        ? `Remote ${remoteOperation || "operation"} succeeded. Do not repeat it.`
        : `Remote ${remoteOperation || "outcome"}: ${remoteOutcome}.`;
    fatal = new FatalStorageError({
      code: "FATAL_LOCAL_STORAGE",
      operation,
      cause,
      remoteOutcome,
      remoteOperation,
      error: `Pouch stopped: ${operation} failed. ${cause.name}: ${cause.message}. ${remote} Restart the extension to check storage before resuming. Already-sent operations cannot be rolled back.`,
    });
    shutdown.abort(fatal);
    publishDiagnostic();
  } else if (remoteOutcome !== "unknown" && remoteOperation) {
    reportRemoteOutcome(remoteOperation, remoteOutcome);
  }
  return remoteOperation && remoteOutcome !== "unknown"
    ? new FatalStorageError({ ...fatal.diagnostic, remoteOutcome, remoteOperation })
    : fatal;
}

/** A browser/backend mutation can finish after shutdown has already started. */
export function reportRemoteOutcome(operation: string, outcome: RemoteOutcome): void {
  if (
    !fatal ||
    (fatal.diagnostic.remoteOutcome === outcome && fatal.diagnostic.remoteOperation === operation)
  )
    return;
  fatal.diagnostic.remoteOutcome = outcome;
  fatal.diagnostic.remoteOperation = operation;
  fatal.diagnostic.error +=
    outcome === "succeeded"
      ? ` Remote ${operation} succeeded. Do not repeat it.`
      : ` Remote ${operation}: ${outcome}.`;
  fatal.message = fatal.diagnostic.error;
  publishDiagnostic();
}

const RETRY_DELAYS_MS = [250, 1000];

/**
 * Repeats a storage call that failed for a passing reason, e.g. a locked or busy database. These
 * calls write whole values, so repeating one is safe. A full disk or quota won't clear by itself.
 */
async function withRetries<A>(call: () => Promise<A>): Promise<A> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
      if (attempt >= RETRY_DELAYS_MS.length || /quota|disk|space/i.test(text)) throw error;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, RETRY_DELAYS_MS[attempt]);
      });
      if (fatal) throw error;
    }
  }
}

async function localWrite(
  operation: string,
  write: () => Promise<void>,
  remoteOutcome: RemoteOutcome = "unknown",
  remoteOperation?: string,
): Promise<void> {
  assertStorageHealthy(remoteOutcome, remoteOperation);
  try {
    await withRetries(write);
  } catch (error) {
    throw stopStorage(operation, error, remoteOutcome, remoteOperation);
  }
  assertStorageHealthy(remoteOutcome, remoteOperation);
}

export function setLocal(
  operation: string,
  values: Record<string, unknown>,
  remoteOutcome?: RemoteOutcome,
  remoteOperation?: string,
): Promise<void> {
  return localWrite(
    operation,
    () => browser.storage.local.set(values),
    remoteOutcome,
    remoteOperation,
  );
}

export function removeLocal(operation: string, keys: string | string[]): Promise<void> {
  return localWrite(operation, () => browser.storage.local.remove(keys));
}

let healthCheck: Promise<void> | undefined;
/** Every new background instance checks reads, writes and removal before accepting normal work. */
export function checkStorageOnStartup(): Promise<void> {
  assertStorageHealthy();
  healthCheck ??= (async () => {
    const key = "pouch_storage_health";
    const readCheck = withRetries(() => browser.storage.local.get(key)).catch((error) => {
      throw stopStorage("startup storage read check", error, "unknown");
    });
    const writeCheck = setLocal("startup storage health check", { [key]: true });
    await Promise.all([readCheck, writeCheck]);
    await removeLocal("startup storage health cleanup", key);
  })();
  return healthCheck;
}
