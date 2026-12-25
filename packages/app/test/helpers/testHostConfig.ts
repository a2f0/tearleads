import {
  type AppHostConfig,
  type AppHostConfigOptions,
  createAppBuildInfo,
  createAppHostConfig,
} from "../../src/host/AppHostConfig";
import { testEngineIdentityKeys } from "./testEngineIdentityKeys";

/**
 * The build a test host stamps: the web target, with no commit or version,
 * which the Environment tab reports as unknown.
 */
const TEST_BUILD_INFO = createAppBuildInfo({
  commit: undefined,
  packageVersionsJson: undefined,
  target: "web",
  version: undefined,
});

/** `createAppHostConfig` with the test build stamped, as each shell stamps its own. */
export function createHostConfigForTest(
  options: Omit<AppHostConfigOptions, "buildInfo">,
): AppHostConfig {
  return createAppHostConfig({
    buildInfo: TEST_BUILD_INFO,
    engineIdentityKeys: testEngineIdentityKeys,
    ...options,
  });
}
