/**
 * Repository documents the website publishes under /docs/. The Markdown in the
 * repository stays the source of truth: the `docs` content collection loads
 * these files at build time, and `docLinksPlugin` rewrites their relative
 * links (to another published document, or to GitHub for everything else).
 */

export interface TechnicalDoc {
  /** Site path segment: /docs/<slug>/. */
  readonly slug: string;
  /** Repository-relative path of the Markdown source. */
  readonly source: string;
  /** Short title for lists; the page title is the document's own h1. */
  readonly title: string;
  readonly summary: string;
  /** Slug of the document a topic page belongs to; absent for documents. */
  readonly parent?: string;
}

export const technicalDocs: readonly TechnicalDoc[] = [
  {
    slug: "backup-and-restore",
    source: "docs/backup-and-restore.md",
    title: "Backup and restore",
    summary:
      "Export a local backup, read its file format, and restore it on a device.",
  },
  {
    slug: "re-keying",
    source: "docs/re-keying.md",
    title: "Re-keying",
    summary:
      "Follow folder and document keys through sharing, revocation, and moves.",
  },
  {
    slug: "attribution-and-loro-updates",
    source: "docs/attribution-and-loro-updates.md",
    title: "Attribution and updates",
    summary:
      "Follow encrypted updates, version-vector spans, and signed headers to edit attribution and blame.",
  },
  {
    slug: "security-guarantees",
    source: "docs/security-guarantees.md",
    title: "Security guarantees",
    summary:
      "What each property protects, the threat model, and the known gaps.",
  },
  {
    slug: "keying-design",
    source: "docs/keying-design.md",
    title: "Keying design",
    summary: "How content keys, container keys, and recipients fit together.",
  },
  {
    slug: "protocol-specification",
    source: "docs/protocol-specification.md",
    title: "Protocol specification",
    summary: "Messages, proofs, validation rules, and failure semantics.",
  },
  {
    slug: "cipher-suites",
    source: "docs/cipher-suites.md",
    title: "Cipher suites",
    summary: "The cryptographic primitives and where each one is used.",
  },
  {
    slug: "storage-layout",
    source: "docs/storage-layout.md",
    title: "Storage layout",
    summary:
      "The encrypted SQLite and blob files each device keeps across browser OPFS, native desktop/mobile, and CLI hosts, plus the API's object store.",
  },
  {
    slug: "protocol-models",
    source: "formal/README.md",
    title: "Formal verification",
    summary:
      "Bounded TLA+ models, unbounded Lean 4 proofs, Kani Rust harnesses, and property/fuzz suites that complement, not replace, tests.",
  },
  {
    slug: "limits-hard",
    source: "docs/limits-hard.md",
    title: "Hard limits",
    summary:
      "Every bound the protocol enforces, what enforces it, and what happens past it.",
  },
  {
    slug: "limits-soft",
    source: "docs/limits-soft.md",
    title: "Soft limits",
    summary:
      "Bounds set by browsers, devices, and hosting services that the protocol does not enforce.",
  },
  {
    slug: "glossary",
    source: "docs/glossary.md",
    title: "Glossary",
    summary: "Shared protocol terms used across the documentation.",
  },
];

/**
 * Topic pages of the longer documents. Each document's own page is a short
 * index that links its topic pages, which publish under /docs/<slug>/<topic>/.
 */
