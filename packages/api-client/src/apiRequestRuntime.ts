import type { HttpOperation } from "@tearleads/validators/operation";
import type { ApiRequestInstrumentation } from "./apiRequestMetrics";
import { createSessionMetadataReader } from "./boundedMetadataResponse";
import { measureApiRequest } from "./measureApiRequest";
import {
  type ApiNetworkError,
  networkFailureMessage,
  settleNetworkFailure,
} from "./networkFailure";
import {
  type CreateRequestFailureInput,
  createRequestFailure,
} from "./requestFailureFactory";
import {
  bindPrototypeMethods,
  describeErrorResponse,
  type ErrorResponseDescription,
  isSuccessfulResponse,
  normalizeApiBaseUrl,
  requestFailureKey,
  responseApiVersion,
} from "./requestInternals";
import { resourceRequestActivity } from "./resourceRequestActivity";
import { shouldRetryAfterSessionExpired } from "./sessionRefresh";
import {
  type SessionBoundary,
  SessionRenewalTracker,
  sessionAuthChallengeBytes,
} from "./sessionRenewal";
import {
  sessionRequestInit,
  sessionResponseRequest,
  verificationRequestOptions,
} from "./sessionRequestInit";
import {
  readSessionJson,
  requestRetired,
  retiredRequest,
  retiredResponse,
} from "./sessionResponse";
import type {
  HttpMethod,
  OperationRequestFn,
  OperationRequestResultFn,
  OperationResponseRequestFn,
  RequestBody,
  RequestFailure,
  RequestResult,
  RequestResultOptions,
  ResponseRequestValidationFailureInput,
} from "./types";
import { privateRead } from "./types";

type ExpiredHandler = () => boolean | Promise<boolean>;
type PaymentRequiredHandler = (organizationId: string | null) => void;

export class ApiRequestRuntime {
  private readonly readMetadata: ReturnType<typeof createSessionMetadataReader>;
  private authToken: string | null = null;
  private readonly sessionRenewals = new SessionRenewalTracker(
    () => this.authToken,
  );
  private readonly baseUrl: string;
  private onError: ((message: string) => void) | null = null;
  private onNetworkError: (() => void) | null = null;
  private onNetworkSuccess: (() => void) | null = null;
  private onNetworkFailure: ((error: ApiNetworkError) => void) | null = null;
  private onApiVersion: ((version: number) => void) | null = null;
  private onSessionExpired: ExpiredHandler | null = null;
  private onPaymentRequired: PaymentRequiredHandler | null = null;
  private readonly requestFailuresByKey = new Map<string, RequestFailure>();
  readonly request: OperationRequestFn;
  readonly requestResult: OperationRequestResultFn;
  readonly responseRequest: OperationResponseRequestFn;

  constructor(
    baseUrl?: string | null,
    private readonly instrumentation?: ApiRequestInstrumentation,
  ) {
    this.readMetadata = createSessionMetadataReader(
      Boolean(instrumentation?.verificationDeadline),
    );
    this.baseUrl = normalizeApiBaseUrl(baseUrl);
    bindPrototypeMethods(this, ApiRequestRuntime.prototype);
    this.request = this.makeRequest;
    this.requestResult = this.makeRequestResult;
    this.responseRequest = sessionResponseRequest(
      this.makeResponseRequest,
      this.reportResponseRequestFailure,
      () => this.sessionRenewals.signal,
      instrumentation,
      (input) => this.requestFailuresByKey.delete(requestFailureKey(input)),
    );
  }

  /** Bind login challenge bytes to the API origin, resolving relative URLs against the page. */
  authChallengeBytes(challengeHex: string, fingerprint: string): Uint8Array {
    return sessionAuthChallengeBytes(this.baseUrl, challengeHex, fingerprint);
  }

  setOnError(handler: ((message: string) => void) | null): void {
    this.onError = handler;
  }

