import { describe, expect, test } from "bun:test";
import { create, createFileRegistry } from "@bufbuild/protobuf";
import {
  FieldDescriptorProto_Type,
  FileDescriptorProtoSchema,
  FileDescriptorSetSchema,
  file_google_protobuf_descriptor,
  MethodDescriptorProtoSchema,
  ServiceDescriptorProtoSchema,
} from "@bufbuild/protobuf/wkt";
import {
  collectFileGuards,
  findWellFormedExtension,
  validateWellFormedAnnotations,
} from "../scripts/protocGenTearleadsGuards";
import { runProtocGenTearleads } from "./engine-wasm/engineWasm.testUtils";
import { file_tearleads_core_v1_identity } from "./generated/tearleads/core/v1/identity_pb";
import { file_tearleads_core_v1_rpc } from "./generated/tearleads/core/v1/rpc_pb";
import { file_tearleads_engine_billing_v1_billing } from "./generated/tearleads/engine/billing/v1/billing_pb";
import { file_tearleads_engine_v1_backup } from "./generated/tearleads/engine/v1/backup_pb";
import { file_tearleads_engine_v1_blobs } from "./generated/tearleads/engine/v1/blobs_pb";
import {
  type MessageDesc,
  makeTestField as makeField,
  makeTestMessage as makeMessage,
} from "./protocGenTearleads.testUtils";

function wellFormedField(
  name: string,
  number: number,
  extra: Parameters<typeof makeField>[3] = {},
) {
  return makeField(name, number, FieldDescriptorProto_Type.STRING, {
    ...extra,
    wellFormed: true,
  });
}

/** A file of the package `tearleads.test.v1` with one service of one method. */
function buildTestFile(
  fileName: string,
  serviceName: string,
  methodName: string,
  inputType: string,
  outputType: string,
  messageType: MessageDesc[],
) {
  const fileProto = create(FileDescriptorProtoSchema, {
    dependency: [file_tearleads_core_v1_rpc.proto.name],
    messageType,
    name: `tearleads/test/v1/${fileName}.proto`,
    package: "tearleads.test.v1",
    service: [
      create(ServiceDescriptorProtoSchema, {
        method: [
          create(MethodDescriptorProtoSchema, {
            inputType: `.tearleads.test.v1.${inputType}`,
            name: methodName,
            outputType: `.tearleads.test.v1.${outputType}`,
          }),
        ],
        name: serviceName,
      }),
    ],
    syntax: "proto3",
  });
  const registry = createFileRegistry(
    create(FileDescriptorSetSchema, {
      file: [
        file_google_protobuf_descriptor.proto,
        file_tearleads_core_v1_rpc.proto,
        fileProto,
      ],
    }),
  );
  const file = registry.getFile(fileProto.name);
  if (file === undefined) {
    throw new Error(`missing file ${fileProto.name}`);
  }
  const ext = findWellFormedExtension([file_tearleads_core_v1_rpc, file]);
  return { ext, file };
}

