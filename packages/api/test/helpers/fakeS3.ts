import {
  type LocalS3Server,
  startLocalS3Server,
} from "../../src/adapters/localS3Server";

/**
 * An S3 impostor for Worker tests: path-style multipart uploads, object reads
 * and deletes, with the XML answers the SDK parses. Requests are not
 * authenticated; `requests` records what the client sent.
 */
export type FakeS3 = LocalS3Server;

export function startFakeS3(): FakeS3 {
  return startLocalS3Server();
}
