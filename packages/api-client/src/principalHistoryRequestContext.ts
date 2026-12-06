import type { HttpOperation } from "@tearleads/validators/operation";
import type { ApiRequestRuntime } from "./apiRequestRuntime";
import { renewalUnlessAborted } from "./sessionRefresh";
import { retiredRequest } from "./sessionResponse";
import type { HttpMethod, RequestFailure, RequestResultOptions } from "./types";

/** Keep continuations within their authentication context without hiding commit uncertainty. */
export class PrincipalHistoryRequestContext {
  readonly options: RequestResultOptions;
  readonly readOnly: boolean;
  private submitted = false;
  private renewedRead = false;
  private restartedRead = false;

  static captureIdentity(runtime: ApiRequestRuntime) {
    return {
      credentialCurrent: runtime.captureCredential(),
      session: runtime.responseRequest.sessionSignal?.(),
    };
  }

  constructor(
    private readonly runtime: ApiRequestRuntime,
    private readonly method: HttpMethod,
    private readonly path: string,
    options: RequestResultOptions | undefined,
    // Requests of one operation share the identity they started under.
    private readonly identity = PrincipalHistoryRequestContext.captureIdentity(
      runtime,
    ),
    readOnly = method === "GET",
    private readonly operation?: Pick<HttpOperation, "method" | "path">,
  ) {
    this.readOnly = readOnly;
    this.options = {
      ...options,
      retryOnSessionExpired:
        options?.retryOnSessionExpired === false ? false : "renew-only",
      onSessionRenewed: () => {
        if (this.readOnly && !options?.signal?.aborted) {
          this.renewedRead = true;
        }
      },
    };
  }

  /**
   * Another request of the same operation, with its own options: an account
   * switch at any point cancels both, while a session renewal in either
   * carries over.
   */
  derive(options: RequestResultOptions): PrincipalHistoryRequestContext {
    return new PrincipalHistoryRequestContext(
      this.runtime,
      this.method,
      this.path,
      options,
      this.identity,
      this.readOnly,
      this.operation,
    );
  }

  cancelled(): boolean {
    return (
      this.identity.session?.aborted === true ||
      this.options.signal?.aborted === true ||
      this.identity.credentialCurrent() === false
    );
  }

  async withCredential<T>(
    signal: AbortSignal | undefined,
    run: () => T | Promise<T>,
  ): Promise<T | null> {
    const owner = this.identity.session;
    const cancellation =
      owner && signal ? AbortSignal.any([owner, signal]) : (owner ?? signal);
    while (!cancellation?.aborted) {
      const state = this.identity.credentialCurrent();
      // Capture the verified bearer for dispatch in this same turn. A provisional
      // installation must finish verification before a continuation can use it.
      if (typeof state === "boolean") return state ? run() : null;
      await renewalUnlessAborted(state, cancellation).catch(() => false);
    }
    return null;
  }

  beforeRequest(): void {
    this.submitted = !this.readOnly;
  }

  afterPreparation(): void {
    this.submitted = false;
  }

  afterReadPage(): void {
    // A completed page is forward progress. A later page may renew again,
    // while repeated 401s within one page still cannot loop indefinitely.
    this.renewedRead = false;
    this.restartedRead = false;
  }

  restartReadAfterRenewal(): boolean {
    if (!this.renewedRead || this.restartedRead || this.cancelled())
      return false;
    this.restartedRead = true;
    return true;
  }

  failure(response?: Response, timedOut = false): RequestFailure {
    void response?.body?.cancel().catch(() => {});
    const failure = {
      code: this.submitted
        ? "principal_history_outcome_unknown"
        : timedOut
          ? "principal_history_request_timed_out"
          : "principal_history_context_changed",
      kind: this.submitted
        ? "outcome-unknown"
        : timedOut
          ? "network"
          : "cancelled",
      message: this.submitted
        ? "Policy request may have committed; refresh before retrying"
        : timedOut
          ? "Principal history request timed out"
          : "Principal history request was cancelled",
      method: this.method,
      operation: this.operation,
      options: {
        ...this.options,
        reportErrors:
          timedOut && this.readOnly && this.options.reportErrors !== false,
      },
      path: this.path,
      status: null,
      statusText: "",
    } as const;
    return this.identity.session?.aborted
      ? { ...retiredRequest(this.method, this.path), ...failure }
      : this.runtime.responseRequest.reportFailure(failure);
  }
}
