import type {
  CalendarEventDraft,
  CalendarEventRecord,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import { type Dispatch, useCallback, useEffect, useRef, useState } from "react";
import type { useCalendarDocument } from "../../../document-types/calendar/useCalendarDocument";
import type { CalendarModalEvent } from "../model/calendarModalMachine";
import {
  INITIAL_OCCURRENCE_OVERRIDE_STATE,
  type OccurrenceOverrideLifecycleEvent,
  type OccurrenceOverrideLifecycleState,
  transitionOccurrenceOverrideLifecycle,
} from "./calendarOccurrenceOverrideMachine";

const CLEANUP_ERROR_MESSAGE =
  "Could not discard the unsaved override copy. Retry saving or try again.";

function useOccurrenceOverrideState(
  removeEvent: (id: string) => Promise<boolean>,
) {
  const [lifecycle, setLifecycle] = useState<OccurrenceOverrideLifecycleState>(
    INITIAL_OCCURRENCE_OVERRIDE_STATE,
  );
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const lifecycleRef = useRef(lifecycle);
  const mountedRef = useRef(true);
  const removeEventRef = useRef(removeEvent);
  removeEventRef.current = removeEvent;

  const dispatchLifecycle = useCallback(
    (event: OccurrenceOverrideLifecycleEvent) => {
      const next = transitionOccurrenceOverrideLifecycle(
        lifecycleRef.current,
        event,
      );
      lifecycleRef.current = next;
      if (mountedRef.current) setLifecycle(next);
      return next;
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Only remove a settled dangling row on unmount; an in-flight save
      // owns its row until its promise settles so retries cannot lose data.
      if (lifecycleRef.current.status === "dangling") {
        void removeEventRef.current(lifecycleRef.current.rowId);
      }
    };
  }, []);

  const discardDanglingOverride = useCallback(async () => {
    if (lifecycleRef.current.status === "none") return true;
    if (lifecycleRef.current.status !== "dangling") return false;
    const rowId = lifecycleRef.current.rowId;
    setCleanupError(null);
    dispatchLifecycle({ type: "begin-cleanup" });
    const removed = await removeEventRef.current(rowId);
    dispatchLifecycle({
      type: removed ? "cleanup-succeeded" : "cleanup-failed",
    });
    if (!removed && mountedRef.current) {
      setCleanupError(CLEANUP_ERROR_MESSAGE);
    }
    return removed;
  }, [dispatchLifecycle]);

  return {
    cleanupError,
    discardDanglingOverride,
    dispatchLifecycle,
    isCleaning: lifecycle.status === "cleaning",
    lifecycleRef,
    mountedRef,
    removeEventRef,
    setCleanupError,
  };
}

interface EditEventMutationHandlersParams {
  readonly calendar: ReturnType<typeof useCalendarDocument>;
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly event: CalendarEventRecord;
  readonly isRecurringOverrideMode: boolean;
  readonly nextModalOpId: () => number;
  readonly occurrenceDate: string;
}

export function useEditEventMutationHandlers({
  calendar,
  dispatchModal,
  event,
  isRecurringOverrideMode,
  nextModalOpId,
  occurrenceDate,
}: EditEventMutationHandlersParams) {
  const {
    cleanupError,
    discardDanglingOverride,
    dispatchLifecycle,
    isCleaning,
    lifecycleRef,
    mountedRef,
    removeEventRef,
    setCleanupError,
  } = useOccurrenceOverrideState(calendar.removeEvent);

  const submitSingleOccurrenceOverride = async (
    opId: number,
    draft: CalendarEventDraft,
  ) => {
    const existingOverrideRowId =
      lifecycleRef.current.status === "dangling"
        ? lifecycleRef.current.rowId
        : null;
    dispatchLifecycle({ opId, type: "begin-save" });
    const result = await calendar.overrideEventOccurrence({
      existingOverrideRowId,
      occurrenceDate,
      overrideDraft: draft,
      seriesId: event.id,
    });
    if (result.ok) {
      dispatchLifecycle({ opId, type: "save-succeeded" });
      return true;
    }
    dispatchLifecycle({
      opId,
      rowId: result.overrideRowId,
      type: "save-failed",
    });
    if (!mountedRef.current && result.overrideRowId !== null) {
      void removeEventRef.current(result.overrideRowId);
    }
    return false;
  };

  const handleSubmit = async (
    draft: CalendarEventDraft,
    baseline: CalendarEventDraft,
  ) => {
    if (lifecycleRef.current.status === "cleaning") return false;
    setCleanupError(null);
    const opId = nextModalOpId();
    dispatchModal({ opId, type: "begin-save" });
    const saved = isRecurringOverrideMode
      ? await submitSingleOccurrenceOverride(opId, draft)
      : await calendar.updateEvent(event.id, baseline, draft);
    dispatchModal({ opId, type: saved ? "save-succeeded" : "save-failed" });
    return saved;
  };

  const runDelete = async (action: () => Promise<boolean>) => {
    const cleaned = await discardDanglingOverride();
    if (!cleaned) return false;
    const opId = nextModalOpId();
    dispatchModal({ opId, type: "begin-delete" });
    const removed = await action();
    dispatchModal({
      opId,
      type: removed ? "delete-succeeded" : "delete-failed",
    });
    return removed;
  };

  const requestGuardedAction = useCallback(
    (action: () => void) => {
      void discardDanglingOverride().then((cleaned) => {
        if (cleaned && mountedRef.current) action();
      });
    },
    [discardDanglingOverride, mountedRef],
  );

  return {
    cleanupError,
    discardDanglingOverride,
    handleSubmit,
    isCleaning,
    requestGuardedAction,
    runDelete,
  };
}
