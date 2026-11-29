import { AddressBookIcon } from "@phosphor-icons/react/dist/csr/AddressBook";
import { FolderIcon } from "@phosphor-icons/react/dist/csr/Folder";
import { FolderOpenIcon } from "@phosphor-icons/react/dist/csr/FolderOpen";
import { ImagesIcon } from "@phosphor-icons/react/dist/csr/Images";
import { PlaylistIcon } from "@phosphor-icons/react/dist/csr/Playlist";
import { TrashIcon } from "@phosphor-icons/react/dist/csr/Trash";
import {
  type BundledIconComponent,
  getBundledIconComponent,
  normalizeBundledIconSlug,
} from "../../../components/icons/bundledIcons";

export const DEFAULT_CONTAINER_ICON_SLUG = "folder";

const BUILTIN_CONTAINER_ICONS = new Map<string, BundledIconComponent>([
  ["address-book", AddressBookIcon],
  ["album", ImagesIcon],
  ["contacts", AddressBookIcon],
  ["images", ImagesIcon],
  ["playlist", PlaylistIcon],
  ["trash", TrashIcon],
]);

export interface ResolvedContainerIcon {
  readonly Component: BundledIconComponent;
  readonly containerIcon: string;
  readonly name: string;
}

// Map a stored container icon value to the canonical bundled slug shown in the
// picker. Legacy aliases ("album", "contacts") map to their underlying Phosphor
// glyphs; unset or unrecognized icons fall back to the default folder.
export function toSelectableContainerIconSlug(
  icon: string | null | undefined,
): string {
  const normalized = icon?.trim().toLowerCase() ?? "";
  if (normalized === "album") {
    return "images";
  }
  if (normalized === "contacts") {
    return "address-book";
  }
  return normalizeBundledIconSlug(normalized) ?? DEFAULT_CONTAINER_ICON_SLUG;
}

// Convert a picked slug into the value persisted in container metadata. The
// default folder is stored as null (unset) so we never persist a type's default
// icon and avoid redundant metadata writes when nothing effectively changed.
export function toStoredContainerIcon(
  slug: string | null | undefined,
): string | null {
  const normalized = normalizeBundledIconSlug(slug);
  if (!normalized || normalized === DEFAULT_CONTAINER_ICON_SLUG) {
    return null;
  }
  return normalized;
}

export function getContainerIcon(params: {
  icon: string | null | undefined;
  isOpen: boolean;
}): ResolvedContainerIcon {
  const containerIcon = params.icon?.trim().toLowerCase() || "folder";

  const builtin = BUILTIN_CONTAINER_ICONS.get(containerIcon);
  if (builtin) {
    return {
      Component: builtin,
      containerIcon,
      name: containerIcon,
    };
  }

  if (containerIcon !== DEFAULT_CONTAINER_ICON_SLUG) {
    const BundledComponent = getBundledIconComponent(containerIcon, FolderIcon);
    if (BundledComponent) {
      return {
        Component: BundledComponent,
        containerIcon,
        name: containerIcon,
      };
    }
  }

  return {
    Component: params.isOpen ? FolderOpenIcon : FolderIcon,
    containerIcon,
    name: params.isOpen ? "folder-open" : "folder",
  };
}
