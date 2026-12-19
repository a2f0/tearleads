/**
 * Records which object URLs are revoked, counting only URLs created since
 * recording began.
 *
 * App tests share one process, and `createBrowserFileSaver` revokes a
 * download's URL a second after the click, by which time another test file can
 * be running. A test that recorded every revoke would fail on that URL.
 */
export function recordObjectUrlRevokes(): {
  readonly revokedUrls: string[];
  readonly restore: () => void;
} {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const createdUrls = new Set<string>();
  const revokedUrls: string[] = [];
  URL.createObjectURL = (object) => {
    const url = originalCreate.call(URL, object);
    createdUrls.add(url);
    return url;
  };
  URL.revokeObjectURL = (url) => {
    if (createdUrls.has(url)) revokedUrls.push(url);
    originalRevoke.call(URL, url);
  };
  return {
    revokedUrls,
    restore: () => {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    },
  };
}
