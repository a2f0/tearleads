import {
  type ChangeEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

const JSON_TEXT_COMMIT_DEBOUNCE_MS = 250;

export function useDebouncedJsonText(params: {
  controlsDisabled: boolean;
  isEditing: boolean;
  onChangeText: (value: string) => void;
  text: string;
}) {
  const { controlsDisabled, isEditing, onChangeText, text } = params;
  const [draftText, setDraftText] = useState(text);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestDraftRef = useRef(text);
  const committedTextRef = useRef(text);
  const onChangeTextRef = useRef(onChangeText);
  const canCommitRef = useRef(!controlsDisabled);

  onChangeTextRef.current = onChangeText;
  canCommitRef.current = !controlsDisabled;

  const clearPendingCommit = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const commitDraft = useCallback(
    (value: string) => {
      clearPendingCommit();
      if (!canCommitRef.current || value === committedTextRef.current) {
        return;
      }

      committedTextRef.current = value;
      onChangeTextRef.current(value);
    },
    [clearPendingCommit],
  );

  const handleChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      const nextText = event.currentTarget.value;
      latestDraftRef.current = nextText;
      setDraftText(nextText);
      clearPendingCommit();
      timeoutRef.current = setTimeout(() => {
        commitDraft(nextText);
      }, JSON_TEXT_COMMIT_DEBOUNCE_MS);
    },
    [clearPendingCommit, commitDraft],
  );

  const handleBlur = useCallback(() => {
    commitDraft(latestDraftRef.current);
  }, [commitDraft]);

  useEffect(() => {
    if (!isEditing) {
      commitDraft(latestDraftRef.current);
    }
  }, [commitDraft, isEditing]);

  useEffect(() => {
    if (text === committedTextRef.current) {
      return;
    }

    clearPendingCommit();
    committedTextRef.current = text;
    latestDraftRef.current = text;
    setDraftText(text);
  }, [clearPendingCommit, text]);

  useEffect(
    () => () => {
      clearPendingCommit();
      if (
        canCommitRef.current &&
        latestDraftRef.current !== committedTextRef.current
      ) {
        onChangeTextRef.current(latestDraftRef.current);
      }
    },
    [clearPendingCommit],
  );

  return { draftText, handleBlur, handleChange };
}
