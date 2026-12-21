import { SimpleGrid, Text } from "@mantine/core";
import { Link, Redirect } from "wouter";
import { useApiQuery } from "../api/hooks.ts";
import type { Session, User } from "../api/types.ts";
import { Fact, Page, QueryError, StateChip } from "../components/bits.tsx";
import { Conversation } from "../components/Conversation.tsx";
import { Withdraw } from "../components/Withdraw.tsx";
import { sameUser, when } from "../format.ts";

/** One standalone session with the policy agent: what became of it, and what was said. A job's is shown on the job's page. */
export function SessionDetail({ id, me, agentEnabled }: { id: string; me: User; agentEnabled: boolean }) {
  const session = useApiQuery<Session>(`/api/sessions/${id}`);
  const s = session.data;
  if (s && s.jobId !== null) return <Redirect to={`/jobs/${s.jobId}`} replace />;
  const over = s?.status === "ended" || s?.status === "withdrawn";
  return (
    <Page title={`Session #${id}`} small={<Link href="/agent">Policy agent</Link>} actions={s && <Withdraw session={s} me={me} />}>
      <QueryError error={session.error} updatedAt={session.dataUpdatedAt} />
      {!s && !session.error && <Text c="dimmed" size="sm">Loading…</Text>}
      {s && s.status && (
        <>
          <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm">
            <Fact label="Status" value={<StateChip state={s.status} label={s.status === "lasting" ? "in force" : s.status} />} />
            <Fact label="User" value={s.user} />
            <Fact label="Started" value={when(s.createdAt)} />
            {s.status === "lasting" && <Fact label="Ends" value={s.endsAt === null ? "when withdrawn" : when(s.endsAt)} />}
            {over && <Fact label="Over since" value={`${when(s.endedAt)}: ${s.endReason}`} />}
          </SimpleGrid>
          <Fact label="Agent's answer" value={s.resolution ?? (over ? "None." : agentEnabled ? "None yet." : "None yet: the policy agent is off.")} />
          <Conversation
            sessionId={s.id}
            awaitingReply={s.awaitingReply}
            mayWrite={me.isAdmin || sameUser(s.user, me.login)}
            closed={over ? "This session is over. For anything else, start a new one." : null}
          />
          <Text size="sm"><Link href={`/agent?session=${s.id}`}>Runs about this session</Link></Text>
        </>
      )}
    </Page>
  );
}
