import { Button, Modal, Stack, Text, Textarea } from "@mantine/core";
import { useState } from "react";
import { ApiError, api } from "../api/client.ts";
import { useAction } from "../api/hooks.ts";
import { Notice } from "./bits.tsx";

interface NoteEditorProps {
  title: string;
  /** What the note is for, above the field. */
  intro: string;
  /** The note as the page shows it now. */
  note: string;
  /** Where it is saved with `PUT {note, expected}`. */
  path: string;
  success: string;
  invalidates: string[];
  placeholder: string;
  maxLength: number;
  onClose: () => void;
}

/**
 * Edits an admins' note in plain words: a machine's or the global one. Saving
 * fails if the note has changed since the editor opened, by someone else or
 * the policy agent; the draft is kept then.
 */
export function NoteEditor({ title, intro, note: shown, path, success, invalidates, placeholder, maxLength, onClose }: NoteEditorProps) {
  const [note, setNote] = useState(shown);
  // The note as it was when the editor opened: saving fails if it has changed since.
  const [expected] = useState(shown);
  const save = useAction({
    run: () => api("PUT", path, { note: note.trim(), expected }),
    success,
    invalidates,
    onError: () => true, // shown in the editor, which keeps the draft
  });
  return (
    <Modal opened onClose={onClose} title={title}>
      <form onSubmit={(e) => (e.preventDefault(), save.mutate(undefined, { onSuccess: onClose }))}>
        <Stack gap="sm" align="flex-start">
          <Text size="sm">{intro}</Text>
          <Textarea w="100%" label="Note" placeholder={placeholder} autosize minRows={3} maxLength={maxLength} value={note} readOnly={save.isPending} onChange={(e) => setNote(e.currentTarget.value)} />
          {save.error && (
            <Notice tone="bad" title="Not saved">
              {save.error.message}
              {save.error instanceof ApiError && save.error.status === 409 && (
                <> To go on, copy your draft, then close and open the editor again: it shows the latest note, which you can edit.</>
              )}
            </Notice>
          )}
          <Button type="submit" loading={save.isPending}>Save</Button>
        </Stack>
      </form>
    </Modal>
  );
}
