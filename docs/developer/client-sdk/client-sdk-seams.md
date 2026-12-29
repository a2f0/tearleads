# Client SDK seams

How components inside [`packages/client-sdk`](../../../packages/client-sdk/) meet,
so each can be read, tested, and changed on its own. Apply these patterns and
the [isolation checklist](./client-sdk-seams/boundaries-and-tests.md#isolation-checklist)
when adding a collaborator, extracting a component, or touching a seam.

## Vocabulary

- **Port**: an interface named for what a component needs (`…Reader`,
  `…Clock`, `registerLane`), not for who provides it.
- **Adapter**: the object that satisfies a port. Often an existing object
  already does, as the API client does for the
  [principal-policy](../../glossary/principals.md#principal-policy-state) readers.
- **Host interface**: the set of ports one component receives from its caller,
  such as `ReconciliationHost`.
- **Composition root**: where production adapters are wired to ports:
  [`src/Tearleads.ts`](../../../packages/client-sdk/src/Tearleads.ts),
  [`src/client/deviceFirst/`](../../../packages/client-sdk/src/client/deviceFirst/),
  and the engine runtime shell in
  [`src/client/runtime/engineRuntimeShell.ts`](../../../packages/client-sdk/src/client/runtime/engineRuntimeShell.ts).
- **Scoped singleton**: one object per database or per domain scope, returned
  by a `getOrCreate…(scope)` function backed by a module-private `WeakMap`.

## Contents

- [Design and composition](./client-sdk-seams/design.md)
  - [Seams](./client-sdk-seams/design.md#seams)
  - [Where code goes](./client-sdk-seams/design.md#where-code-goes)
  - [Ports and adapters](./client-sdk-seams/design.md#ports-and-adapters)
  - [When not to add a port](./client-sdk-seams/design.md#when-not-to-add-a-port)
  - [Host interfaces and the composition root](./client-sdk-seams/design.md#host-interfaces-and-the-composition-root)
  - [Scoped singletons](./client-sdk-seams/design.md#scoped-singletons)
  - [Services](./client-sdk-seams/design.md#services)
- [Boundaries and tests](./client-sdk-seams/boundaries-and-tests.md)
  - [Subsystem surfaces](./client-sdk-seams/boundaries-and-tests.md#subsystem-surfaces)
  - [Subsystem layers](./client-sdk-seams/boundaries-and-tests.md#subsystem-layers)
  - [Test tiers](./client-sdk-seams/boundaries-and-tests.md#test-tiers)
  - [Enforcing a boundary](./client-sdk-seams/boundaries-and-tests.md#enforcing-a-boundary)
  - [Making the change](./client-sdk-seams/boundaries-and-tests.md#making-the-change)
  - [Isolation checklist](./client-sdk-seams/boundaries-and-tests.md#isolation-checklist)
  - [Tests behind ports](./client-sdk-seams/boundaries-and-tests.md#tests-behind-ports)
