# Legal document publication review

The owner authorized publication of the Privacy Policy and Terms of Service on
September 14, 2026, and of the click-analytics (CT) disclosure, with browser
privacy preferences honored, on October 22, 2026. The current revision
discloses CT click analytics, its Tearleads, LLC operator, Cloudflare hosting,
IP/geography, and 90-day retention. Account deletion disclosures referencing
`/delete-account/` were added under issue #4528 while intentionally keeping
`LEGAL_TERMS_VERSION` at `2026-10-22` pending formal legal publication review
so already-installed mobile and desktop builds can continue registering.
[`src/legal.ts`](src/legal.ts) records the current effective date and sets
`isDraft: false`.
Both documents render in full in production, staging, and local builds, with an
effective date and no draft notice. Staging remains non-indexable. The
publication build tests
([`src/legalPublication.test.ts`](src/legalPublication.test.ts)) require the
full
documents independently of the draft flag, so a return to placeholders fails
validation.

Revisit the review topics below when revising the documents. Publication
authorization does not record completion of every check or constitute a legal
opinion.

## Confirmed by the owner

- Operator: Tearleads, LLC.
- Location: Chattanooga, Tennessee, United States.
- Public privacy and legal contact: <legal@tearleads.com>.
- Sync and Sharing are available, not coming soon.
- No street mailing address was supplied; none has been invented.

## Review topics

These terms need review whenever the documents change:

- **Eligibility:** age 18 and legal capacity, including organizational authority.
- **Refunds:** no ordinary partial-period refunds, with statutory and store
  exceptions; unused prepaid service refunded if Tearleads discontinues it for
  reasons unrelated to a user's breach.
- **Liability:** the greater of US $100 or 12 months of affected-service fees,
  with exceptions for misconduct and non-excludable rights.
- **Disputes:** Tennessee law with mandatory local protections; non-exclusive
  Hamilton County jurisdiction; no mandatory arbitration or class-action waiver.
- **Changes and suspension:** reasonable notice where practicable, a review
  route, and an opportunity to export available data on discontinuation.
- **Privacy commitments:** no sale or targeted-advertising disclosure of personal
  information, no legally significant automated decisions, and the stated limits
  on diagnostics. Source inspection cannot prove all off-platform business practices.

## Operational and legal checks

1. Verify that the legal mailbox receives mail and has an owner who can handle
   requests, identity verification, authorized agents, appeals, and legal notices
   within applicable deadlines. Never request recovery phrases or private keys.
2. Set and document actual retention schedules for request logs, Sentry events,
   support mail, billing records, backups, and dormant identity/organization rows.
   Verify the deployed blob-cleanup and billing-lapse grace periods. The policy
   discloses current indefinite audit retention; counsel should assess whether
   each retained category is necessary and whether a deletion or minimization
   workflow is needed. No arbitrary deletion deadline has been promised.
3. Confirm the deployed provider inventory, regions, Sentry scrubbing settings,
   Cloudflare features, payment-provider settings, and any additional email or
   support tools. Confirm what each provider receives, retains, and uses for its
   own purposes. Code and infrastructure defaults are not a live-account audit.
4. Determine applicable jurisdictions and business thresholds, including US state
   privacy laws. If serving EEA/UK users, assess controller/processor roles,
   lawful bases, representatives, necessary processing agreements, and actual
   international-transfer safeguards. Add specific arrangements where applicable;
   the policy does not assert that transfer agreements or certifications exist.
5. Decide whether a published mailing address and jurisdiction-specific notices
   are needed. Review child/teen access and store age ratings against the proposed
   adult-only terms; a sentence in a policy is not age-assurance implementation.
6. Review whether a separate organization data-processing agreement, store-specific
   license terms, or regulated-data agreement is needed. Encryption alone does
   not establish compliance with sector-specific obligations.
7. Surface the finalized policies at checkout, provide conspicuous
   recurring-payment disclosures, and implement acceptance there where
   appropriate. Footer links alone do not establish contractual assent or
   recurring-payment consent. Checkout records no acceptance. Identity
   registration shows both documents in full, requires an unchecked-by-default
   agreement box (the CLI asks for a typed `yes` or `--accept-terms`), and
   records the agreed revision and the time of registration on the identity;
   the API refuses any revision but the current one. Review whether that
   clickwrap, and its record, establish assent for the intended jurisdictions.
8. Verify Stripe and native-store cancellation and refund behavior, including
   cancellation without identity keys. Confirm billing-lapse warnings and the
   promised notice, export, and refund procedures are operationally supported.

## Publication

For approved revisions, update the document text in
[`packages/ui/src/legal`](../ui/src/legal/), which both this site and the apps
render, and the agreed effective date in
[`LEGAL_TERMS_VERSION`](../validators/src/legalTerms.ts), keeping the published
documents available. That date is also the revision a registration records,
and the API registers only the current one, so a new date asks every new
identity to agree to the new text. Each app build carries the date it was
built with, so between the API deploy and an installed Capacitor or Electrobun
app's update, that app's new identities cannot register. The display label is
derived in UTC.
`isDraft: false` enables full production rendering without the review notice
or document-specific `noindex`; staging remains non-indexable.
Preserve a copy of adopted versions and arrange appropriate notice to users.
Build and review both pages again, then deploy only when publication is authorized.

## Implementation evidence

