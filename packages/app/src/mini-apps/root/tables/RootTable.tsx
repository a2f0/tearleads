import type { ReactNode } from "react";
import type {
  KeyboardRovingItemProps,
  useKeyboardListNavigation,
} from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppButton,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppTable,
  MiniAppTableActionButton,
  type MiniAppTableColumn,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableText,
} from "../../../components/mini-app/MiniAppTable";
import {
  compactRootIdentifier,
  formatRootTimestamp,
} from "../identities/rootDisplay";
import { ROOT_TABLE_FRAME_CLASS_NAME } from "./rootTableFrame";

/** A table of Root's, with a line that says why when it has no rows. */
export function RootTable({
  children,
  columns,
  empty,
  frame,
  keyboard,
  label,
}: {
  children: ReadonlyArray<ReactNode>;
  columns: ReadonlyArray<MiniAppTableColumn>;
  empty: string;
  frame: keyof typeof ROOT_TABLE_FRAME_CLASS_NAME;
  /** Set where the arrow keys move between the rows. */
  keyboard?: Pick<
    ReturnType<typeof useKeyboardListNavigation>,
    "containerProps" | "setContainerNode"
  >;
  label: string;
}) {
  return (
    <MiniAppTableFrame className={ROOT_TABLE_FRAME_CLASS_NAME[frame]}>
      <MiniAppTable
        {...keyboard?.containerProps}
        aria-label={label}
        columns={columns}
        ref={keyboard?.setContainerNode}
      >
        {children.length === 0 ? (
          <MiniAppTableEmptyRow colSpan={columns.length}>
            {empty}
          </MiniAppTableEmptyRow>
        ) : (
          children
        )}
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}

/** Asks for a listing's next page, for as long as there is one. */
export function RootLoadMore({
  label = "Load more",
  page: { loading, loadMore, nextCursor },
}: {
  label?: string;
  page: {
    readonly loading: boolean;
    readonly loadMore: () => void;
    readonly nextCursor: string | null;
  };
}) {
  return (
    nextCursor !== null && (
      <MiniAppToolbar>
        <MiniAppButton disabled={loading} onClick={loadMore}>
          {label}
        </MiniAppButton>
      </MiniAppToolbar>
    )
  );
}

/** A date and time, in full; `missing` stands in for one that never came. */
export function RootTimestamp({
  missing,
  value,
}: {
  missing?: string;
  value: string | null | undefined;
}) {
  return (
    <MiniAppTableText truncate={false}>
      {formatRootTimestamp(value, missing)}
    </MiniAppTableText>
  );
}

/** An identity by its signing key, which opens it. */
export function RootIdentityLink({
  identity,
  keyboardProps,
  onSelect,
}: {
  identity: { readonly signingKeyFingerprint: string; readonly userId: string };
  keyboardProps: KeyboardRovingItemProps;
  onSelect: (userId: string) => void;
}) {
  return (
    <MiniAppTableActionButton
      {...keyboardProps}
      aria-label={`Open identity ${identity.signingKeyFingerprint}`}
      onClick={() => onSelect(identity.userId)}
      title={identity.signingKeyFingerprint}
    >
      {compactRootIdentifier(identity.signingKeyFingerprint)}
    </MiniAppTableActionButton>
  );
}
