import { MenuItem } from "@tearleads/windowing";
import { CopyIdentityLinkMenuItem } from "../../../components/identity/CopyIdentityLinkMenuItem";
import { DiagnosticMenuItem } from "../../../components/shared/DiagnosticMenuItem";
import type { FavoriteTarget } from "../../../stores/favorites/FavoritesProvider";
import type { ResolvedExplorerAction } from "../model/explorerActions";
import { ExplorerFavoriteMenuItem } from "./ExplorerFavoriteMenuItem";

/**
 * A layout's menu actions as menu items, in layout order. An action the
 * target cannot perform is left out: if you can't do it, you can't see it.
 */
export function ExplorerActionMenuItems<Target>(params: {
  readonly actions: ReadonlyArray<ResolvedExplorerAction<Target>>;
  readonly closeContextMenu: () => void;
  readonly favoriteTarget: FavoriteTarget;
  /** The contact's user, whose identity link the menu can copy. */
  readonly identityLinkUserId?: string | null | undefined;
  readonly target: Target;
}) {
  const { closeContextMenu, target } = params;
  return params.actions.map((action) => {
    if (action.kind !== "command") {
      return action.kind === "favorite" ? (
        <ExplorerFavoriteMenuItem
          closeContextMenu={closeContextMenu}
          key={action.id}
          target={params.favoriteTarget}
        />
      ) : (
        <CopyIdentityLinkMenuItem
          key={action.id}
          onSelect={closeContextMenu}
          userId={params.identityLinkUserId ?? null}
        />
      );
    }
    if (!action.available) {
      return null;
    }
    const onClick = () => {
      closeContextMenu();
      action.run(target);
    };
    return action.diagnosticAction ? (
      <DiagnosticMenuItem
        diagnosticAction={action.diagnosticAction}
        icon={action.icon}
        key={action.id}
        label={action.label}
        onClick={onClick}
      />
    ) : (
      <MenuItem
        icon={action.icon}
        key={action.id}
        label={action.label}
        onClick={onClick}
      />
    );
  });
}
