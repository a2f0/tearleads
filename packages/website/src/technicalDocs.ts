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

type TechnicalDocTuple = readonly [
  slug: string,
  source: string,
  title: string,
  summary: string,
];

function defineDocs(entries: readonly TechnicalDocTuple[]): TechnicalDoc[] {
  return entries.map(([slug, source, title, summary]) => ({
    slug,
    source,
    title,
    summary,
  }));
}

function defineTopicPages(
  parent: string,
  entries: readonly TechnicalDocTuple[],
): TechnicalDoc[] {
  return entries.map(([topic, source, title, summary]) => ({
    slug: `${parent}/${topic}`,
    source,
    title,
    summary,
    parent,
  }));
}

export const technicalDocs: readonly TechnicalDoc[] = defineDocs([
  [
    "backup-and-restore",
    "docs/backup-and-restore.md",
    "Backup and restore",
    "Export a local backup, read its file format, and restore it on a device.",
  ],
  [
    "re-keying",
    "docs/re-keying.md",
    "Re-keying",
    "Follow folder and document keys through sharing, revocation, and moves.",
  ],
  [
    "attribution-and-loro-updates",
    "docs/attribution-and-loro-updates.md",
    "Attribution and updates",
    "Follow encrypted updates, version-vector spans, and signed headers to edit attribution and blame.",
  ],
  [
    "security-guarantees",
    "docs/security-guarantees.md",
    "Security guarantees",
    "What each property protects, the threat model, and the known gaps.",
  ],
  [
    "keying-design",
    "docs/keying-design.md",
    "Keying design",
    "How content keys, container keys, and recipients fit together.",
  ],
  [
    "access-plane",
    "docs/access-plane.md",
    "Access plane",
    "Signed access events, deterministic manifests, principal policy verification, and fail-closed authorization.",
  ],
  [
    "permissions",
    "docs/permissions.md",
    "Permissions",
    "Container access grants, organization roles, key custody, Trash and deletion rules, and root operator permissions.",
  ],
  [
    "protocol-specification",
    "docs/protocol-specification.md",
    "Protocol specification",
    "Messages, proofs, validation rules, and failure semantics.",
  ],
  [
    "cipher-suites",
    "docs/cipher-suites.md",
    "Cipher suites",
    "The cryptographic primitives and where each one is used.",
  ],
  [
    "storage-layout",
    "docs/storage-layout.md",
    "Storage layout",
    "The encrypted SQLite and blob files each device keeps across browser OPFS, native desktop/mobile, and CLI hosts, plus the API's object store.",
  ],
  [
    "protocol-models",
    "formal/README.md",
    "Formal verification",
    "Bounded TLA+ models, unbounded Lean 4 proofs, Kani Rust harnesses, and property/fuzz suites that complement, not replace, tests.",
  ],
  [
    "limits-hard",
    "docs/limits-hard.md",
    "Hard limits",
    "Every bound the protocol enforces, what enforces it, and what happens past it.",
  ],
  [
    "limits-soft",
    "docs/limits-soft.md",
    "Soft limits",
    "Bounds set by browsers, devices, and hosting services that the protocol does not enforce.",
  ],
  [
    "glossary",
    "docs/glossary.md",
    "Glossary",
    "Shared protocol terms used across the documentation.",
  ],
]);

/**
 * Topic pages of the longer documents. Each document's own page is a short
 * index that links its topic pages, which publish under /docs/<slug>/<topic>/.
 */
