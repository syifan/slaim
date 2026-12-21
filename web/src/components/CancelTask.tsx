import { Button } from "@mantine/core";
import { api } from "../api/client.ts";
import { useAction } from "../api/hooks.ts";
import type { Task } from "../api/types.ts";
import { confirmDestructive } from "./confirm.tsx";

/** Cancels one task after asking; nothing for a finished task. For the job's owner and admins. */
export function CancelTask({ task }: { task: Task }) {
  const cancel = useAction({
    // The task asked about: this may show another one by the time of the answer.
    run: (id: number) => api<Task>("POST", `/api/tasks/${id}/cancel`),
    // It may have finished while the question was open.
    success: (t) => (t.state === "cancelled" ? `Task #${t.id} cancelled` : `Task #${t.id} had already ${t.state}`),
    invalidates: ["/api/jobs", "/api/tasks"],
  });
  if (task.state !== "queued" && task.state !== "pending" && task.state !== "running") return null;
  return (
    <Button
      variant="default"
      size="compact-sm"
      aria-label={`Cancel task ${task.id}`}
      loading={cancel.isPending}
      onClick={(e) => {
        e.stopPropagation(); // in a table, a click on the row opens the task
        confirmDestructive({
          title: `Cancel task #${task.id}`,
          message: `${task.state === "running" ? "It is killed, and what it wrote so far is kept." : "It will not run."} The job's other tasks go on. This cannot be undone.`,
          confirmLabel: "Cancel task",
          onConfirm: () => cancel.mutate(task.id),
        });
      }}
    >
      Cancel
    </Button>
  );
}