| Disclosure | Repository evidence |
| --- | --- |
| Encryption, visible metadata, sharing limits | [`docs/security-guarantees.md`](../../docs/security-guarantees.md), [`docs/keying-design.md`](../../docs/keying-design.md) |
| App and API diagnostics, exclusions, connection IP exposure | [`docs/developer/operations/sentry.md`](../../docs/developer/operations/sentry.md), [`packages/diagnostics/src/combined/privacy.ts`](../diagnostics/src/combined/privacy.ts) |
| App API network-failure reports | [`docs/developer/api/api-network-failures.md`](../../docs/developer/api/api-network-failures.md), [`packages/diagnostics/src/client/apiNetworkFailure.ts`](../diagnostics/src/client/apiNetworkFailure.ts) |
| Hosted click analytics, privacy preferences, and retention | [`docs/developer/operations/click-tracking.md`](../../docs/developer/operations/click-tracking.md), [`packages/app-web/src/clickTracking.ts`](../app-web/src/clickTracking.ts), [`src/clickTracking.ts`](src/clickTracking.ts) |
| Session IPs and activity | [`packages/api/src/routes/auth/sessions.ts`](../api/src/routes/auth/sessions.ts), [`packages/api/src/middleware/session.ts`](../api/src/middleware/session.ts) |
| Registration assent: documents shown, revision and time recorded | [`packages/app/src/components/identity/legal-terms/LegalTermsAgreementPanel.tsx`](../app/src/components/identity/legal-terms/LegalTermsAgreementPanel.tsx), [`packages/core/crates/tearleads-cli/src/cmd_register.rs`](../core/crates/tearleads-cli/src/cmd_register.rs), [`packages/api/src/workflows/auth/registration.ts`](../api/src/workflows/auth/registration.ts), [`packages/api-shared/src/schema/users.ts`](../api-shared/src/schema/users.ts) |
| Local identity destruction is local | [`packages/app/src/providers/identity/useDestroyKey.ts`](../app/src/providers/identity/useDestroyKey.ts) |
| Authenticated in-app and web account deletion | [`src/pages/delete-account.astro`](src/pages/delete-account.astro), [`packages/app/src/mini-apps/identity-manager/delete-account/IdentityManagerDeleteAccountSection.tsx`](../app/src/mini-apps/identity-manager/delete-account/IdentityManagerDeleteAccountSection.tsx), [`packages/api/src/routes/auth/accountDeletion.ts`](../api/src/routes/auth/accountDeletion.ts), [`packages/api/src/services/auth/accountDeletion.ts`](../api/src/services/auth/accountDeletion.ts) |
| Billing providers and platform responsibilities | [`docs/developer/billing/revenuecat-billing.md`](../../docs/developer/billing/revenuecat-billing.md) |
| Billing-email cancellation | [`src/pages/manage-subscription.astro`](src/pages/manage-subscription.astro), [`packages/api/src/billing/stripeCustomerEmail.ts`](../api/src/billing/stripeCustomerEmail.ts) |
| Blob lifecycle and durable audit metadata | [`docs/sync/attachment-retention.md`](../../docs/sync/attachment-retention.md) |
| Lapse purge and retained organization/identity/billing records | [`docs/developer/billing/billing-lapse-recovery.md`](../../docs/developer/billing/billing-lapse-recovery.md), [`docs/developer/billing/billing-purge-recovery.md`](../../docs/developer/billing/billing-purge-recovery.md) |
| Hosting providers and primary regions | [`terraform/stacks/prod/edge`](../../terraform/stacks/prod/edge/), [`terraform/stacks/prod/postgres`](../../terraform/stacks/prod/postgres/), [`terraform/stacks/prod/storage`](../../terraform/stacks/prod/storage/), [`terraform/stacks/prod/website`](../../terraform/stacks/prod/website/), [`packages/api/wrangler.jsonc`](../api/wrangler.jsonc), [`packages/app-web/wrangler.app.jsonc`](../app-web/wrangler.app.jsonc) |

Paths outside this package are relative to the repository root.

## Primary guidance consulted

- Privacy notices should explain purposes, recipients, retention, rights, and
  applicable legal bases in understandable language. The ICO notes that some
  guidance is under review following legislative changes.
  [ICO: right to be informed](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/individual-rights/individual-rights/right-to-be-informed/).
- Retention and security practices need an information inventory and an actual
  operational policy, not just website promises.
  [FTC: protecting personal information](https://www.ftc.gov/business-guidance/resources/protecting-personal-information-guide-business).
- Online recurring billing requires review of disclosure, consent, and
  cancellation obligations independently of the Terms text.
  [FTC: Restore Online Shoppers' Confidence Act](https://www.ftc.gov/legal-library/browse/statutes/restore-online-shoppers-confidence-act).
- State privacy rights depend on the law's scope and applicability; the policy
  does not assume every business is covered.
  [California Attorney General: CCPA](https://www.oag.ca.gov/privacy/ccpa).
- General-audience services can have children's-privacy obligations when they
  acquire actual knowledge of collecting information from a child under 13.
  [FTC: COPPA frequently asked questions](https://www.ftc.gov/business-guidance/resources/complying-coppa-frequently-asked-questions).

These sources inform review topics. They are not approval of these documents,
templates copied into them, or a substitute for jurisdiction-specific advice.