  /** Reports a failure carried inside a successful batched response. */
  reportError(
    message: string,
    operation?: Pick<HttpOperation, "method" | "path">,
  ): void {
    if (operation && this.instrumentation) {
      this.instrumentation.metrics.recordReportedFailure(
        this.instrumentation.getIdentity(),
        operation,
      );
    }
    this.onError?.(message);
  }

  setOnNetworkError(handler: (() => void) | null): void {
    this.onNetworkError = handler;
  }

  setOnNetworkSuccess(handler: (() => void) | null): void {
    this.onNetworkSuccess = handler;
  }

  /** Every fetch that threw without a response, except plain cancellations. */
  setOnNetworkFailure(handler: ((e: ApiNetworkError) => void) | null): void {
    this.onNetworkFailure = handler;
  }

  /** Receives the build named by each response that carries one. */
  setOnApiVersion(handler: ((version: number) => void) | null): void {
    this.onApiVersion = handler;
  }

  setOnSessionExpired(handler: ExpiredHandler | null): void {
    this.onSessionExpired = handler;
  }

  setOnPaymentRequired(handler: PaymentRequiredHandler | null): void {
    this.onPaymentRequired = handler;
  }

  setAuthToken(
    token: string | null,
    boundary?: SessionBoundary,
    renewed = false,
  ): boolean {
    const from = this.authToken;
    const changed = Boolean(boundary) || from !== token;
    if (boundary) this.requestFailuresByKey.clear();
    if (changed && renewed && !boundary && from && token)
      this.sessionRenewals.tokenRenewed(from, token);
    else if (changed) this.sessionRenewals.tokenChanged(boundary);
    this.authToken = token;
    return changed;
  }

  captureCredential() {
    return this.sessionRenewals.captureCredential();
  }

  withSessionSignal(options: RequestResultOptions): RequestResultOptions {
    return this.sessionRenewals.withSessionSignal(options);
  }

  getAuthToken(): string | null {
    return this.authToken;
  }

  getRequestFailure(input: { method: HttpMethod; path: string }) {
    return this.requestFailuresByKey.get(requestFailureKey(input)) ?? null;
  }

  private async makeRequest<T>(
    path: string,
    validator: (value: unknown) => value is T,
    method: HttpMethod,
    body: RequestBody | undefined,
    options: RequestResultOptions | undefined,
    failureOperation: Parameters<OperationRequestFn>[5],
  ): Promise<T | null> {
    const result = await this.makeRequestResult(
      path,
      validator,
      method,
      body,
      options,
      failureOperation,
    );
    return result.ok ? result.data : null;
  }

  private requestFailure(
    input: Omit<CreateRequestFailureInput, "instrumentation" | "onError"> & {
      readonly isolated?: boolean | undefined;
      readonly reportErrors: boolean;
    },
  ): RequestFailure {
    const failure = createRequestFailure({
      ...input,
      instrumentation: this.instrumentation,
      onError: () => this.onError,
    });
    if (!input.isolated)
      this.requestFailuresByKey.set(
        requestFailureKey({ method: input.method, path: input.path }),
        failure,
      );
    if (input.reportErrors) failure.report();
    return failure;
  }

  private async makeRequestResult<T>(
    path: string,
    validator: (value: unknown) => value is T,
    method: HttpMethod,
    body: RequestBody | undefined,
    options: RequestResultOptions | undefined,
    failureOperation: Parameters<OperationRequestFn>[5],
  ): Promise<RequestResult<T>> {
    options = verificationRequestOptions(
      options ?? {},
      failureOperation,
      this.instrumentation,
    );
    const session = this.sessionRenewals.signal;
    const responseResult = await this.makeResponseRequest(
      path,
      method,
      body,
      options ?? {},
      [],
      failureOperation,
    );
    if (!responseResult.ok) {
      return responseResult;
    }

    const response = responseResult.data;
    const reportErrors = options?.reportErrors ?? true;
    const decoded = await readSessionJson(
      this.responseRequest,
      response,
      method,
      path,
      options ?? {},
      session,
      failureOperation,
    );
    if (requestRetired(session, options)) return retiredRequest(method, path);
    if (!decoded.ok) return decoded;
    if (!validator(decoded.data)) {
      return this.requestFailure({
        isolated: options?.[privateRead],
        kind: "shape",
        message: `Invalid response shape for ${path}`,
        method,
        operation: failureOperation,
        path,
        reportErrors,
        status: response.status,
        statusText: response.statusText,
      });
    }
    return { data: decoded.data, ok: true };
  }

