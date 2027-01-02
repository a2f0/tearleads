import { expect, test } from "bun:test";
import { createDomainScope } from "@tearleads/client-sdk";
import { perDomainScope } from "./perDomainScope";

test("a domain scope keeps its value, and no other scope has it", () => {
  let created = 0;
  const numberOf = perDomainScope(() => ({ number: ++created }));
  const scope = createDomainScope();
  const first = numberOf(scope);

  expect(numberOf(scope)).toBe(first);
  expect(numberOf(createDomainScope())).toEqual({ number: 2 });
  expect(numberOf(scope)).toEqual({ number: 1 });
});
