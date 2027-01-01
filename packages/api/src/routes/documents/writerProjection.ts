import { queryDocumentWriterProjectionsOperation } from "@tearleads/validators/operation";
import { queryDocumentWriterProjections } from "../../services/documents/writerProjection";
import {
  createWriterProjectionRoute,
  type WriterProjectionRouteDeps,
} from "../containers/writerProjection";

export function createDocumentWriterProjectionRoute(
  deps: WriterProjectionRouteDeps,
) {
  return createWriterProjectionRoute({
    deps,
    execute: queryDocumentWriterProjections,
    operation: queryDocumentWriterProjectionsOperation,
  });
}
