# Marketing Video Scripts

Three timecoded cuts grounded in implemented behavior and the pinned Continuity
family workspace seeded by
[`seed.setup.ts`](../../packages/app-web/screenshots/seed.setup.ts). Each cut
maps directly to the storyboard definitions in
[`storyboard.ts`](../../packages/app-web/videos/storyboard.ts) (verified by
[`videoStoryboard.test.ts`](../../packages/app-web/scripts/videoStoryboard.test.ts))
and the architecture specifications in
[the documentation index](../README.md).

## Cut 1: Hero Overview (45s)

- **Target placement:** `tearleads.com` home hero / social launch cut.
- **Audience:** First-time visitor deciding whether to try the app.
- **Goal:** Establish immediate value in 10 seconds (no sign-up friction,
  encrypted on device) and show real breadth (notes, structured records,
  calendar, backups, optional sync and sharing).
- **Voiceover pace:** 105 words (~140 wpm across the 45s beat holds).

| Time | Beat ID | Visual Action | Lower-Third | Voiceover |
| --- | --- | --- | --- | --- |
| `0:00–0:06` | `hero-vault` | Desktop windowed shell opens to Explorer root showing Contacts, Family, notes, driver's license, passport, credit card, and records. | **Tearleads** — Encrypted on your device | "Notes, contacts, files, and household records—encrypted on your device from the moment you open the app." |
| `0:06–0:13` | `hero-record` | Click into the seeded Driver's License record; show structured fields, expiration date, and decoded front card image. | **Structured Records** — Licenses, passports, insurance, and trackers | "No email or password needed. Keep structured records with tailored fields and images beside your notes." |
| `0:13–0:21` | `hero-calendar` | Open Calendar mini-app showing the populated Family month grid with recurring events and upcoming dates. | **Calendar** — Shared schedules and vault date overlays | "Track shared schedules and upcoming document dates in one offline-first workspace that works without a connection." |
| `0:21–0:30` | `hero-authorship` | Open Family folder -> Family note -> Get Info -> Attribution tab showing 5 contributors highlighted by color. | **Verified Authorship** — See who wrote every line | "When you share a folder with family or teammates, Tearleads shows who wrote every line and set every field." |
| `0:30–0:38` | `hero-backup` | Open Backup / Restore window showing password-protected local export and restore options. | **Yours to Keep** — Password-protected local backups | "Export a password-protected backup of your database and files anytime, with your recovery phrase in your hands." |
| `0:38–0:45` | `hero-cta` | Return to Explorer cleanly framed. End card: `tearleads.com`. | **Free on your device** — Sync from $5/mo · 7-day free trial · tearleads.com | "Free on your device on macOS, Linux, and the web. Add encrypted sync from five dollars a month at tearleads.com." |

## Cut 2: Shared Workspace and Authorship Walkthrough (90s)

- **Target placement:** `tearleads.com/features/` and `features/authorship/`.
- **Audience:** Households and small teams comparing Tearleads against generic
  cloud folders and note apps.
- **Goal:** Prove that end-to-end encryption does not sacrifice collaboration,
  organization, or auditability.
- **Voiceover pace:** 163 words (~109 wpm across the 90s beat holds, leaving
  space for live UI transitions and history stepping).

| Time | Beat ID | Visual Action | Lower-Third | Voiceover |
| --- | --- | --- | --- | --- |
| `0:00–0:10` | `walk-explorer` | Maximized Explorer window showing root folders (`Contacts`, `Family`, `Trash`) and personal records. | **One Encrypted Tree** — Folders, notes, files, and records | "Tearleads organizes everything in one encrypted folder tree on your device—from daily notes to passports, vehicles, and medical trackers." |
| `0:10–0:22` | `walk-nested` | Open `Family` folder, navigate into nested `Trips / Lake Kestrel` folder showing shared trip notes, license, and checklist. | **Nested Sharing** — Grants compose down the folder tree | "Share a folder with a group like Family, and access composes cleanly down nested subfolders without managing individual file links." |
| `0:22–0:36` | `walk-note-blame` | Open shared Family note -> Get Info -> Attribution tab. Hold on color-coded prose and 5-contributor legend. | **Character-Level Blame** — Every edit tied to a verified contributor | "Open Document Info on any shared note to inspect verified authorship: every character is highlighted by who wrote it, alongside each contributor's edit count." |
| `0:36–0:48` | `walk-note-history` | Open Family note History timeline at latest change, then step backward through earlier family members' lanes. | **Replayable History** — Step through every contributor's changes | "Step backward through History to see how a note evolved over time, with an activity lane for every contributor who added to it." |
| `0:48–1:00` | `walk-record-blame` | Open shared Home Insurance Policy -> Get Info -> Attribution tab showing per-field writer attribution. | **Record Attribution** — Field-by-field accountability | "Attribution extends beyond prose. On structured records like an insurance policy, Tearleads tracks who set each individual field." |
| `1:00–1:12` | `walk-calendar` | Open Calendar mini-app showing the Family calendar month view with recurring dinners, check-ins, and trip dates. | **Shared Calendar** — Offline month, week, day, and agenda views | "Shared calendars live inside the same encrypted folders, bringing recurring events and document expiration dates into one local view." |
| `1:12–1:22` | `walk-org-grants` | Open Org Manager -> Groups, then Grants table showing `Admins` and `Family` folder grants with read/write/admin levels. | **Org Manager** — Roster, groups, and folder grants | "In Org Manager, manage your roster, groups, and read, write, or admin grants—backed by signed policies your devices verify locally." |
| `1:22–1:30` | `walk-closing` | Open Identity Manager showing the registered device identity and navigation for Recovery Key, PIN Lock, Two-Factor, Devices, and Active Sessions. | **Try the Live Demo** — demo.tearleads.com · tearleads.com | "Explore the two-pane live demo without signing up at demo.tearleads.com, or start free on your device at tearleads.com." |

