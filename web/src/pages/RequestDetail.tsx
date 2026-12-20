import { SimpleGrid, Text } from "@mantine/core";
import { Link } from "wouter";
import { useApiQuery } from "../api/hooks.ts";
import type { AgentRequest, User } from "../api/types.ts";
import { Fact, Page, QueryError, StateChip } from "../components/bits.tsx";
import { Conversation } from "../components/Conversation.tsx";
import { Withdraw } from "../components/Withdraw.tsx";
import { sameUser, when } from "../format.ts";

/** One request to the policy agent: what became of it, and the conversation about it. */
export function RequestDetail({ id, me, agentEnabled }: { id: string; me: User; agentEnabled: boolean }) {
  const request = useApiQuery<AgentRequest>(`/api/requests/${id}`);
  const r = request.data;
  const over = r?.status === "ended" || r?.status === "withdrawn";
  return (
    <Page title={`Request #${id}`} small={<Link href="/agent">Policy agent</Link>} actions={r && <Withdraw request={r} me={me} />}>
      <QueryError error={request.error} updatedAt={request.dataUpdatedAt} />
      {!r && !request.error && <Text c="dimmed" size="sm">Loading…</Text>}
      {r && (
        <>
          <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm">
            <Fact label="Status" value={<StateChip state={r.status} label={r.status === "lasting" ? "in force" : r.status} />} />
            <Fact label="User" value={r.user} />
            <Fact label="Submitted" value={when(r.createdAt)} />
            {r.status === "lasting" && <Fact label="Ends" value={r.endsAt === null ? "when withdrawn" : when(r.endsAt)} />}
            {over && <Fact label="Over since" value={`${when(r.endedAt)}: ${r.endReason}`} />}
          </SimpleGrid>
          <Fact label="Agent's answer" value={r.resolution ?? (over ? "None." : agentEnabled ? "None yet." : "None yet: the policy agent is off.")} />
          <Conversation
            about={{ request: r.id }}
            opening={{ author: r.user, at: r.createdAt, text: r.text }}
            awaitingReply={r.awaitingReply}
            mayWrite={me.isAdmin || sameUser(r.user, me.login)}
            closed={over ? "This request is over. For anything else, submit a new one." : null}
          />
          <Text size="sm"><Link href={`/agent?request=${r.id}`}>Runs about this request</Link></Text>
        </>
      )}
    </Page>
  );
}