export const technicalDocPages: readonly TechnicalDoc[] = [
  {
    slug: "keying-design/overview",
    source: "docs/keying-design/overview.md",
    title: "Keying design: overview",
    summary:
      "Design properties, boundaries, threat model, and principal policy.",
    parent: "keying-design",
  },
  {
    slug: "keying-design/access-manifests",
    source: "docs/keying-design/access-manifests.md",
    title: "Keying design: access manifests",
    summary: "Signed access events and manifests, and the authorization rules.",
    parent: "keying-design",
  },
  {
    slug: "keying-design/container-keks",
    source: "docs/keying-design/container-keks.md",
    title: "Keying design: container KEKs",
    summary:
      "The container KEK hierarchy and additive versus subtractive changes.",
    parent: "keying-design",
  },
  {
    slug: "keying-design/content-keys",
    source: "docs/keying-design/content-keys.md",
    title: "Keying design: content keys",
    summary:
      "Document and blob content keys, wrapping suites, and create intents.",
    parent: "keying-design",
  },
  {
    slug: "keying-design/verification",
    source: "docs/keying-design/verification.md",
    title: "Keying design: verification",
    summary:
      "Transparency, checkpoints, client verification, and attack outcomes.",
    parent: "keying-design",
  },
  {
    slug: "keying-design/storage-and-scaling",
    source: "docs/keying-design/storage-and-scaling.md",
    title: "Keying design: storage and scaling",
    summary: "Storage state, scaling model, protocol surface, and invariants.",
    parent: "keying-design",
  },
  {
    slug: "security-guarantees/overview",
    source: "docs/security-guarantees/overview.md",
    title: "Security guarantees: overview",
    summary: "The short answer, threat model, destinations, and handshake.",
    parent: "security-guarantees",
  },
  {
    slug: "security-guarantees/properties",
    source: "docs/security-guarantees/properties.md",
    title: "Security guarantees: security properties",
    summary:
      "Index of the identity, policy, access, and content security properties.",
    parent: "security-guarantees",
  },
  {
    slug: "security-guarantees/identity-and-policy",
    source: "docs/security-guarantees/identity-and-policy.md",
    title: "Security guarantees: identity and policy",
    summary:
      "Principal policy integrity, login challenges, signed timestamps, admin authorization, and revocation.",
    parent: "security-guarantees",
  },
  {
    slug: "security-guarantees/access-and-content",
    source: "docs/security-guarantees/access-and-content.md",
    title: "Security guarantees: access and content",
    summary:
      "Signed access manifests, held descendant re-citation, content confidentiality, and local at-rest key wrapping.",
    parent: "security-guarantees",
  },
  {
    slug: "security-guarantees/boundaries",
    source: "docs/security-guarantees/boundaries.md",
    title: "Security guarantees: boundaries",
    summary: "Known gaps, disclosure scenarios, and the invariant summary.",
    parent: "security-guarantees",
  },
  {
    slug: "security-guarantees/first-contact-keys",
    source: "docs/security-guarantees/first-contact-keys.md",
    title: "Security guarantees: first-contact keys",
    summary:
      "How a client checks the keys of somebody it has not met, and what stays open.",
    parent: "security-guarantees",
  },
  {
    slug: "protocol-specification/foundations",
    source: "docs/protocol-specification/tlp-01-foundations.md",
    title: "Protocol specification (TLP-01): foundations",
    summary:
      "RFC 2119 conventions, canonical wire encoding, domain-separated framing, and common cryptographic objects.",
    parent: "protocol-specification",
  },
  {
    slug: "protocol-specification/identity-and-policy",
    source: "docs/protocol-specification/tlp-02-identity-and-policy.md",
    title: "Protocol specification (TLP-02): identity and policy",
    summary:
      "Registration bootstrap, session handshake, two-factor authentication, and the principal policy protocol.",
    parent: "protocol-specification",
  },
  {
    slug: "protocol-specification/container-access",
    source: "docs/protocol-specification/tlp-03-container-access.md",
    title: "Protocol specification (TLP-03): container access",
    summary:
      "Signed container mutations, KEK rotations, writer projections, knownCitations, and acknowledgements.",
    parent: "protocol-specification",
  },
  {
    slug: "protocol-specification/document-sync",
    source: "docs/protocol-specification/tlp-04-document-sync.md",
    title: "Protocol specification (TLP-04): document sync",
    summary:
      "Document link-set mutations, atomic blob rewraps, DEK rotation, encrypted Loro sync, and pull pagination.",
    parent: "protocol-specification",
  },
  {
    slug: "protocol-specification/blobs",
    source: "docs/protocol-specification/tlp-05-blobs.md",
    title: "Protocol specification (TLP-05): blobs and attachments",
    summary:
      "Multipart blob staging, attachment bind/detach preconditions, slots, and blob reads.",
    parent: "protocol-specification",
  },
  {
    slug: "protocol-specification/delete-and-failure",
    source: "docs/protocol-specification/tlp-06-delete-and-failure.md",
    title: "Protocol specification (TLP-06): delete, failure, and conformance",
    summary:
      "Document purge proofs, leaf container deletion, fail-closed taxonomy, and conformance verification.",
    parent: "protocol-specification",
  },
  {
    slug: "glossary/access",
    source: "docs/glossary/access.md",
    title: "Access and authorization",
    summary:
      "Terms for containers, grants, access manifests, and how access is derived.",
    parent: "glossary",
  },
  {
    slug: "glossary/keys",
    source: "docs/glossary/keys.md",
    title: "Keys and rotation",
    summary:
      "Terms for content keys, container KEKs, key targets, and key rotation.",
    parent: "glossary",
  },
  {
    slug: "glossary/content",
    source: "docs/glossary/content.md",
    title: "Documents and attachments",
    summary: "Terms for documents, Loro updates, blobs, and attachment slots.",
    parent: "glossary",
  },
  {
    slug: "glossary/principals",
    source: "docs/glossary/principals.md",
    title: "Identity and organizations",
    summary:
      "Terms for users, identity links and pins, organizations, and principals.",
    parent: "glossary",
  },
  {
    slug: "glossary/sync",
    source: "docs/glossary/sync.md",
    title: "Sync and server state",
    summary:
      "Terms for checkpoints, heads, projections, and client sync scheduling.",
    parent: "glossary",
  },
  {
    slug: "protocol-models/tla",
    source: "formal/tla/README.md",
    title: "Formal verification: TLA+ protocol models",
    summary:
      "Bounded TLC models, sharding, abstraction maps, trace bridges, negative controls, and suite limits.",
    parent: "protocol-models",
  },
  {
    slug: "protocol-models/lean",
    source: "formal/lean/README.md",
    title: "Formal verification: Lean 4 proofs",
    summary:
      "Unbounded machine-checked proofs for transparency, container access algebra, canonical ordering, and backup anchors, plus vector replays.",
    parent: "protocol-models",
  },
  {
    slug: "protocol-models/verification-gates",
    source: "formal/verification-gates.md",
    title: "Formal verification: verification gates",
    summary:
      "Cross-layer matrix mapping no-bricked-device, verifier, and identity-admission requirements to TLA+, Lean 4, Kani, and property suites.",
    parent: "protocol-models",
  },
];

