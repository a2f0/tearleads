# @tearleads/ui

Product-neutral React UI shared by the [app](../app/README.md) and the
[website](../website/README.md): the Tearleads header and footer frame, the
logo, the theme-invert icon, and the theme token stylesheets they render with.
It depends only on React and must not import application implementation code.

| Export | Use for |
| --- | --- |
| [`TearleadsFrame`](src/TearleadsFrame.tsx), [`TearleadsHeader`](src/TearleadsFrame.tsx), [`TearleadsFooter`](src/TearleadsFrame.tsx) | The branded page frame, header, and footer |
| [`TearleadsLogo`](src/TearleadsLogo.tsx) | The Tearleads mark |
| `ThemeInvertIcon` | The light/dark toggle icon |

The `@tearleads/ui/legal` entry point holds the Privacy Policy and Terms of
Service text, unstyled: the website publishes it, and the apps show it to a new
identity before it agrees. Each surface styles the markup itself.

| `@tearleads/ui/legal` export | Use for |
| --- | --- |
| [`PrivacyPolicyDocument`](src/legal/privacy-policy/PrivacyPolicyDocument.tsx), [`TermsOfServiceDocument`](src/legal/terms-of-service/TermsOfServiceDocument.tsx) | A document's sections; `idPrefix` keeps their ids unique on a page, and `siteHref` resolves links to other website pages |
| [`PRIVACY_POLICY_SECTIONS`](src/legal/privacy-policy/PrivacyPolicyDocument.tsx), [`TERMS_OF_SERVICE_SECTIONS`](src/legal/terms-of-service/TermsOfServiceDocument.tsx) | Each document's section ids and labels, for a table of contents |
| [`LegalContact`](src/legal/LegalContact.tsx), [`legalContactDetails`](src/legal/legalContactDetails.ts) | The operator's legal contact |

Revise the text only through the website's
[legal publication review](../website/LEGAL_REVIEW.md), which also moves the
revision a registration records.

## Styles

Importing a component loads its stylesheets:

- [`src/styles.css`](src/styles.css) declares every color token. Its `:root`
  block is the Light
  theme, and each other theme re-declares the same tokens under
  `:root[data-theme="<id>"]`.
- [`src/styles.dusk.css`](src/styles.dusk.css) holds the Dusk theme's token
  block.
- [`src/styles.routed.css`](src/styles.routed.css) holds touch and
  routed-layout overrides, and must
  load after [`styles.css`](src/styles.css).
- [`src/styles.icon-button.css`](src/styles.icon-button.css) sets the one size of
  an icon-only button, `.icon-button`, in every layout. Give every button that
  draws only an icon this class instead of sizing it in feature CSS.
- [`src/styles.links.css`](src/styles.links.css) resets anchors for every shell.
- [`src/styles.calendar.css`](src/styles.calendar.css) holds each theme's
  calendar palette: the event fills and the text set on them.

The app's theme list
([`packages/app/src/theme/themes.ts`](../app/src/theme/themes.ts)) and the
website's
tokens
([`packages/website/src/styles/tokens.css`](../website/src/styles/tokens.css))
mirror these values. See the
[UI design system](../../docs/ui-design-system.md) for the conventions they
follow.

The package has no tests of its own; the app and website suites cover it.
