import { expect } from "bun:test";
import { LEGAL_TERMS_OUTDATED_ERROR_CODE } from "@tearleads/validators/legalTerms";
import { registerOperation } from "@tearleads/validators/operation";
import { HttpResponse, http } from "msw";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import {
  createRegistrationRequestFixture,
  registerUserWithFixture,
} from "../../../test/helpers/provisioningFixtures";
import { ApiClient } from "../../ApiClient";

testApiClient(
  "a refused legal terms revision is recorded with its code under the registration request",
  async () => {
    server.use(
      http.post(`${apiBaseUrl}/auth/register`, () =>
        HttpResponse.json(
          { code: LEGAL_TERMS_OUTDATED_ERROR_CODE, error: "terms changed" },
          { status: 409, statusText: "Conflict" },
        ),
      ),
    );
    const registration = createRegistrationRequestFixture();
    const client = new ApiClient(apiBaseUrl);
    client.setOnError(() => undefined);

    await expect(
      registerUserWithFixture(client, registration, {
        acceptedLegalTermsVersion: "2000-01-01",
      }),
    ).resolves.toBeNull();

    // The SDK reads it back by the operation's own method and path.
    expect(
      client.getRequestFailure({
        method: registerOperation.method,
        path: registerOperation.path,
      }),
    ).toMatchObject({
      code: LEGAL_TERMS_OUTDATED_ERROR_CODE,
      kind: "http",
      status: 409,
    });
  },
);