## Cut 3: Security and Verification Technical Cut (75s)

- **Target placement:** `tearleads.com/security/` and technical launch posts.
- **Audience:** Security engineers, cryptographers, and privacy-skeptical
  developers evaluating the threat model.
- **Goal:** Differentiate Tearleads honestly: state both what is verified
  cryptographically and what metadata remains visible to the server.
- **Visual pipeline:** Animated SVG callouts built from
  [`access-and-keying.svg`](../diagrams/access-and-keying.svg),
  [`infrastructure.svg`](../diagrams/infrastructure.svg), and
  [`formal-verification-stack.svg`](../diagrams/formal-verification-stack.svg),
  intercut with live System Monitor and Org Manager Policy History clips.
- **Voiceover pace:** 165 words (~132 wpm across 75s).

| Time | Beat ID | Visual Action | Lower-Third | Voiceover |
| --- | --- | --- | --- | --- |
| `0:00–0:12` | `sec-boundary` | Split-screen animation of the confidentiality boundary: device holds plaintext, SQLite database, and private keys; Cloudflare Workers, Postgres, and R2 hold ciphertext and wrapped keys. | **Untrusted Sync Service** — Plaintext never leaves your devices | "In Tearleads, the sync API and its database sit outside the trusted computing base for content confidentiality and authorization integrity." |
| `0:12–0:26` | `sec-zanzibar` | Animate [`access-and-keying.svg`](../diagrams/access-and-keying.svg): solid upward arrows from Blob -> Document -> Folder -> Group; dashed downward arrows unwrapping KEKs and DEKs. | **Client-Verified Access Plane** — Signed manifests, not trusted server lists | "Permissions walk upward like Zanzibar, while key unwraps traverse the verified graph downward. Clients never trust a server-supplied recipient list—they derive encryption targets directly from signed access manifests and principal policies." |
| `0:26–0:40` | `sec-revocation` | Animate forward revocation: removing a member rotates group keys and granted container KEKs atomically; monotonic checkpoints reject rollbacks and conflicting forks of state the device has already verified. | **Forward Revocation** — Atomic key rotation and local checkpoints | "Revoking access rotates group and container keys together so prior keys cannot bridge forward. Devices keep local identity pins and monotonic checkpoints, failing closed on forged events and on rollbacks or conflicts against state they have already verified." |
| `0:40–0:53` | `sec-formal` | Show [`formal-verification-stack.svg`](../diagrams/formal-verification-stack.svg): bounded TLA+ models with negative controls, unbounded Lean 4 proofs with vector replays, and Kani + Bolero Rust harnesses. | **Machine-Checked Rules** — TLA+, Lean 4, Kani, and Bolero | "Core protocol rules are checked across four layers: bounded TLA+ state machines, unbounded Lean 4 proofs replayed through Rust and TypeScript test vectors, and Kani and Bolero verification directly over the Rust engine." |
| `0:53–1:04` | `sec-honesty` | Clean side-by-side table: Encrypted (documents, blobs, folder/org/group names, keys) vs. Visible to service (IDs, folder topology, roster rows, sizes, IPs). | **Explicit Trust Boundaries** — Honest about metadata | "We document the limits plainly: encryption protects your content and names, while structural metadata like folder topology, sizes, and connection IPs stays visible to the service." |
| `1:04–1:15` | `sec-cta` | Scroll briefly through `/security/` and published TLP specifications on `tearleads.com/docs/`. | **Read the Specifications** — tearleads.com/security | "Read the full threat model, protocol specifications, and formal models—all published directly from the repository at tearleads.com/security." |

## Voiceover and review checklist

Before recording final narration or publishing rendered cuts:

1. Re-verify every quoted price against
   [`pricing.ts`](../../packages/website/src/pricing.ts) and every listed
   platform against
   [`structuredData.ts`](../../packages/website/src/structuredData.ts).
2. Confirm every claimed security invariant still matches
   [the security guarantees](../security-guarantees.md) and its residual
   boundaries.
3. Keep background music subtle (-24 LUFS under voice at -16 LUFS) and retain
   the `.srt` / `.vtt` caption tracks for muted autoplay and accessibility.