/** Every published Markdown page: the documents and their topic pages. */
export const publishedDocs: readonly TechnicalDoc[] = [
  ...technicalDocs,
  ...technicalDocPages,
];

/**
 * The API reference is rendered from generated/openapi.json rather than Markdown
 * (src/apiReference/), so it is listed beside the documents, not among them.
 */
export const apiReferenceListing = {
  path: "/docs/api/",
  source: "generated/openapi.json",
  title: "API reference",
  summary:
    "Every HTTP operation, the fields it accepts and returns, and the rules the server enforces.",
} as const;

/**
 * The database schema references, rendered from generated/database/*.json
 * (src/databaseReference/) and listed beside the documents like the API
 * reference. /docs/database/ introduces both.
 */
export const databaseReferenceListings = [
  {
    database: "postgres",
    path: "/docs/database/postgres/",
    source: "generated/database/postgres.json",
    title: "Postgres schema reference",
    summary:
      "Every table the API keeps in Postgres, with its columns, keys, indexes, and what each holds.",
  },
  {
    database: "sqlite",
    path: "/docs/database/sqlite/",
    source: "generated/database/sqlite.json",
    title: "SQLite schema reference",
    summary:
      "Every table the client SDK keeps in each device's encrypted SQLite database.",
  },
] as const;

const repositoryUrl = "https://github.com/a2f0/tearleads";
/** Links from published documents point at the branch the site deploys from. */
const repositoryRef = "main";

export function docPath(doc: TechnicalDoc): string {
  return `/docs/${doc.slug}/`;
}

export function sourceUrl(path: string, directory = false): string {
  return `${repositoryUrl}/${directory ? "tree" : "blob"}/${repositoryRef}/${path}`;
}

const bySource = new Map(publishedDocs.map((doc) => [doc.source, doc]));

export function docForSource(source: string): TechnicalDoc | undefined {
  return bySource.get(source);
}

export function docForSlug(slug: string): TechnicalDoc {
  const doc = publishedDocs.find((candidate) => candidate.slug === slug);
  if (doc === undefined) throw new Error(`No technical document ${slug}`);
  return doc;
}

/**
 * Where a link in a published document should point on the website. `href`
 * is the link as written in `fromSource` (a repository-relative path).
 * Relative links reach another published document's page, or else the file
 * on GitHub; absolute URLs and same-page fragments are kept.
 */
export function resolveDocHref(href: string, fromSource: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//")) return href;
  if (href.startsWith("#") || href === "") return href;
  const hashIndex = href.indexOf("#");
  const path = hashIndex === -1 ? href : href.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? "" : href.slice(hashIndex);
  const directory = path.endsWith("/");
  const target = resolveRepositoryPath(fromSource, path);
  if (target === null) return href;
  // Published pages have no line anchors; keep #L<n> links on GitHub.
  if (/^#L\d/.test(fragment)) {
    return `${sourceUrl(target, directory)}${fragment}`;
  }
  // A rendered reference's source opens the reference, not the JSON.
  const reference = databaseReferenceListings.find(
    (listing) => listing.source === target,
  );
  if (reference !== undefined) return `${reference.path}${fragment}`;
  const doc = docForSource(target);
  if (doc !== undefined) return `${docPath(doc)}${fragment}`;
  return `${sourceUrl(target, directory)}${fragment}`;
}

/** `path` resolved against `fromSource`'s directory; null outside the repo. */
function resolveRepositoryPath(
  fromSource: string,
  path: string,
): string | null {
  const segments = path.startsWith("/")
    ? []
    : fromSource.split("/").slice(0, -1);
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return segments.join("/");
}
