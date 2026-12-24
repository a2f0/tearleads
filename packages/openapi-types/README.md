# @tearleads/openapi-types

The OpenAPI type generator that
[`generateOpenApi.ts`](../validators/scripts/generateOpenApi.ts) runs. It only
re-exports `openapi-typescript`, which still needs the TypeScript 6 compiler
API. Keeping it in its own workspace stops the rest of the repository, which
uses TypeScript 7, from importing version 6.

Import it only from that script, and never from published code.
[Current constraints](../../docs/dependency-upgrades.md#current-constraints)
says when this package can go.
