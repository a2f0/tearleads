import {
  type LocalS3Server,
  startLocalS3Server,
} from "../../src/adapters/localS3Server";

/**
 * Recording wrapper around `startLocalS3Server` for S3 transport tests that
 * assert exact request sequences and stored object maps.
 */
export type FakeS3 = LocalS3Server;

export function startFakeS3(): FakeS3 {
  return startLocalS3Server({ recordRequests: true });
}
