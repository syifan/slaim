/** What a user and the policy agent say to each other in a session: one job's, or a standalone one. */
import { Button, Stack, Text, Textarea } from "@mantine/core";
import { useState } from "react";
import { Link } from "wouter";
import { api, withQuery } from "../api/client.ts";
import { useAction, useApiQuery } from "../api/hooks.ts";
import type { Message } from "../api/types.ts";
import { when } from "../format.ts";
import { runPath } from "./agent.tsx";
import { Notice, QueryError, Section, StateChip } from "./bits.tsx";

/** Marks a job or session that ends with a question of the agent. */
export const AwaitsReply = () => <StateChip state="awaiting" label="waits for a reply" />;

interface ConversationProps {
  sessionId: number;
  awaitingReply: boolean;
  /** Whether the reader may write here: its user and admins. */
  mayWrite: boolean;
  /** Why nobody can write here any more; null while one can. */
  closed: string | null;
}

export function Conversation({ sessionId, awaitingReply, mayWrite, closed }: ConversationProps) {
  const messages = useApiQuery<Message[]>(withQuery("/api/messages", { session: sessionId, limit: 10_000 }));
  const [text, setText] = useState("");
  const send = useAction({
    run: (message: string) => api<Message>("POST", `/api/sessions/${sessionId}/messages`, { text: message }),
    success: "Message sent",
    invalidates: ["/api/messages", "/api/sessions", "/api/jobs"],
    onError: () => true, // shown below, next to what was not sent
  });

  return (
    <Section title="Conversation" hint="With the policy agent. Every user can read it.">
      <div className="rule-list" id="conversation">
        {messages.data?.map((m, i) => (
          <div key={m.id}>
            <div className="muted">
              {m.author ?? "Policy agent"}{m.token !== null && ` via token “${m.token}”`}, {when(m.at)}
              {m.runId !== null && <>, <Link href={runPath(m.runId)}>run #{m.runId}</Link></>}
              {m.question && <> <StateChip state="awaiting" label={awaitingReply && i === messages.data.length - 1 ? "question, waits for a reply" : "question"} /></>}
            </div>
            <div className="message">{m.text}</div>
          </div>
        ))}
      </div>
      <QueryError error={messages.error} updatedAt={messages.dataUpdatedAt} />
      {mayWrite && closed !== null && <Text size="sm" c="dimmed">{closed}</Text>}
      {mayWrite && closed === null && (
        <form onSubmit={(e) => (e.preventDefault(), send.mutate(text.trim(), { onSuccess: () => setText("") }))}>
          <Stack gap="xs" align="flex-start">
            <Textarea
              w="100%"
              aria-label="Message"
              placeholder={awaitingReply ? "Your reply" : "Add something, or change what you said"}
              autosize
              minRows={2}
              maxLength={4000}
              value={text}
              // What is typed meanwhile would be cleared with what was sent.
              readOnly={send.isPending}
              onChange={(e) => setText(e.currentTarget.value)}
            />
            {send.error && <Notice tone="bad" title="Not sent">{send.error.message}</Notice>}
            <Button type="submit" disabled={!text.trim()} loading={send.isPending}>{awaitingReply ? "Reply" : "Send"}</Button>
          </Stack>
        </form>
      )}
    </Section>
  );
}
