# Structured Document Property Sheets

Structured documents (Vehicle, Eyeglass Prescription, Insurance Policy,
Medication, License, Credit Card, Passport, Driver's License, Birth Certificate,
Appliance, Tool) render attribute-heavy fact sheets rather than single-column
forms.

## Decoupled layout model

- **Zero data-layer coupling.** Persistence (Loro documents, Rust projectors,
  and `packages/app-domain` field definitions) stays flat key-value fields.
  Optional layout metadata (`StructuredDocumentLayout` in
  [`structuredDocumentLayout.ts`](./structuredDocumentLayout.ts)) lives strictly
  in `packages/app`, so adding new document kinds or changing section groupings
  never requires schema migrations.
- **Zero-config default.** Any document passing flat descriptors to
  `StructuredDocumentReadFields` / `StructuredDocumentFields` automatically gets
  a responsive 1–4 column grid driven by container queries in
  [`StructuredDocumentFields.css`](./StructuredDocumentFields.css). A solo field
  (`:only-child`, such as JSON `File Name`) stops at `--form-measure`.
- **Optional semantic sections and spans.** Multi-property documents (10+
  fields) pass a UI-only `StructuredDocumentLayout` (`sections` and
  `"wide"`/`"full"` `spans`) to
  [`StructuredDocumentFieldSheet`](./StructuredDocumentFieldSheet.tsx):
  - Wide panes (`>= 44rem`) lay section cards out in two columns. An odd section
    count (`1, 3, 5, ...`) spans the primary first section full width so the
    remaining sections pair cleanly with no orphaned card.
  - Sections with no currently visible fields (e.g. `Member & Pharmacy` on an
    auto insurance policy) are omitted automatically.
  - Any field omitted from `sections` renders in a trailing `Additional Details`
    section rather than disappearing.
- **Leading media continuity.** In read mode on wide panes, a leading avatar
  sits beside the properties (or beside the primary section in
  `StructuredDocumentFieldSheet`, mounted in one persistent slot across
  read/edit transitions). When avatar edit actions appear, it stacks above the
  fields so neither controls nor inputs cramp.
