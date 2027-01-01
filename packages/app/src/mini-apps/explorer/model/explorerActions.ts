import type { IconGlyph } from "../../../components/icons/iconGlyph";
import type { DiagnosticAction } from "../../../host/AppDiagnostics";

/*
 * Explorer's folder and document actions are declared once, in
 * explorerContainerActions.ts and explorerDocumentActions.ts, and both the
 * toolbar and the ⋮ / right-click menus are drawn from those declarations.
 * A declaration says what an action is; a layout says, for one kind of
 * target, which actions it offers, in menu order, and on which surface.
 */

/** The surfaces a layout can put an action on. */
export type ExplorerActionPlacement = "menu" | "menu-and-toolbar" | "toolbar";

/** Where an action sits among the toolbar's, highest priority first. */
export interface ExplorerToolbarSlot {
  /** Reserve the slot left of the lowest-priority action, as Get Info did. */
  readonly penultimate?: true;
  readonly priority: number;
}

/** An action a surface draws as a button or menu item. */
export interface ExplorerCommandDefinition<Capability extends string> {
  /** Recorded as an activity breadcrumb when the menu runs it. */
  readonly diagnosticAction?: DiagnosticAction;
  readonly icon: IconGlyph;
  readonly kind: "command";
  readonly label: string;
  /** The capability the target must have; null when it is always offered. */
  readonly requires: Capability | null;
  /** Only an action with a slot can be put on the toolbar. */
  readonly toolbar?: ExplorerToolbarSlot;
}

/** A menu-only entry with state of its own, drawn by its own component. */
export interface ExplorerMenuWidgetDefinition {
  readonly kind: "copy-identity-link" | "favorite";
}

export type ExplorerActionDefinition<Capability extends string> =
  ExplorerCommandDefinition<Capability> | ExplorerMenuWidgetDefinition;

type ToolbarReadyActionId<Definitions> = {
  [Id in keyof Definitions]: Definitions[Id] extends {
    readonly toolbar: ExplorerToolbarSlot;
  }
    ? Id
    : never;
}[keyof Definitions];

type CommandActionId<Definitions> = {
  [Id in keyof Definitions]: Definitions[Id] extends {
    readonly kind: "command";
  }
    ? Id
    : never;
}[keyof Definitions];

export type ExplorerActionLayoutEntry<Definitions> =
  | { readonly action: keyof Definitions; readonly placement: "menu" }
  | {
      readonly action: ToolbarReadyActionId<Definitions>;
      readonly placement: "menu-and-toolbar" | "toolbar";
    };

export type ExplorerActionSurface = "menu" | "toolbar";

const SURFACE_PLACEMENTS: Readonly<
  Record<ExplorerActionSurface, ReadonlyArray<ExplorerActionPlacement>>
> = {
  menu: ["menu", "menu-and-toolbar"],
  toolbar: ["menu-and-toolbar", "toolbar"],
};

interface ExplorerActionLayoutEntryShape {
  readonly action: PropertyKey;
  readonly placement: ExplorerActionPlacement;
}

/** Each kind of target's layout, keyed by kind. */
export type ExplorerActionLayouts = Readonly<
  Record<string, ReadonlyArray<ExplorerActionLayoutEntryShape>>
>;

type SurfacePlacement<Surface extends ExplorerActionSurface> =
  Surface extends "menu"
    ? "menu" | "menu-and-toolbar"
    : "menu-and-toolbar" | "toolbar";

/** The actions any of `Layouts` puts on `Surface`. */
type SurfaceActionId<
  Layouts extends ExplorerActionLayouts,
  Surface extends ExplorerActionSurface,
> = Extract<
  Layouts[keyof Layouts][number],
  { readonly placement: SurfacePlacement<Surface> }
>["action"];

/**
 * What a surface supplies for its target: the capabilities its actions
 * require and how to run each command. Derived from the layouts, so putting
 * an action on a surface fails to compile until the surface binds it.
 */
