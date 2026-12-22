# Security Guarantees

This document describes the security and validation invariants of the
Tearleads protocol.

For shared protocol terminology, see [glossary.md](./glossary.md).

## Contents

- [Overview](./security-guarantees/overview.md)
  - [Short Answer](./security-guarantees/overview.md#short-answer)
  - [Threat Model](./security-guarantees/overview.md#threat-model)
  - [Root And System Destinations](./security-guarantees/overview.md#root-and-system-destinations)
  - [Recovery Key Disclosure](./security-guarantees/overview.md#recovery-key-disclosure)
  - [Document Decrypt Verdicts](./security-guarantees/overview.md#document-decrypt-verdicts-do-not-depend-on-the-readers-key)
  - [Protocol Handshake](./security-guarantees/overview.md#protocol-handshake)
- [Security properties](./security-guarantees/properties.md)
  - [Identity and policy](./security-guarantees/identity-and-policy.md)
  - [Access and content](./security-guarantees/access-and-content.md)
- [Boundaries](./security-guarantees/boundaries.md)
  - [Boundaries](./security-guarantees/boundaries.md#boundaries)
  - [First-Contact Keys](./security-guarantees/first-contact-keys.md)
  - [Information-Disclosure Scenarios](./security-guarantees/boundaries.md#information-disclosure-scenarios)
  - [Invariant Summary](./security-guarantees/boundaries.md#invariant-summary)
  - [Strengthening The Boundary](./security-guarantees/boundaries.md#strengthening-the-boundary)
