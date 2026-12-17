import { create, setExtension } from "@bufbuild/protobuf";
import {
  DescriptorProtoSchema,
  FieldDescriptorProto_Label,
  type FieldDescriptorProto_Type,
  FieldDescriptorProtoSchema,
  FieldOptionsSchema,
  OneofDescriptorProtoSchema,
} from "@bufbuild/protobuf/wkt";
import {
  require_well_formed,
  zeroize,
} from "./generated/tearleads/core/v1/rpc_pb";

export type FieldDesc = ReturnType<
  typeof create<typeof FieldDescriptorProtoSchema>
>;
export type MessageDesc = ReturnType<
  typeof create<typeof DescriptorProtoSchema>
>;

export function makeTestField(
  name: string,
  number: number,
  type: FieldDescriptorProto_Type,
  extra: {
    readonly repeated?: boolean;
    readonly typeName?: string;
    readonly oneofIndex?: number;
    readonly wellFormed?: boolean;
    readonly zeroize?: boolean;
    readonly proto3Optional?: boolean;
  } = {},
): FieldDesc {
  const options =
    extra.wellFormed || extra.zeroize ? create(FieldOptionsSchema) : undefined;
  if (options && extra.wellFormed) {
    setExtension(options, require_well_formed, true);
  }
  if (options && extra.zeroize) {
    setExtension(options, zeroize, true);
  }
  return create(FieldDescriptorProtoSchema, {
    label: extra.repeated
      ? FieldDescriptorProto_Label.REPEATED
      : FieldDescriptorProto_Label.OPTIONAL,
    name,
    number,
    type,
    ...(extra.typeName ? { typeName: extra.typeName } : {}),
    ...(extra.oneofIndex !== undefined ? { oneofIndex: extra.oneofIndex } : {}),
    ...(extra.proto3Optional ? { proto3Optional: true } : {}),
    ...(options ? { options } : {}),
  });
}

export function makeTestMessage(
  name: string,
  field: FieldDesc[] = [],
  extra: {
    readonly nestedType?: MessageDesc[];
    readonly oneofNames?: readonly string[];
    readonly mapEntry?: boolean;
  } = {},
): MessageDesc {
  return create(DescriptorProtoSchema, {
    field,
    name,
    ...(extra.nestedType ? { nestedType: extra.nestedType } : {}),
    ...(extra.oneofNames
      ? {
          oneofDecl: extra.oneofNames.map((n) =>
            create(OneofDescriptorProtoSchema, { name: n }),
          ),
        }
      : {}),
    ...(extra.mapEntry ? { options: { mapEntry: true } } : {}),
  });
}
