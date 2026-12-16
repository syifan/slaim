import { Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import type { ReactNode } from "react";
import { DANGER } from "../theme.ts";

/** Asks before an action that cannot be undone. */
export function confirmDestructive({ title, message, confirmLabel, onConfirm }: { title: string; message: ReactNode; confirmLabel: string; onConfirm: () => void }): void {
  modals.openConfirmModal({
    title,
    centered: true,
    children: <Text size="sm">{message}</Text>,
    labels: { confirm: confirmLabel, cancel: "Go back" },
    confirmProps: { color: DANGER },
    onConfirm,
  });
}