  private async makeResponseRequest(
    path: string,
    method: HttpMethod,
    body: RequestBody | undefined,
    options: RequestResultOptions,
    additionalSuccessStatuses: readonly number[],
    failureOperation: Parameters<OperationResponseRequestFn>[5],
    authToken = this.authToken,
    attempt = 1,
  ): Promise<RequestResult<Response>> {
    const session = this.sessionRenewals.signal;
    const callerOptions = options;
    const waitOptions = this.sessionRenewals.withRenewalWaitSignal(options);
    options = this.sessionRenewals.withSessionSignal(options);
    const result = await this.fetchResponseRequest(
      path,
      method,
      body,
      options,
      authToken,
      failureOperation,
      attempt,
    );
    if (!result.ok) return result;
    const response = this.readMetadata(result.data, options, failureOperation);
    const retired = (code?: string | null) =>
      retiredResponse(
        this.sessionRenewals.refused(session),
        method,
        path,
        response,
        code,
      );
    if (requestRetired(session, options)) return retired();
    if (isSuccessfulResponse(response, additionalSuccessStatuses)) {
      if (!options[privateRead])
        this.requestFailuresByKey.delete(requestFailureKey({ method, path }));
      return { ok: true, data: response };
    }
    const errorDescription = await describeErrorResponse(
      response,
      failureOperation,
      options.expectedPaymentRequiredOrganizationId,
    );
    options[resourceRequestActivity]?.finish();
    if (requestRetired(session, options)) return retired(errorDescription.code);
    const failure = {
      errorDescription,
      failureOperation,
      method,
      options,
      path,
      response,
    };
    if (attempt === 2) return this.httpFailure(failure);

    // An independent replacement or caller cancellation ends this wait. A
    // refusal from the renewal itself must finish reporting its typed error.
    const shouldRetry = await shouldRetryAfterSessionExpired({
      authToken,
      body,
      code: errorDescription.code,
      getCurrentAuthToken: () => this.authToken,
      isKnownSessionRenewal: (from, to) =>
        this.sessionRenewals.isKnown(from, to),
      pendingSessionRenewal: (from) => this.sessionRenewals.pending(from),
      options: waitOptions,
      refreshSession: () => this.sessionRenewals.renew(this.onSessionExpired),
      reportError: (message) => this.onError?.(message),
      responseStatus: response.status,
    });
    if (requestRetired(session, options)) return retired(errorDescription.code);
    const retryToken = this.sessionRenewals.currentToken(authToken);
    if (!shouldRetry || !retryToken) return this.httpFailure(failure);
    if (options.retryOnSessionExpired === "renew-only")
      return this.httpFailure({
        ...failure,
        options: {
          ...options,
          reportErrors: method === "GET" ? false : options.reportErrors,
        },
      });
    return this.makeResponseRequest(
      path,
      method,
      body,
      callerOptions,
      additionalSuccessStatuses,
      failureOperation,
      retryToken,
      2,
    );
  }

