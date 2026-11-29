import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { type FormEvent, useState } from "react";
import {
  MiniAppButton,
  MiniAppInput,
} from "../../components/mini-app/MiniAppLayout";

/**
 * A one-line "add an item" form. The field clears as the item is submitted,
 * before the store write lands, so a second Enter cannot add it twice. When
 * `onAdd` reports the add failed, the text comes back unless the field has
 * been typed in since.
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
  const trimmed = text.trim();

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || trimmed.length === 0) return;
    setText("");
    void onAdd(trimmed).then((added) => {
      if (!added) setText((current) => (current === "" ? trimmed : current));
    });
  };

  return (
    <form className="todo-quick-add" onSubmit={handleSubmit}>
      <MiniAppInput
        aria-label={label}
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => setText(event.target.value)}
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
