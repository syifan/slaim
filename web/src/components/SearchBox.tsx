import { TextInput, type TextInputProps } from "@mantine/core";
import { useDebouncedCallback } from "@mantine/hooks";
import { useState } from "react";

/**
 * A search box for a filter kept in the address: what is typed is sent after
 * a pause, and a change of the address from elsewhere (a link, the Go to box)
 * shows in the box and drops what was about to be sent.
 */
export function SearchBox({ value, onSearch, ...props }: { value: string; onSearch: (text: string) => void } & Omit<TextInputProps, "value" | "onChange">) {
  const [typed, setTyped] = useState(value);
  const [shown, setShown] = useState(value);
  const search = useDebouncedCallback((text: string) => onSearch(text.trim()), 300);
  if (value !== shown) {
    // Set while rendering, so the box never shows the old text. The box's own
    // search arrives here too: then it already shows it (perhaps with a space
    // still being typed), and is left alone.
    setShown(value);
    if (value !== typed.trim()) {
      search.cancel();
      setTyped(value);
    }
  }
  return (
    <TextInput
      {...props}
      value={typed}
      onChange={(e) => {
        setTyped(e.currentTarget.value);
        search(e.currentTarget.value);
      }}
    />
  );
}
