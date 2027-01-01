import { spyOn } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";

/** The longest request handed to the core while `run` runs, in bytes. */
export async function longestCoreRequest(run: () => unknown): Promise<number> {
  const dispatch = defaultCoreTransport.dispatch;
  let longest = 0;
  const spy = spyOn(defaultCoreTransport, "dispatch").mockImplementation(
    (request) => {
      longest = Math.max(longest, request.byteLength);
      return dispatch(request);
    },
  );
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return longest;
}
