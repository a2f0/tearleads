import type { RootIdentity } from "@tearleads/client-sdk";
import {
  type KeyboardRovingItemProps,
  useKeyboardListNavigation,
} from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppColumnSetCells,
  MiniAppTable,
  MiniAppTableActionButton,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
  MiniAppTableText,
  useMiniAppColumnSet,
} from "../../../components/mini-app/MiniAppTable";
import {
  ROOT_IDENTITY_COLUMNS,
  type RootIdentityColumnId,
} from "../tables/rootTableColumns";
import { ROOT_TABLE_FRAME_CLASS_NAME } from "../tables/rootTableFrame";
import { compactRootIdentifier, formatRootTimestamp } from "./rootDisplay";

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
            <MiniAppTableActionButton
              {...keyboardProps}
              aria-label={`Open identity ${identity.signingKeyFingerprint}`}
              onClick={() => onSelect(identity.userId)}
              title={identity.signingKeyFingerprint}
            >
              {compactRootIdentifier(identity.signingKeyFingerprint)}
            </MiniAppTableActionButton>
          ),
          "user-id": (
            <MiniAppTableText title={identity.userId}>
              {compactRootIdentifier(identity.userId)}
            </MiniAppTableText>
          ),
          registered: (
            <MiniAppTableText truncate={false}>
              {formatRootTimestamp(identity.createdAt)}
            </MiniAppTableText>
          ),
          "last-active": (
            <MiniAppTableText truncate={false}>
              {formatRootTimestamp(identity.lastActiveAt)}
            </MiniAppTableText>
          ),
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
    <MiniAppTableFrame className={ROOT_TABLE_FRAME_CLASS_NAME.list}>
      <MiniAppTable
        {...keyboard.containerProps}
        aria-label="Identities"
        columns={columns}
        ref={keyboard.setContainerNode}
      >
        {identities.length === 0 ? (
          <MiniAppTableEmptyRow colSpan={columns.length}>
            {loading ? "Loading identities..." : "No identities found."}
          </MiniAppTableEmptyRow>
        ) : (
          identities.map((identity, index) => (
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
          ))
        )}
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}
