import { TextInput, type TextInputProps } from "@mantine/core";
import { useDebouncedCallback } from "@mantine/hooks";
import { useState } from "react";

/** What is typed in a search box whose search is kept in the address. */
export interface SearchDraft {
  typed: string;
  type: (text: string) => void;
  /** For an action that sets the search itself: drops the draft and any search about to be sent. */
  replace: (text: string) => void;
}

/**
 * The draft of a search kept in the address (`value`): what is typed is sent
 * after a pause; a change of the address from elsewhere (a link, the Go to
 * box) shows in the box and drops what was about to be sent.
 */
export function useSearchDraft(value: string, onSearch: (text: string) => void): SearchDraft {
  const [typed, setTyped] = useState(value);
  const [shown, setShown] = useState(value);
  const send = useDebouncedCallback((text: string) => onSearch(text.trim()), 300);
  if (value !== shown) {
    // Set while rendering, so the box never shows the old text. The box's own
    // search arrives here too: then it already shows it (perhaps with a space
    // still being typed), and is left alone.
    setShown(value);
    if (value !== typed.trim()) {
      send.cancel();
      setTyped(value);
    }
  }
  return {
    typed,
    type: (text) => {
      setTyped(text);
      send(text);
    },
    replace: (text) => {
      send.cancel();
      setTyped(text);
    },
  };
}

export function SearchBox({ draft, ...props }: { draft: SearchDraft } & Omit<TextInputProps, "value" | "onChange">) {
  return <TextInput {...props} value={draft.typed} onChange={(e) => draft.type(e.currentTarget.value)} />;
}
