import { Button } from "@mantine/core";
import { api } from "../api/client.ts";
import { useAction } from "../api/hooks.ts";
import type { Session, User } from "../api/types.ts";
import { sameUser } from "../format.ts";
import { confirmDestructive } from "./confirm.tsx";

/** Takes back an open or lasting standalone session after asking; nothing for others, or for somebody else's. */
export function Withdraw({ session: s, me }: { session: Session; me: User }) {
  const withdraw = useAction({
    run: () => api<Session>("POST", `/api/sessions/${s.id}/withdraw`),
    success: `Session #${s.id} withdrawn`,
    invalidates: ["/api/sessions", "/api/agent/runs"],
  });
  if ((s.status !== "open" && s.status !== "lasting") || !(me.isAdmin || sameUser(s.user, me.login))) return null;
  return (
    <Button
      variant="default"
      size="compact-sm"
      aria-label={`Withdraw session ${s.id}`}
      loading={withdraw.isPending}
      onClick={() =>
        confirmDestructive({
          title: `Withdraw session #${s.id}`,
          message: "It no longer counts, at once. What the policy agent had set because of it stays until the agent reviews it in its next run, which may take a while, or until the agent is on again. To have it back, start a new session.",
          confirmLabel: "Withdraw",
          onConfirm: () => withdraw.mutate(),
        })
      }
    >
      Withdraw
    </Button>
  );
}