describe("protocGenTearleads [(require_well_formed) = true] validation", () => {
  test("collects guards for real Identity, EngineBlob, and EngineBilling schemas", () => {
    const ext = findWellFormedExtension([
      file_tearleads_core_v1_rpc,
      file_tearleads_core_v1_identity,
      file_tearleads_engine_v1_backup,
      file_tearleads_engine_v1_blobs,
      file_tearleads_engine_billing_v1_billing,
    ]);
    expect(ext).toBeDefined();
    validateWellFormedAnnotations(
      [
        file_tearleads_core_v1_identity,
        file_tearleads_engine_v1_backup,
        file_tearleads_engine_v1_blobs,
        file_tearleads_engine_billing_v1_billing,
      ],
      ext,
    );
    expect(
      collectFileGuards(file_tearleads_core_v1_identity, ext).get(
        "tearleads.core.v1.IdentityService/UserIdentityBundleFingerprint",
      ),
    ).toEqual([
      {
        label: "identity trust domain",
        path: [{ fieldLocalName: "identityTrustDomain", repeated: false }],
      },
      {
        label: "user id",
        path: [{ fieldLocalName: "userId", repeated: false }],
      },
    ]);
    expect(
      collectFileGuards(file_tearleads_engine_v1_blobs, ext).get(
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
      ),
    ).toEqual([
      {
        label: "storage key",
        path: [{ fieldLocalName: "storageKey", repeated: false }],
      },
      {
        label: "encryption.blob namespace",
        path: [
          { fieldLocalName: "encryption", repeated: false },
          { fieldLocalName: "blobNamespace", repeated: false },
        ],
      },
    ]);
    expect(
      collectFileGuards(file_tearleads_engine_billing_v1_billing, ext).get(
        "tearleads.engine.billing.v1.EngineBillingService/ResolveBillingView",
      ),
    ).toEqual([
      {
        label: "billing.organization id",
        path: [
          { fieldLocalName: "billing", repeated: false },
          { fieldLocalName: "organizationId", repeated: false },
        ],
      },
    ]);
  });

  test("accepts direct, nested singular, and repeated nested string fields on unary RPC inputs", () => {
    const { ext, file } = buildTestFile(
      "valid",
      "TestService",
      "Check",
      "ValidRequest",
      "ValidResponse",
      [
        makeMessage(
          "ValidRequest",
          [
            wellFormedField("user_id", 1),
            wellFormedField("tags", 2, { repeated: true }),
            makeField("inner", 3, FieldDescriptorProto_Type.MESSAGE, {
              typeName: ".tearleads.test.v1.ValidRequest.Inner",
            }),
            makeField("items", 4, FieldDescriptorProto_Type.MESSAGE, {
              repeated: true,
              typeName: ".tearleads.test.v1.ValidRequest.Inner",
            }),
          ],
          {
            nestedType: [makeMessage("Inner", [wellFormedField("label", 1)])],
          },
        ),
        makeMessage("ValidResponse"),
      ],
    );

    validateWellFormedAnnotations([file], ext);
    expect(
      collectFileGuards(file, ext).get("tearleads.test.v1.TestService/Check"),
    ).toEqual([
      {
        label: "user id",
        path: [{ fieldLocalName: "userId", repeated: false }],
      },
      {
        label: "tags",
        path: [{ fieldLocalName: "tags", repeated: true }],
      },
      {
        label: "inner.label",
        path: [
          { fieldLocalName: "inner", repeated: false },
          { fieldLocalName: "label", repeated: false },
        ],
      },
      {
        label: "items.label",
        path: [
          { fieldLocalName: "items", repeated: true },
          { fieldLocalName: "label", repeated: false },
        ],
      },
    ]);
  });

  test("rejects [(require_well_formed) = true] on response/unused and non-string fields", () => {
    const resp = buildTestFile(
      "response",
      "ResponseService",
      "Read",
      "EmptyRequest",
      "AnnotatedResponse",
      [
        makeMessage("EmptyRequest"),
        makeMessage("AnnotatedResponse", [wellFormedField("value", 1)]),
      ],
    );
    expect(() => validateWellFormedAnnotations([resp.file], resp.ext)).toThrow(
      "only supported on unary RPC request messages",
    );

    const bytes = buildTestFile(
      "bytes",
      "BytesService",
      "Send",
      "BytesRequest",
      "BytesResponse",
      [
        makeMessage("BytesRequest", [
          makeField("raw_bytes", 1, FieldDescriptorProto_Type.BYTES, {
            wellFormed: true,
          }),
        ]),
        makeMessage("BytesResponse"),
      ],
    );
    expect(() =>
      validateWellFormedAnnotations([bytes.file], bytes.ext),
    ).toThrow("only supported on string or repeated string fields");
  });

  test("rejects [(require_well_formed) = true] in oneof, map values, and recursive cycles", () => {
    const sharedChild = makeMessage("SharedChild", [
      wellFormedField("label", 1),
    ]);

    const directOneof = buildTestFile(
      "oneof_direct",
      "ChoiceService",
      "Choose",
      "ChoiceRequest",
      "ChoiceResponse",
      [
        makeMessage(
          "ChoiceRequest",
          [wellFormedField("token", 1, { oneofIndex: 0 })],
          { oneofNames: ["choice"] },
        ),
        makeMessage("ChoiceResponse"),
      ],
    );
    expect(() =>
      validateWellFormedAnnotations([directOneof.file], directOneof.ext),
    ).toThrow(/not supported on oneof field/);

    const nestedOneof = buildTestFile(
      "oneof_nested",
      "NestedOneofService",
      "Call",
      "NestedOneofRequest",
      "NestedOneofResponse",
      [
        sharedChild,
        makeMessage(
          "NestedOneofRequest",
          [
            makeField("direct_child", 1, FieldDescriptorProto_Type.MESSAGE, {
              typeName: ".tearleads.test.v1.SharedChild",
            }),
            makeField("oneof_child", 2, FieldDescriptorProto_Type.MESSAGE, {
              oneofIndex: 0,
              typeName: ".tearleads.test.v1.SharedChild",
            }),
          ],
          { oneofNames: ["alt"] },
        ),
        makeMessage("NestedOneofResponse"),
      ],
    );
    validateWellFormedAnnotations([nestedOneof.file], nestedOneof.ext);
    expect(() => collectFileGuards(nestedOneof.file, nestedOneof.ext)).toThrow(
      /Oneof field tearleads\.test\.v1\.NestedOneofRequest\.oneof_child/,
    );

    const mapBuilt = buildTestFile(
      "map",
      "MapService",
      "Put",
      "MapRequest",
      "MapResponse",
      [
        sharedChild,
        makeMessage(
          "MapRequest",
          [
            makeField("direct_child", 1, FieldDescriptorProto_Type.MESSAGE, {
              typeName: ".tearleads.test.v1.SharedChild",
            }),
            makeField("entries", 2, FieldDescriptorProto_Type.MESSAGE, {
              repeated: true,
              typeName: ".tearleads.test.v1.MapRequest.EntriesEntry",
            }),
          ],
          {
            nestedType: [
              makeMessage(
                "EntriesEntry",
                [
                  makeField("key", 1, FieldDescriptorProto_Type.STRING),
                  makeField("value", 2, FieldDescriptorProto_Type.MESSAGE, {
                    typeName: ".tearleads.test.v1.SharedChild",
                  }),
                ],
                { mapEntry: true },
              ),
            ],
          },
        ),
        makeMessage("MapResponse"),
      ],
    );
    validateWellFormedAnnotations([mapBuilt.file], mapBuilt.ext);
    expect(() => collectFileGuards(mapBuilt.file, mapBuilt.ext)).toThrow(
      /Map field tearleads\.test\.v1\.MapRequest\.entries/,
    );

    const recursive = buildTestFile(
      "tree",
      "TreeService",
      "Walk",
      "TreeNode",
      "TreeResponse",
      [
        makeMessage("TreeNode", [
          wellFormedField("name", 1),
          makeField("child", 2, FieldDescriptorProto_Type.MESSAGE, {
            typeName: ".tearleads.test.v1.TreeNode",
          }),
        ]),
        makeMessage("TreeResponse"),
      ],
    );
    validateWellFormedAnnotations([recursive.file], recursive.ext);
    expect(() => collectFileGuards(recursive.file, recursive.ext)).toThrow(
      /Recursive message tearleads\.test\.v1\.TreeNode cannot use/,
    );
  });

  test("emits nested repeated guard loops (item / item1) through protocGenTearleads", () => {
    const msgField = FieldDescriptorProto_Type.MESSAGE;
    const groupMsg = makeMessage("Group", [
      wellFormedField("labels", 1, { repeated: true }),
    ]);
    const reqMsg = makeMessage(
      "BatchRequest",
      [
        wellFormedField("tags", 1, { repeated: true }),
        makeField("groups", 2, msgField, {
          repeated: true,
          typeName: ".tearleads.test.v1.BatchRequest.Group",
        }),
      ],
      { nestedType: [groupMsg] },
    );
    const { file } = buildTestFile(
      "repeated_emit",
      "BatchService",
      "Apply",
      "BatchRequest",
      "BatchResponse",
      [reqMsg, makeMessage("BatchResponse")],
    );
    const content = runProtocGenTearleads(file.proto);
    for (const line of [
      "for (const item of request?.tags ?? []) {",
      'assertWellFormedString("tags", item);',
      "for (const item of request?.groups ?? []) {",
      "for (const item1 of item?.labels ?? []) {",
      'assertWellFormedString("groups.labels", item1);',
    ]) {
      expect(content).toContain(line);
    }
    expect(content).not.toContain("createAsyncBatchServiceClient");
  });
});
