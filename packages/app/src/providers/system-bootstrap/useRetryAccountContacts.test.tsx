import { afterEach, expect, test } from "bun:test";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { useState } from "react";
import { useRetryAccountContacts } from "./useRetryAccountContacts";

afterEach(cleanup);

function renderRetry(awaiting: boolean) {
  return renderHook(
    ({ awaitingAccountContacts }: { awaitingAccountContacts: boolean }) => {
      const [contactsRetry, setContactsRetry] = useState(0);
      useRetryAccountContacts(
        awaitingAccountContacts,
        contactsRetry,
        setContactsRetry,
        10,
      );
      return contactsRetry;
    },
    { initialProps: { awaitingAccountContacts: awaiting } },
  );
}

test("asks again after each pause for as long as the account's answer is awaited", async () => {
  const retry = renderRetry(true);

  // Each bump arms the next pause, so it keeps counting.
  await waitFor(() => expect(retry.result.current).toBeGreaterThanOrEqual(3));

  retry.rerender({ awaitingAccountContacts: false });
  const settled = retry.result.current;
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(retry.result.current).toBe(settled);
});

test("does not ask while nothing is awaited", async () => {
  const retry = renderRetry(false);

  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(retry.result.current).toBe(0);
});
