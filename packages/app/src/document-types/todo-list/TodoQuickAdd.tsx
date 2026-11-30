import { type FormEvent, type KeyboardEvent, useRef, useState } from "react";
import { PlusIcon } from "../../components/icons/themedIcons";
import {
  MiniAppButton,
  MiniAppInput,
} from "../../components/mini-app/MiniAppLayout";

/**
 * A one-line "add an item" form. The field clears as the item is submitted,
 * before the store write lands, so a second Enter cannot add it twice, and
 * focus returns to the input so clicking Add never strands focus on a
 * newly-disabled submit button. When `onAdd` reports the add failed, the text
 * comes back unless the field has been typed in since.
 */
export function TodoQuickAdd(params: {
  disabled: boolean;
  label: string;
  submitLabel: string;
  onAdd: (text: string) => Promise<boolean>;
  placeholder: string;
}) {
  const { disabled, label, onAdd, placeholder, submitLabel } = params;
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const trimmed = text.trim();

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || trimmed.length === 0) return;
    setText("");
    inputRef.current?.focus();
    void onAdd(trimmed).then((added) => {
      if (!added) setText((current) => (current === "" ? trimmed : current));
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape" && text.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      setText("");
    }
  };

  return (
    <form className="todo-quick-add" onSubmit={handleSubmit}>
      <MiniAppInput
        ref={inputRef}
        aria-label={label}
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        value={text}
      />
      <MiniAppButton
        aria-label={submitLabel}
        disabled={disabled || trimmed.length === 0}
        type="submit"
        withIcon
      >
        <PlusIcon aria-hidden size={16} />
        Add
      </MiniAppButton>
    </form>
  );
}
