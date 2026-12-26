import {
  invariantFlagControlMap,
  type NegativeControl,
} from "./protocolNegativeControlTypes";

export const TRASH_PURGE_PLACEMENT_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  invariantFlagControlMap(
    "formal/tla/local-trust/TrashPurgePlacement.tla",
    "formal/tla/local-trust/TrashPurgePlacement.cfg",
    {
      "trash-purge-unbinds-menu-folder": [
        "BindMenuFolder",
        "PurgeOnlyFromMenuTrash",
        "Reading hydrated SQLite links instead of the menu's folder purges a note that moved out of the folder where Delete forever was opened (#4105).",
      ],
      "trash-purge-unbinds-menu-trash": [
        "BindMenuTrash",
        "PurgeOnlyFromMenuTrash",
        "Reading hydrated enclosing_trash instead of the menu's Trash purges a note after its enclosing subfolder was restored out of Trash (#4105).",
      ],
      "trash-purge-skips-head-placement": [
        "CheckSignedHeadPlacement",
        "PurgeOnlyFromMenuTrash",
        "Skipping the verified signed-head placement check signs a purge for a note already restored to a live folder.",
      ],
      "trash-purge-skips-pre-submit-shown-recheck": [
        "RecheckShownBeforeSubmit",
        "HiddenOrMovedKept",
        "Skipping the pre-submit of_document_at recheck purges a note hidden by a listing tombstone or moved locally while the head was fetched.",
      ],
      "trash-purge-skips-server-exact-head": [
        "ServerChecksExactHead",
        "PurgeOnlyFromMenuTrash",
        "Skipping exact document and container-path head verification at commit lets a concurrent restore lose to an in-flight purge.",
      ],
      "trash-purge-allows-multi-linked": [
        "RequireSoleContainer",
        "PurgeOnlyFromMenuTrash",
        "Allowing purge when the document is also linked in a live folder destroys a note still needed outside Trash.",
      ],
      "trash-purge-over-strict-refusal": [
        "RefuseAllPurges",
        "HonestQuiescentPurgeSucceeds",
        "Refusing every purge satisfies safety vacuously; HonestQuiescentPurgeSucceeds must reject an over-strict rule.",
        "TRUE",
      ],
    },
  );
