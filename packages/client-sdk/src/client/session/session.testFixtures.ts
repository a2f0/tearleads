import type { ApiClient } from "@tearleads/api-client";
import {
  noIdentityChange,
  quietLogger,
} from "../../../test/helpers/data/clientTestSupport";
import type { SecurityIncidentReporter } from "../../data/shared/securityIncidents";
import type { Logger } from "../host/logger";
import { createIdentity, type Identity } from "../identity";
import { Database } from "../runtime/database";
import { createSession } from "./index";
import type { SessionDependencies } from "./sessionTypes";

type TestLogger = {
  log: NonNullable<Logger["log"]>;
  logError: NonNullable<Logger["logError"]>;
};

type FakeSessionApi = Pick<
  ApiClient,
  | "authenticate"
  | "authenticateWithChallenge"
  | "clearWriterProjectionCaches"
  | "destroySession"
  | "getAuthToken"
  | "listSessions"
  | "logout"
  | "registerUser"
  | "setAuthToken"
>;

export function createApi(
  overrides: Partial<FakeSessionApi> = {},
): ApiClient & FakeSessionApi {
  let authToken: string | null = null;
  const api: FakeSessionApi = {
    authenticate: async () => null,
    authenticateWithChallenge: async () => null,
    clearWriterProjectionCaches: () => undefined,
    destroySession: async () => null,
    getAuthToken: () => authToken,
    listSessions: async () => null,
    logout: async () => null,
    registerUser: async () => null,
    setAuthToken: (nextAuthToken) => {
      authToken = nextAuthToken;
    },
  };

  return Object.assign(api, overrides) as ApiClient & FakeSessionApi;
}

export function createSessionHarness(
  options: {
    api?: (ApiClient & FakeSessionApi) | undefined;
    database?: Database | undefined;
    identity?: Identity | undefined;
    logger?: TestLogger | undefined;
    boundUserIdForSigningKey?: SessionDependencies["boundUserIdForSigningKey"];
    deviceKeys?: SessionDependencies["deviceKeys"];
    deviceSignInKey?: SessionDependencies["deviceSignInKey"];
    enrollDevice?: SessionDependencies["enrollDevice"];
    onUserIdentityAvailable?: SessionDependencies["onUserIdentityAvailable"];
    reportSecurityIncident?: SecurityIncidentReporter | undefined;
  } = {},
) {
  const logger = options.logger ?? quietLogger;
  const api = options.api ?? createApi();
  const database = options.database ?? new Database();
  const identity =
    options.identity ?? createIdentity({}, noIdentityChange, logger.log);

  return {
    api,
    database,
    identity,
    session: createSession({
      identityTrustDomain: "https://api.example.test",
      api,
      database,
      identity,
      log: logger.log,
      logError: logger.logError,
      boundUserIdForSigningKey:
        options.boundUserIdForSigningKey ?? (async () => null),
      deviceKeys: options.deviceKeys,
      deviceSignInKey: options.deviceSignInKey,
      enrollDevice: options.enrollDevice,
      onUserIdentityAvailable:
        options.onUserIdentityAvailable ?? (async () => undefined),
      reportSecurityIncident: options.reportSecurityIncident,
    }),
  };
}
