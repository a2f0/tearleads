---
name: app-store-readiness
description: Audit iOS, Android, and web apps for store release, covering interface guidance, accessibility, privacy, metadata, and review blockers.
---

# App Store Readiness

Produce an evidence-backed release decision per requested platform. Store
approval, build acceptance, automated accessibility scans, and human usability
are distinct outcomes; a passing build or beta upload does not establish
readiness.

## Establish candidate and scope

Read repository guidance, release docs, and `docs/readiness.md` (when present).
Identify revision, app IDs, version/build, supported OS/devices/browsers,
distribution tracks, and exact artifact tested. Map user journeys and features
(accounts, payments, UGC, ads/tracking, permissions, children, background work,
storage, external services); mark irrelevant checks **N/A** with reason.

Honor scope: report-only stays read-only; prep passes may make reversible fixes
and local tests. This skill does not authorize uploads, submission, publication,
reviewer replies, pricing/declaration changes, or purchases. Never fabricate
review contacts, privacy answers, age ratings, or product claims.

## Check applicable platforms

Read only the references for requested platforms:
- [iOS / iPadOS](references/ios.md): Apple review risks, HIG, accessibility, submission.
- [Android](references/android.md): Play policy, Material/Compose accessibility, console.
- [Web](references/web.md): WCAG, browser behavior, privacy/support pages, deploy.

Verify current official sources linked there (record access date, exact rule,
deadline, exception); never rely on remembered API/SDK/billing rules. Mark
inaccessible sources **unverified**. Distinguish mandatory store policies from
interface guidelines and repo conventions.

## Gather evidence, repair, and retest

Trace claims end-to-end: listing/policy → source/deps → built artifact → runtime.
Run documented readiness lanes (`docs/readiness.md`) against the candidate (note
they leave manual, declaration, and policy checks unverified). Inspect live
links and store configuration when accessible; never infer console state from
local files. Keep credentials, reviewer contacts, and user data out of Git and
reports; use disposable data and dedicated devices.

Exercise the shipping/minified build across launch, core tasks, settings,
navigation/back, lifecycle, persistence/failures, compact/large text/zoom,
light/dark, localization, and accessibility (names, roles, states, reading
order, focus, contrast, target sizes). Follow repo validation gates. Repair
in-scope failures, retest, and reconcile any resulting privacy/permission/
metadata changes without adding inapplicable compliance UI.

## Prepare the reviewer packet (Apple Guideline 2.1)

Before first submission or whenever the core flow changes, ensure review notes
proactively answer all six Guideline 2.1 "Information Needed" items:
1. App purpose, audience, problem solved, and differentiation in its category.
2. Step-by-step path to every main feature from launch, plus demo credentials or
   sample files (or state none needed).
3. Every external service core features rely on (data, auth, payments, AI) or
   confirmation there are none.
4. Regional differences in features/content or confirmation there are none.
5. Authorization for regulated services or third-party material, or why N/A.
6. Where to find a physical-device screen recording on the latest OS from launch
   through typical flow, account lifecycle (create/login/delete), UGC reporting/
   blocking, and paid access.

Version-control review notes beside listing metadata with a coverage test; keep
recordings outside Git and never commit demo credentials (enter them in App
Review Information / Play App access and point notes there). Any recording or
physical-device check the agent cannot run is an owner prerequisite, never a pass.

## Deliver the readiness record

Include in the repo's report format or PR attachment:
- Candidate revision/artifact, date, devices, commands, and official source URLs.
- Per-platform verdict: **ready within tested scope**, **not ready**, or
  **incomplete**.
- Findings (blocker/major/minor/advisory) with evidence, policy basis,
  remediation, and retest result (separating fixed vs. open).
- Coverage table (**verified**, **failed**, **unverified**, **N/A**): source
  inspection ≠ runtime pass, simulator ≠ physical device, automated scan ≠
  VoiceOver/TalkBack or full WCAG.
- Remaining owner prerequisites with exact next actions (unverified
  submission-critical items block a ready verdict). Re-audit after candidate
  edits; merging fixes does not declare store readiness.
