import { expect } from "bun:test";
import {
  apiBaseUrl,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import {
  createRenewingApiClient,
  scopeRetirements,
  stubExpiringProjectionPost,
} from "../../../test/helpers/scopeRetirementTestHelpers";

const projectionPath = `${apiBaseUrl}/containers/writer-projections/query`;

for (const [name, retire] of Object.entries(scopeRetirements)) {
  testApiClient(
    `a scoped container projection read stops at a 401 once its callers retired (${name})`,
    async () => {
      const stub = stubExpiringProjectionPost(projectionPath);
      const { client, renewals } = createRenewingApiClient();
      const scope = { current: true };
      const options = { stillCurrent: () => scope.current };
      const first = client.getContainerWriterProjection("container-1", options);
      const second = client.getContainerWriterProjection(
        "container-1",
        options,
      );
      await stub.entered;
      retire(scope, client);
      stub.release();
      expect(await first).toBeNull();
      expect(await second).toBeNull();
      expect(renewals.count).toBe(0);
      expect(stub.getCount()).toBe(1);
    },
  );
}
