import { useWindowTitleBarAction } from "@tearleads/windowing";
import type {
  ExplorerToolbarSlot,
  ResolvedExplorerAction,
  ResolvedExplorerCommand,
} from "../model/explorerActions";

/**
 * Registers a layout's toolbar actions in the current window's toolbar, which
 * the windowed and routed shells both draw. Unregisters each as it leaves.
 */
export function ExplorerActionToolbar<Target>(params: {
  readonly actions: ReadonlyArray<ResolvedExplorerAction<Target>>;
  /** Greys every action, such as while Explorer is not ready. */
  readonly disabled: boolean;
  /**
   * Leave out, rather than grey, an action the target cannot perform. System
   * folders hide theirs; ordinary folders keep theirs greyed while
   * permissions load so the toolbar does not pop in.
   */
  readonly hideUnavailable: boolean;
  /** Prefixes each action's toolbar id. */
  readonly idPrefix: string;
  /** Null while the target is still resolving: every action greys. */
  readonly target: Target | null;
}) {
  return params.actions.map((action) =>
    action.kind === "command" &&
    action.toolbar &&
    (action.available || !params.hideUnavailable) ? (
      <ExplorerToolbarActionRegistration
        action={action}
        disabled={params.disabled}
        id={`${params.idPrefix}-${action.id}`}
        key={action.id}
        slot={action.toolbar}
        target={params.target}
      />
    ) : null,
  );
}

function ExplorerToolbarActionRegistration<Target>(params: {
  readonly action: ResolvedExplorerCommand<Target>;
  readonly disabled: boolean;
  readonly id: string;
  readonly slot: ExplorerToolbarSlot;
  readonly target: Target | null;
}) {
  const { action, slot, target } = params;
  const Icon = action.icon;
  // The registry compares icon elements by type and props, so a fresh element
  // each render does not re-register the action.
  useWindowTitleBarAction({
    disabled: params.disabled || !action.available || target === null,
    icon: <Icon aria-hidden size={18} />,
    id: params.id,
    label: action.label,
    onClick: () => {
      if (target !== null) {
        action.run(target);
      }
    },
    ...(slot.penultimate ? { placement: "penultimate" } : {}),
    priority: slot.priority,
  });
  return null;
}
