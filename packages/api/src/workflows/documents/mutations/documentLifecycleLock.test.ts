import { expect, test } from "bun:test";
import { derivePrincipalMutationLockKeys } from "../../principals/principalMutationLock";
import { deriveDocumentLifecycleLockKeys } from "./documentLifecycleLock";

test("document lifecycle locks hash the domain and complete id", async () => {
  const id = "11111111-1111-4111-8111-222222222222";
  const [lower, upper, changedMiddle, principalGroup] = await Promise.all([
    deriveDocumentLifecycleLockKeys(id),
    deriveDocumentLifecycleLockKeys(id.toUpperCase()),
    deriveDocumentLifecycleLockKeys("11111111-aaaa-4aaa-8aaa-222222222222"),
    derivePrincipalMutationLockKeys("group", id),
  ]);

  expect(lower).toEqual(upper);
  expect(lower).not.toEqual(changedMiddle);
  expect(lower).not.toEqual(principalGroup);
});
