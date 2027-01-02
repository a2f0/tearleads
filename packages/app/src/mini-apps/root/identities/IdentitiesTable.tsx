import type { RootIdentity } from "@tearleads/client-sdk";
import {
  type KeyboardRovingItemProps,
  useKeyboardListNavigation,
} from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppColumnSetCells,
  MiniAppTableRow,
  MiniAppTableText,
  useMiniAppColumnSet,
} from "../../../components/mini-app/MiniAppTable";
import {
  RootIdentityLink,
  RootTable,
  RootTimestamp,
} from "../tables/RootTable";
import {
  ROOT_IDENTITY_COLUMNS,
  type RootIdentityColumnId,
} from "../tables/rootTableColumns";
import { compactRootIdentifier } from "./rootDisplay";

function IdentityRow({
  columnIds,
  identity,
  keyboardProps,
  onSelect,
}: {
  columnIds: ReadonlyArray<RootIdentityColumnId>;
  identity: RootIdentity;
  keyboardProps: KeyboardRovingItemProps;
  onSelect: (userId: string) => void;
}) {
  return (
    <MiniAppTableRow interactive onActivate={() => onSelect(identity.userId)}>
      <MiniAppColumnSetCells
        cells={{
          "signing-key": (
            <RootIdentityLink
              identity={identity}
              keyboardProps={keyboardProps}
              onSelect={onSelect}
            />
          ),
          "user-id": (
            <MiniAppTableText title={identity.userId}>
              {compactRootIdentifier(identity.userId)}
            </MiniAppTableText>
          ),
          registered: <RootTimestamp value={identity.createdAt} />,
          "last-active": <RootTimestamp value={identity.lastActiveAt} />,
          root: (
            <MiniAppTableText muted={!identity.isRoot}>
              {identity.isRoot ? "Yes" : "No"}
            </MiniAppTableText>
          ),
        }}
        columnIds={columnIds}
      />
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
  const { columns, visibleColumnIds } = useMiniAppColumnSet(
    ROOT_IDENTITY_COLUMNS,
  );

  return (
    <RootTable
      columns={columns}
      empty={loading ? "Loading identities..." : "No identities found."}
      frame="list"
      keyboard={keyboard}
      label="Identities"
    >
      {identities.map((identity, index) => (
        <IdentityRow
          columnIds={visibleColumnIds}
          identity={identity}
          key={identity.userId}
          keyboardProps={keyboard.getItemProps({
            index,
            key: identity.userId,
            onActivate: () => onSelect(identity.userId),
          })}
          onSelect={onSelect}
        />
      ))}
    </RootTable>
  );
}
