import {
  type ContextMenuState,
  Menu,
  MenuItem,
  type MenuPosition,
  useContextMenuState,
} from "@tearleads/windowing";
import type { MouseEvent, ReactNode } from "react";
import {
  EyeIcon,
  FolderOpenIcon,
  PencilSimpleIcon,
  TrashIcon,
} from "../../../components/icons/themedIcons";

const GRANT_ROW_MENU_OPEN_LABEL = "Open";

interface GrantRowMenuActions<Grant> {
  /**
   * Omit on surfaces that cannot edit access levels; when `canChange` returns
   * false for a row (e.g. inherited or built-in grants), the item is omitted.
   */
  changePermission?:
    | {
        canChange: (grant: Grant) => boolean;
        label: string;
        onChange: (grant: Grant) => void;
      }
    | undefined;
  /** `position` is where the menu opened, for callers that place a window. */
  onOpen: (grant: Grant, position: MenuPosition) => void;
  /**
   * Omit on surfaces that are already looking at the folder (such as Explorer's
   * Get Info sharing list). `canOpen` false keeps the item visible but disabled.
   */
  openFolder?:
    | {
        canOpen?: ((grant: Grant) => boolean) | undefined;
        label: string;
        onOpen: (grant: Grant, position: MenuPosition) => void;
      }
    | undefined;
  /**
   * Omit on surfaces that cannot revoke; the item is then left out.
   * `canRevoke` false keeps the item visible but disabled. `label` comes from
   * the surface that owns revoking, so the menu item reads the same as that
   * surface's other Revoke controls.
   */
  revoke?:
    | {
        canRevoke: (grant: Grant) => boolean;
        label: string;
        onRevoke: (grant: Grant) => void;
      }
    | undefined;
}

function GrantRowMenu<Grant>({
  actions,
  closeMenu,
  menu,
}: {
  actions: GrantRowMenuActions<Grant>;
  closeMenu: () => void;
  menu: ContextMenuState<Grant>;
}) {
  const { id: grant, position } = menu;
  const { changePermission, openFolder, revoke } = actions;

  return (
    <Menu direction="down" onClose={closeMenu} position={position}>
      <MenuItem
        icon={EyeIcon}
        label={GRANT_ROW_MENU_OPEN_LABEL}
        onClick={() => {
          closeMenu();
          actions.onOpen(grant, position);
        }}
      />
      {openFolder ? (
        <MenuItem
          disabled={openFolder.canOpen ? !openFolder.canOpen(grant) : false}
          icon={FolderOpenIcon}
          label={openFolder.label}
          onClick={() => {
            closeMenu();
            openFolder.onOpen(grant, position);
          }}
        />
      ) : null}
      {changePermission?.canChange(grant) ? (
        <MenuItem
          icon={PencilSimpleIcon}
          label={changePermission.label}
          onClick={() => {
            closeMenu();
            changePermission.onChange(grant);
          }}
        />
      ) : null}
      {revoke ? (
        <MenuItem
          disabled={!revoke.canRevoke(grant)}
          icon={TrashIcon}
          label={revoke.label}
          onClick={() => {
            closeMenu();
            revoke.onRevoke(grant);
          }}
        />
      ) : null}
    </Menu>
  );
}

/**
 * The grant row overflow menu (Open, plus Open folder, Change Permission, and
 * Revoke where the surface supports them) shared by Org Manager's grant tables
 * and Explorer's Get Info sharing list, so a row kebab and a right-click /
 * long-press open the same actions. Returns the handler to wire into each row
 * plus the menu node to render once beside the list.
 */
export function useGrantRowMenu<Grant>(actions: GrantRowMenuActions<Grant>): {
  grantRowMenu: ReactNode;
  openGrantRowMenu: (event: MouseEvent<HTMLElement>, grant: Grant) => void;
} {
  const { closeContextMenu, contextMenu, openContextMenu } =
    useContextMenuState<Grant>();

  return {
    grantRowMenu: contextMenu ? (
      <GrantRowMenu
        actions={actions}
        closeMenu={closeContextMenu}
        menu={contextMenu}
      />
    ) : null,
    openGrantRowMenu: openContextMenu,
  };
}