  private async fetchResponseRequest(
    path: string,
    method: HttpMethod,
    body: RequestBody | undefined,
    options: RequestResultOptions,
    authToken: string | null,
    operation: Parameters<OperationResponseRequestFn>[5],
    /** 2 is the retry after a session renewal. */
    attempt = 1,
  ): Promise<RequestResult<Response>> {
    const session = this.sessionRenewals.signal;
    if (requestRetired(session, options)) return retiredRequest(method, path);
    const { headers, init } = sessionRequestInit(
      method,
      body,
      options,
      authToken,
    );
    let response: Response;
    const startedAt = Date.now();
    try {
      response = await measureApiRequest(
        this.instrumentation,
        operation,
        () => fetch(`${this.baseUrl}${path}`, init),
        options.signal,
        options[resourceRequestActivity],
      );
    } catch (error) {
      if (requestRetired(session, options)) return retiredRequest(method, path);
      const { cancelled, networkError } = await settleNetworkFailure({
        attempt,
        baseUrl: this.baseUrl,
        elapsedMs: Date.now() - startedAt,
        error,
        headers,
        isCurrent: () => !requestRetired(session, options),
        isOnline: this.instrumentation?.isOnline,
        method,
        onNetworkError: () => this.onNetworkError?.(),
        pathTemplate: operation.path,
        probe: this.instrumentation?.networkFailureProbe,
        signal: options.signal,
        onNetworkFailure: (failure) => this.onNetworkFailure?.(failure),
      });
      if (requestRetired(session, options)) return retiredRequest(method, path);
      return this.requestFailure({
        isolated: options[privateRead],
        ...(cancelled ? { code: "request_aborted" } : {}),
        kind: cancelled ? "cancelled" : "network",
        message: `${method} ${path}: ${networkFailureMessage(error, networkError)}`,
        method,
        networkError,
        operation,
        path,
        reportErrors: !cancelled && (options.reportErrors ?? true),
        status: null,
        statusText: "",
      });
    }
    if (requestRetired(session, options))
      return retiredResponse(
        this.sessionRenewals.refused(session),
        method,
        path,
        response,
      );
    this.onNetworkSuccess?.();
    const apiVersion = responseApiVersion(response);
    if (apiVersion !== null) this.onApiVersion?.(apiVersion);
    return { data: response, ok: true };
  }

  private httpFailure(input: {
    readonly errorDescription: ErrorResponseDescription;
    readonly failureOperation: Parameters<OperationResponseRequestFn>[5];
    readonly method: HttpMethod;
    readonly options: RequestResultOptions;
    readonly path: string;
    readonly response: Response;
  }): RequestFailure {
    const cancelled = input.options.signal?.aborted === true;
    const reportErrors = input.options.reportErrors ?? true;
    if (
      !cancelled &&
      input.response.status === 402 &&
      input.failureOperation.failureResponses?.[402] &&
      input.errorDescription.paymentRequiredOrganizationId !== undefined &&
      input.errorDescription.paymentRequiredOrganizationId ===
        input.options.expectedPaymentRequiredOrganizationId
    ) {
      this.onPaymentRequired?.(
        input.errorDescription.paymentRequiredOrganizationId,
      );
    }
    return this.requestFailure({
      isolated: input.options[privateRead],
      ...(cancelled
        ? { code: "request_aborted" }
        : input.errorDescription.code === null
          ? {}
          : { code: input.errorDescription.code }),
      kind: cancelled ? "cancelled" : "http",
      message: `${input.method} ${input.path}: ${input.response.status} ${input.response.statusText}${input.errorDescription.detail}`,
      method: input.method,
      operation: input.failureOperation,
      path: input.path,
      reportErrors: !cancelled && reportErrors,
      hints: input.errorDescription,
      status: input.response.status,
      statusText: input.response.statusText,
    });
  }

  private reportResponseRequestFailure(
    input: ResponseRequestValidationFailureInput,
  ): RequestFailure {
    if (input.options?.stillCurrent?.() === false)
      return retiredRequest(input.method, input.path);
    if (input.kind === "network" && !input.suppressNetworkNotification)
      this.onNetworkError?.();
    if (
      input.status === 402 &&
      input.paymentRequiredOrganizationId !== undefined &&
      input.paymentRequiredOrganizationId ===
        input.options?.expectedPaymentRequiredOrganizationId
    )
      this.onPaymentRequired?.(input.paymentRequiredOrganizationId);
    return this.requestFailure({
      ...input,
      isolated: input.options?.[privateRead],
      reportErrors: input.options?.reportErrors ?? true,
    });
  }
}