export interface ExplorerActionBindings<
  Definitions,
  Layouts extends ExplorerActionLayouts,
  Surface extends ExplorerActionSurface,
  Target,
> {
  readonly capabilities: Readonly<
    Record<
      Extract<
        Definitions[SurfaceActionId<Layouts, Surface> & keyof Definitions],
        { readonly requires: string }
      >["requires"],
      boolean
    >
  >;
  readonly run: Readonly<
    Record<
      Extract<SurfaceActionId<Layouts, Surface>, CommandActionId<Definitions>>,
      (target: Target) => void
    >
  >;
}

export interface ResolvedExplorerCommand<Target> {
  /** Whether the target has the capability the action requires. */
  readonly available: boolean;
  readonly diagnosticAction: DiagnosticAction | null;
  readonly icon: IconGlyph;
  readonly id: string;
  readonly kind: "command";
  readonly label: string;
  readonly run: (target: Target) => void;
  readonly toolbar: ExplorerToolbarSlot | null;
}

export interface ResolvedExplorerMenuWidget {
  readonly id: string;
  readonly kind: ExplorerMenuWidgetDefinition["kind"];
}

export type ResolvedExplorerAction<Target> =
  ResolvedExplorerCommand<Target> | ResolvedExplorerMenuWidget;

/**
 * One layout's actions for one surface, in layout order, with the surface's
 * capabilities and runners attached. The bindings' types guarantee a runner
 * for every command the layout puts on the surface.
 */
function resolveExplorerActions<Target>(params: {
  readonly bindings: {
    readonly capabilities: Readonly<Record<string, boolean>>;
    readonly run: Readonly<Record<string, (target: Target) => void>>;
  };
  readonly definitions: Readonly<
    Record<string, ExplorerActionDefinition<string>>
  >;
  readonly layout: ReadonlyArray<ExplorerActionLayoutEntryShape>;
  readonly surface: ExplorerActionSurface;
}): ResolvedExplorerAction<Target>[] {
  const { bindings, definitions, surface } = params;
  const placements = SURFACE_PLACEMENTS[surface];
  return params.layout
    .filter((entry) => placements.includes(entry.placement))
    .map((entry): ResolvedExplorerAction<Target> => {
      const id = String(entry.action);
      const definition = definitions[id];
      if (!definition) {
        throw new Error(`Explorer action "${id}" is not declared.`);
      }
      if (definition.kind !== "command") {
        return { id, kind: definition.kind };
      }
      const run = bindings.run[id];
      if (!run) {
        throw new Error(`Explorer action "${id}" has no ${surface} runner.`);
      }
      return {
        available:
          definition.requires === null ||
          bindings.capabilities[definition.requires] === true,
        diagnosticAction: definition.diagnosticAction ?? null,
        icon: definition.icon,
        id,
        kind: "command",
        label: definition.label,
        run,
        toolbar: definition.toolbar ?? null,
      };
    });
}

/**
 * The lookup for one catalog, which has a layout for each `Kind` of target and
 * runs its commands on a `Target`: a kind's actions on one surface, bound to
 * that surface's runners. The two types are given first, on their own, so that
 * the catalog's exact types are still inferred.
 */
export function explorerActionsFor<Kind extends string, Target>() {
  return <
    Definitions extends Readonly<
      Record<string, ExplorerActionDefinition<string>>
    >,
    Layouts extends Readonly<
      Record<Kind, ReadonlyArray<ExplorerActionLayoutEntryShape>>
    >,
  >(
    definitions: Definitions,
    layouts: Layouts,
  ) =>
    <Surface extends ExplorerActionSurface>(
      kind: Kind,
      surface: Surface,
      bindings: ExplorerActionBindings<Definitions, Layouts, Surface, Target>,
    ): ResolvedExplorerAction<Target>[] =>
      resolveExplorerActions({
        bindings,
        definitions,
        layout: layouts[kind],
        surface,
      });
}
