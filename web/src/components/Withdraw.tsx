import { Button } from "@mantine/core";
import { api } from "../api/client.ts";
import { useAction } from "../api/hooks.ts";
import type { AgentRequest, User } from "../api/types.ts";
import { sameUser } from "../format.ts";
import { confirmDestructive } from "./confirm.tsx";

/** Takes back an open or lasting request after asking; nothing for others, or for somebody else's. */
export function Withdraw({ request: r, me }: { request: AgentRequest; me: User }) {
  const withdraw = useAction({
    run: () => api<AgentRequest>("POST", `/api/requests/${r.id}/withdraw`),
    success: `Request #${r.id} withdrawn`,
    invalidates: ["/api/requests", "/api/agent/runs"],
  });
  if ((r.status !== "open" && r.status !== "lasting") || !(me.isAdmin || sameUser(r.user, me.login))) return null;
  return (
    <Button
      variant="default"
      size="compact-sm"
      aria-label={`Withdraw request ${r.id}`}
      loading={withdraw.isPending}
      onClick={() =>
        confirmDestructive({
          title: `Withdraw request #${r.id}`,
          message: "It no longer counts, at once. What the policy agent had set because of it stays until the agent reviews it in its next run, which may take a while, or until the agent is on again. To have the request back, ask again.",
          confirmLabel: "Withdraw",
          onConfirm: () => withdraw.mutate(),
        })
      }
    >
      Withdraw
    </Button>
  );
}
