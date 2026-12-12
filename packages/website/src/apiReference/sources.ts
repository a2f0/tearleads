import openApiText from "../../../../generated/openapi.json?raw";
import { glossaryPages } from "../glossaryPages";
import { createApiReference } from "./referencePages";

/**
 * The API reference as the site builds it: generated/openapi.json (generated from
 * the Zod operation registry) and the headings of the glossary's topic pages,
 * read at build time (packages/website/turbo.json declares both as inputs).
 * The website reads the document rather than importing @tearleads/validators.
 */
export const apiReference = createApiReference(openApiText, glossaryPages);

/** The exact bytes of generated/openapi.json, served at /openapi.json. */
export const openApiBytes = new TextEncoder().encode(openApiText);
