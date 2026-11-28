import type { RootIdentity } from "@tearleads/client-sdk";
import {
  type KeyboardRovingItemProps,
  useKeyboardListNavigation,
} from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppTable,
  MiniAppTableActionButton,
  MiniAppTableCell,
  type MiniAppTableColumn,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
  MiniAppTableText,
} from "../../../components/mini-app/MiniAppTable";
import { compactRootIdentifier, formatRootTimestamp } from "./rootDisplay";

const IDENTITY_COLUMNS: ReadonlyArray<MiniAppTableColumn> = [
  { header: "Signing Key", id: "signing-key" },
  { header: "User ID", id: "user-id" },
  { header: "Registered", id: "registered", width: "10rem" },
  { header: "Last Active", id: "last-active", width: "10rem" },
  { header: "Root", id: "root", width: "4rem" },
];

function IdentityRow({
  identity,
  keyboardProps,
  onSelect,
}: {
  identity: RootIdentity;
  keyboardProps: KeyboardRovingItemProps;
  onSelect: (userId: string) => void;
}) {
  return (
    <MiniAppTableRow interactive onActivate={() => onSelect(identity.userId)}>
      <MiniAppTableCell>
        <MiniAppTableActionButton
          {...keyboardProps}
          aria-label={`Open identity ${identity.signingKeyFingerprint}`}
          onClick={() => onSelect(identity.userId)}
          title={identity.signingKeyFingerprint}
        >
          {compactRootIdentifier(identity.signingKeyFingerprint)}
        </MiniAppTableActionButton>
      </MiniAppTableCell>
      <MiniAppTableCell>
        <MiniAppTableText title={identity.userId}>
          {compactRootIdentifier(identity.userId)}
        </MiniAppTableText>
      </MiniAppTableCell>
      <MiniAppTableCell>
        <MiniAppTableText truncate={false}>
          {formatRootTimestamp(identity.createdAt)}
        </MiniAppTableText>
      </MiniAppTableCell>
      <MiniAppTableCell>
        <MiniAppTableText truncate={false}>
          {formatRootTimestamp(identity.lastActiveAt)}
        </MiniAppTableText>
      </MiniAppTableCell>
      <MiniAppTableCell>
        <MiniAppTableText muted={!identity.isRoot}>
          {identity.isRoot ? "Yes" : "No"}
        </MiniAppTableText>
      </MiniAppTableCell>
    </MiniAppTableRow>
  );
}

export function IdentitiesTable({
  identities,
  loading,
  onSelect,
}: {
  identities: ReadonlyArray<RootIdentity>;
  loading: boolean;
  onSelect: (userId: string) => void;
}) {
  const keyboard = useKeyboardListNavigation({
    getItemKey: (identity) => identity.userId,
    items: identities,
    primary: true,
  });

  return (
    <MiniAppTableFrame className="mini-app-table-frame--bleed mini-app-table-frame--edges">
      <MiniAppTable
        {...keyboard.containerProps}
        aria-label="Identities"
        columns={IDENTITY_COLUMNS}
        ref={keyboard.setContainerNode}
      >
        {identities.length === 0 ? (
          <MiniAppTableEmptyRow colSpan={IDENTITY_COLUMNS.length}>
            {loading ? "Loading identities..." : "No identities found."}
          </MiniAppTableEmptyRow>
        ) : (
          identities.map((identity, index) => (
            <IdentityRow
              identity={identity}
              key={identity.userId}
              keyboardProps={keyboard.getItemProps({
                index,
                key: identity.userId,
                onActivate: () => onSelect(identity.userId),
              })}
              onSelect={onSelect}
            />
          ))
        )}
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}
