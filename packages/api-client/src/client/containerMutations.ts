import {
  abandonCarriedRekeyStageOperation,
  createCarriedRekeyStageOperation,
  createContainerWithMetadataDocumentOperation,
  getCarriedRekeyStageOperation,
  moveContainerOperation,
  reciteContainerOperation,
  rekeyContainerOperation,
  revokeContainerOperation,
  shareContainerOperation,
  uploadCarriedRekeyStageChunkOperation,
} from "@tearleads/validators/operation";
import type {
  ContainerCreateWithMetadataDocumentRequest,
  ContainerMutationRequest,
  ContainerReciteRequest,
  ContainerRotationRequest,
  CreateCarriedRekeyStageRequest,
  UploadCarriedRekeyStageChunkRequest,
} from "@tearleads/validators/request";
import type {
  ContainerCreateWithMetadataDocumentResponse,
  ContainerRotationResponse,
  ContainerShareResponse,
} from "@tearleads/validators/response";
import { bindPrototypeMethods } from "../requestInternals";
import {
  dataOrNull,
  type RequestResult,
  type RequestResultOptions,
} from "../types";
import type { ApiClientContext } from "./apiClientContext";
import type { ApiClientSelf } from "./apiClientSelf";
import { bindOneArgOp, bindTwoArgOp } from "./operationBinders";

const stageIdParams = (stageId: string) => ({ params: { stageId } });

/** The rotations that may carry descendant rekeys. */
const CONTAINER_ROTATIONS = {
  move: moveContainerOperation,
  rekey: rekeyContainerOperation,
  revoke: revokeContainerOperation,
} as const;

/**
 * Container creates, shares, rotations, and recitals. Every access
 * change clears the writer-projection caches, whatever its outcome.
 */
export class ContainerMutationArea {
  readonly createCarriedRekeyStageResult;
  readonly getCarriedRekeyStageResult;
  readonly uploadCarriedRekeyStageChunkResult;
  readonly abandonCarriedRekeyStageResult;

  constructor(
    private readonly context: ApiClientContext,
    private readonly self: Pick<
      ApiClientSelf,
      "clearWriterProjectionCaches" | "shareContainerResult"
    >,
  ) {
    const t = context.transport;
    this.createCarriedRekeyStageResult = bindOneArgOp(
      t,
      createCarriedRekeyStageOperation,
      (input: CreateCarriedRekeyStageRequest) => ({ body: input, params: {} }),
    );
    this.getCarriedRekeyStageResult = bindOneArgOp(
      t,
      getCarriedRekeyStageOperation,
      stageIdParams,
    );
    this.uploadCarriedRekeyStageChunkResult = bindTwoArgOp(
      t,
      uploadCarriedRekeyStageChunkOperation,
      (stageId: string, input: UploadCarriedRekeyStageChunkRequest) => ({
        body: input,
        params: { stageId },
      }),
    );
    this.abandonCarriedRekeyStageResult = bindOneArgOp(
      t,
      abandonCarriedRekeyStageOperation,
      stageIdParams,
    );
    bindPrototypeMethods(this, ContainerMutationArea.prototype);
  }

  private async rotationResult(
    rotation: keyof typeof CONTAINER_ROTATIONS,
    containerId: string,
    input: ContainerRotationRequest,
    options: RequestResultOptions,
  ): Promise<RequestResult<ContainerRotationResponse>> {
    const operation = CONTAINER_ROTATIONS[rotation];
    try {
      return await this.context.sendResult(
        operation,
        { body: input, params: { containerId } },
        options,
      );
    } finally {
      this.self.clearWriterProjectionCaches();
    }
  }

  createContainerWithMetadataDocument(
    input: ContainerCreateWithMetadataDocumentRequest,
    options: RequestResultOptions = {},
  ) {
    return this.createContainerWithMetadataDocumentResult(input, options).then(
      dataOrNull,
    );
  }

  createContainerWithMetadataDocumentResult(
    input: ContainerCreateWithMetadataDocumentRequest,
    options: RequestResultOptions = {},
  ): Promise<RequestResult<ContainerCreateWithMetadataDocumentResponse>> {
    return this.context.sendResult(
      createContainerWithMetadataDocumentOperation,
      { body: input, params: {} },
      options,
    );
  }

  shareContainer(
    containerId: string,
    input: ContainerMutationRequest,
    options: RequestResultOptions = {},
  ) {
    return this.self
      .shareContainerResult(containerId, input, options)
      .then(dataOrNull);
  }

  /** Status-bearing share: a stale path is retryable, a refusal is not. */
  async shareContainerResult(
    containerId: string,
    input: ContainerMutationRequest,
    options: RequestResultOptions = {},
  ): Promise<RequestResult<ContainerShareResponse>> {
    const { readModelCursor, ...requestOptions } = options;
    try {
      return await this.context.sendResult(
        shareContainerOperation,
        { body: input, params: { containerId }, query: { readModelCursor } },
        requestOptions,
      );
    } finally {
      this.self.clearWriterProjectionCaches();
    }
  }

  revokeContainer(
    containerId: string,
    input: ContainerRotationRequest,
    options: RequestResultOptions = {},
  ) {
    return this.rotationResult("revoke", containerId, input, options).then(
      dataOrNull,
    );
  }

  rekeyContainer(
    containerId: string,
    input: ContainerRotationRequest,
    options: RequestResultOptions = {},
  ) {
    return this.rotationResult("rekey", containerId, input, options).then(
      dataOrNull,
    );
  }

  /**
   * Status-bearing rotations: a caller that must tell a permanent refusal (403
   * once ancestor write access is revoked, 402) from a transient 5xx or an
   * offline blip cannot do so through the plain methods, which collapse both to
   * null. They are also how a rotation learns which descendant rekeys it must
   * carry.
   */
  readonly rekeyContainerResult = this.bindRotationResult("rekey");
  readonly revokeContainerResult = this.bindRotationResult("revoke");
  readonly moveContainerResult = this.bindRotationResult("move");

  private bindRotationResult(
    rotation: keyof typeof CONTAINER_ROTATIONS,
  ): (
    containerId: string,
    input: ContainerRotationRequest,
    options?: RequestResultOptions,
  ) => Promise<RequestResult<ContainerRotationResponse>> {
    return (containerId, input, options = {}) =>
      this.rotationResult(rotation, containerId, input, options);
  }

  reciteContainer(
    containerId: string,
    input: ContainerReciteRequest,
    options: RequestResultOptions = {},
  ) {
    return this.context
      .send(
        reciteContainerOperation,
        { body: input, params: { containerId } },
        options,
      )
      .finally(() => this.self.clearWriterProjectionCaches());
  }

  moveContainer(
    containerId: string,
    input: ContainerRotationRequest,
    options: RequestResultOptions = {},
  ) {
    return this.rotationResult("move", containerId, input, options).then(
      dataOrNull,
    );
  }
}
