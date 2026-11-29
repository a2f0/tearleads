import { getContainerIcon } from "./containerIcons";

// Renders a container's glyph from its stored icon id. This is a pure,
// synchronous mapping (see getContainerIcon) — it reads only the icon string
// already carried on a ContainerNode and never triggers a fetch.
export function ContainerIcon(params: {
  className?: string;
  icon: string | null | undefined;
  isOpen?: boolean;
}) {
  const resolved = getContainerIcon({
    icon: params.icon,
    isOpen: params.isOpen ?? false,
  });
  const Glyph = resolved.Component;

  return (
    <Glyph
      aria-hidden="true"
      className={params.className}
      data-container-icon={resolved.containerIcon ?? undefined}
      data-icon={resolved.name}
      focusable="false"
      size={16}
      weight="regular"
    />
  );
}
