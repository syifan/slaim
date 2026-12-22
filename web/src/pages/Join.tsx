import { Anchor, Button, Group, Loader, SimpleGrid, Text } from "@mantine/core";
import { Link } from "wouter";
import { api, ApiError } from "../api/client.ts";
import { useAction, useApiQuery } from "../api/hooks.ts";
import type { JoinRequest, User } from "../api/types.ts";
import { Fact, Notice, Page, QueryError } from "../components/bits.tsx";
import { MACHINE_CHANGED, machinePath } from "../components/machine.tsx";

type Answer = "approve" | "refuse";

/** What an admin decides about a machine that asks to join. */
function Decision({ request: r, pending, onAnswer }: { request: JoinRequest; pending: Answer | null; onAnswer: (answer: Answer) => void }) {
  const checking = r.state === "checking" || pending === "approve";
  return (
    <>
      {r.conflict ? (
        <Notice tone="bad" title="It cannot be added like this">{r.conflict}</Notice>
      ) : r.registered ? (
        <Notice tone="warning" title={`${r.name} is registered already`}>
          If you go on, slaim checks it again and trusts this host key in place of the one it knew, as is needed after the machine was installed anew. Its labels, limits and note stay.
        </Notice>
      ) : (
        <Text size="sm">slaim will connect to it over SSH and check it. If all is well, the policy agent may run users' tasks there at once.</Text>
      )}
      {!r.conflict && <Text size="sm">Go on only if you ran the join command on that machine yourself. Its terminal shows the same host key.</Text>}
      <Group gap="sm">
        {!r.conflict && (
          <Button size="md" loading={checking} disabled={pending !== null} onClick={() => onAnswer("approve")}>{r.registered ? "Trust and check" : `Add ${r.name}`}</Button>
        )}
        <Button size="md" variant="default" disabled={checking || pending !== null} onClick={() => onAnswer("refuse")}>Refuse</Button>
      </Group>
      {checking && <Text size="sm" c="dimmed">Checking the machine; this can take a minute.</Text>}
    </>
  );
}

function Request({ code }: { code: string }) {
  const path = `/api/admin/join-requests/${encodeURIComponent(code)}`;
  const request = useApiQuery<JoinRequest>(path);
  const answer = useAction({
    run: (what: Answer) => api<JoinRequest>("POST", `${path}/${what}`),
    success: ({ name, state }) => (state === "joined" ? `${name} is ready` : state === "refused" ? `${name} refused` : `${name} cannot be used`),
    invalidates: [path, ...MACHINE_CHANGED],
  });
  const r = answer.data ?? request.data;
  const gone = request.error instanceof ApiError && request.error.status === 404;
  // How a request ended stays on screen; one that nobody answered is of no use any more.
  if (!r || (gone && r.outcome === null)) {
    return (
      <Page title="Add a machine">
        {gone ? (
          <Notice title="This link is unknown or has expired">A link works for an hour, and no longer once the head was restarted. Run the join command on the machine again for a new one.</Notice>
        ) : request.error ? <QueryError error={request.error} /> : <Loader size="sm" aria-label="Loading" />}
      </Page>
    );
  }
  return (
    <Page title={r.name} small={r.outcome === null && "asks to join"}>
      <SimpleGrid cols={{ base: 1, sm: 3 }} spacing="sm">
        <Fact label="Name" value={r.name} />
        <Fact label="Address" value={r.address} />
        <Fact label="SSH host key" value={<span className="mono">{r.fingerprint}</span>} />
      </SimpleGrid>
      {r.outcome === null && <Decision request={r} pending={answer.isPending ? answer.variables : null} onAnswer={(what) => answer.mutate(what)} />}
      {r.state === "joined" && <Notice tone="good" title="Done">{r.outcome} <Anchor component={Link} href={machinePath(r.name)} inherit>Go to {r.name}</Anchor></Notice>}
      {r.state === "failed" && <Notice tone="bad" title="That did not work">{r.outcome} The reason: {r.reason}<br />Once that is mended, run the join command on the machine again for a new link.</Notice>}
      {r.state === "refused" && <Notice tone="neutral" title="Refused">{r.outcome}</Notice>}
    </Page>
  );
}

/** Where the link leads that the join command shows: an admin sees which machine asks to join, and lets it or not. */
export const Join = ({ code, me }: { code: string; me: User }) =>
  me.isAdmin ? <Request code={code} /> : (
    <Page title="Add a machine">
      <Notice title="Admins only">Only an admin can add a machine, and you are logged in as {me.login}. Send this page's address to an admin, or log in as one.</Notice>
    </Page>
  );