export const technicalDocPages: readonly TechnicalDoc[] = [
  ...defineTopicPages("keying-design", [
    [
      "overview",
      "docs/keying-design/overview.md",
      "Keying design: overview",
      "Design properties, boundaries, threat model, and principal policy.",
    ],
    [
      "access-manifests",
      "docs/keying-design/access-manifests.md",
      "Keying design: access manifests",
      "Signed access events and manifests, and the authorization rules.",
    ],
    [
      "container-keks",
      "docs/keying-design/container-keks.md",
      "Keying design: container KEKs",
      "The container KEK hierarchy and additive versus subtractive changes.",
    ],
    [
      "signed-container-deletion",
      "docs/keying-design/signed-container-deletion.md",
      "Keying design: signed folder deletion",
      "Signed container.delete terminal events, deletion proofs for group key rotations, and client verification rules.",
    ],
    [
      "content-keys",
      "docs/keying-design/content-keys.md",
      "Keying design: content keys",
      "Document and blob content keys, wrapping suites, and create intents.",
    ],
    [
      "verification",
      "docs/keying-design/verification.md",
      "Keying design: verification",
      "Transparency, checkpoints, client verification, and attack outcomes.",
    ],
    [
      "transparency-adr",
      "docs/keying-design/transparency-adr.md",
      "Keying design: transparency architecture ADR",
      "Accepted Option A transparency log architecture, forward-compatible checkpoint format, witnessing, and Rust client-engine alignment.",
    ],
    [
      "witnessing",
      "docs/keying-design/witnessing.md",
      "Keying design: transparency witnessing",
      "C2SP witnessing flow, transitional Cloudflare Worker witness architecture and Terraform stacks, and config-only cutover to external C2SP witnesses.",
    ],
    [
      "storage-and-scaling",
      "docs/keying-design/storage-and-scaling.md",
      "Keying design: storage and scaling",
      "Storage state, scaling model, protocol surface, and invariants.",
    ],
  ]),
  ...defineTopicPages("security-guarantees", [
    [
      "overview",
      "docs/security-guarantees/overview.md",
      "Security guarantees: overview",
      "The short answer, threat model, destinations, and handshake.",
    ],
    [
      "properties",
      "docs/security-guarantees/properties.md",
      "Security guarantees: security properties",
      "Index of the identity, policy, access, and content security properties.",
    ],
    [
      "identity-and-policy",
      "docs/security-guarantees/identity-and-policy.md",
      "Security guarantees: identity and policy",
      "Principal policy integrity, login challenges, signed timestamps, admin authorization, and revocation.",
    ],
    [
      "access-and-content",
      "docs/security-guarantees/access-and-content.md",
      "Security guarantees: access and content",
      "Signed access manifests, held descendant re-citation, content confidentiality, and local at-rest key wrapping.",
    ],
    [
      "boundaries",
      "docs/security-guarantees/boundaries.md",
      "Security guarantees: boundaries",
      "Known gaps, disclosure scenarios, and the invariant summary.",
    ],
    [
      "first-contact-keys",
      "docs/security-guarantees/first-contact-keys.md",
      "Security guarantees: first-contact keys",
      "How a client checks the keys of somebody it has not met, and what stays open.",
    ],
  ]),
  ...defineTopicPages("protocol-specification", [
    [
      "foundations",
      "docs/protocol-specification/tlp-01-foundations.md",
      "Protocol specification (TLP-01): foundations",
      "RFC 2119 conventions, canonical wire encoding, domain-separated framing, and common cryptographic objects.",
    ],
    [
      "identity-and-policy",
      "docs/protocol-specification/tlp-02-identity-and-policy.md",
      "Protocol specification (TLP-02): identity and policy",
      "Registration bootstrap, session handshake, two-factor authentication, and the principal policy protocol.",
    ],
    [
      "container-access",
      "docs/protocol-specification/tlp-03-container-access.md",
      "Protocol specification (TLP-03): container access",
      "Signed container mutations, KEK rotations, writer projections, knownCitations, and acknowledgements.",
    ],
    [
      "document-sync",
      "docs/protocol-specification/tlp-04-document-sync.md",
      "Protocol specification (TLP-04): document sync",
      "Document link-set mutations, atomic blob rewraps, DEK rotation, encrypted Loro sync, and pull pagination.",
    ],
    [
      "blobs",
      "docs/protocol-specification/tlp-05-blobs.md",
      "Protocol specification (TLP-05): blobs and attachments",
      "Multipart blob staging, attachment bind/detach preconditions, slots, and blob reads.",
    ],
    [
      "delete-and-failure",
      "docs/protocol-specification/tlp-06-delete-and-failure.md",
      "Protocol specification (TLP-06): delete, failure, and conformance",
      "Document purge proofs, leaf container deletion, fail-closed taxonomy, and conformance verification.",
    ],
  ]),
  ...defineTopicPages("glossary", [
    [
      "access",
      "docs/glossary/access.md",
      "Access and authorization",
      "Terms for containers, grants, access manifests, and how access is derived.",
    ],
    [
      "keys",
      "docs/glossary/keys.md",
      "Keys and rotation",
      "Terms for content keys, container KEKs, key targets, and key rotation.",
    ],
    [
      "content",
      "docs/glossary/content.md",
      "Documents and attachments",
      "Terms for documents, Loro updates, blobs, and attachment slots.",
    ],
    [
      "principals",
      "docs/glossary/principals.md",
      "Identity and organizations",
      "Terms for users, identity links and pins, organizations, and principals.",
    ],
    [
      "sync",
      "docs/glossary/sync.md",
      "Sync and server state",
      "Terms for checkpoints, heads, projections, and client sync scheduling.",
    ],
  ]),
  ...defineTopicPages("protocol-models", [
    [
      "tla",
      "formal/tla/README.md",
      "Formal verification: TLA+ protocol models",
      "Bounded TLC models, sharding, abstraction maps, trace bridges, negative controls, and suite limits.",
    ],
    [
      "models",
      "formal/tla/models.md",
      "Formal verification: TLA+ model index",
      "Index of every registered TLA+ protocol model across container keying, document sync, attachments, local trust, realtime, and backup restore.",
    ],
    [
      "lean",
      "formal/lean/README.md",
      "Formal verification: Lean 4 proofs",
      "Unbounded machine-checked proofs for transparency, container access algebra, canonical ordering, backup anchors, sync create-adoption and system-slot folds, and HTTP slot admission, plus vector replays.",
    ],
    [
      "verification-gates",
      "formal/verification-gates.md",
      "Formal verification: verification gates",
      "Cross-layer matrix mapping no-bricked-device, verifier, and identity-admission requirements to TLA+, Lean 4, Kani, and property suites.",
    ],
  ]),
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
