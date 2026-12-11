import { expect, test } from "bun:test";
import { RETIRED_WEBVIEW_FALLBACK_ASSETS } from "./retiredFallbackAssets";
import { checkLinuxFixture } from "./verifyLinuxArtifacts.testUtils";

for (const tier of ["staging", "production"] as const) {
  test(`${tier} verifies a real installer and compressed updater fixture`, async () => {
    await checkLinuxFixture(tier);
  });
  for (const failure of [
    "installer",
    "filename",
    "hash",
    "api",
    "index.html",
    "libtearleads_native.so",
    "libtearleads_native.so-truncated",
    "libtearleads_native.so-header",
    "installer-map",
    "update-map",
    "artifact-map",
  ]) {
    test(`${tier} rejects invalid ${failure} artifacts`, async () => {
      await expect(checkLinuxFixture(tier, failure)).rejects.toThrow();
    });
  }
  for (const retiredAsset of RETIRED_WEBVIEW_FALLBACK_ASSETS) {
    test(`${tier} rejects retired WebView fallback asset ${retiredAsset}`, async () => {
      await expect(checkLinuxFixture(tier, retiredAsset)).rejects.toThrow(
        "Retired WebView fallback asset must not ship",
      );
    });
  }
}
