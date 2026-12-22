import { Box, Button, Center, Loader, Stack } from "@mantine/core";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Route, Switch } from "wouter";
import { setToken, useToken } from "./api/client.ts";
import { createQueryClient, LoginLifetimeContext, POLL, useApiQuery } from "./api/hooks.ts";
import type { Info, User } from "./api/types.ts";
import { Notice } from "./components/bits.tsx";
import { Account } from "./pages/Account.tsx";
import { Admin } from "./pages/Admin.tsx";
import { Agent } from "./pages/Agent.tsx";
import { AgentRunPage } from "./pages/AgentRun.tsx";
import { Cluster } from "./pages/Cluster.tsx";
import { Docs } from "./pages/Docs.tsx";
import { JobDetail } from "./pages/JobDetail.tsx";
import { Jobs } from "./pages/Jobs.tsx";
import { Join } from "./pages/Join.tsx";
import { Login } from "./pages/Login.tsx";
import { MachineDetail } from "./pages/MachineDetail.tsx";
import { Machines } from "./pages/Machines.tsx";
import { SessionDetail } from "./pages/SessionDetail.tsx";
import { Shell } from "./Shell.tsx";

const Message = ({ title, children }: { title: string; children?: React.ReactNode }) => (
  <Center mih="60vh">
    <Box maw={420} w="100%"><Notice title={title}>{children}</Notice></Box>
  </Center>
);

/** The pages of a logged-in user. */
function Pages({ me, info }: { me: User; info: Info }) {
  return (
    <Shell me={me} onLogout={() => setToken(null)}>
      <Switch>
        <Route path="/"><Cluster /></Route>
        <Route path="/jobs"><Jobs me={me} /></Route>
        <Route path="/jobs/:id">{({ id }) => <JobDetail key={id} id={id} me={me} />}</Route>
        <Route path="/machines"><Machines me={me} /></Route>
        <Route path="/machines/:name">{({ name }) => <MachineDetail key={name} name={name} me={me} />}</Route>
        <Route path="/join/:code">{({ code }) => <Join key={code} code={code} me={me} />}</Route>
        <Route path="/agent"><Agent me={me} agentEnabled={info.agentEnabled} /></Route>
        <Route path="/agent/runs/:id">{({ id }) => <AgentRunPage key={id} id={id} />}</Route>
        <Route path="/agent/sessions/:id">{({ id }) => <SessionDetail key={id} id={id} me={me} agentEnabled={info.agentEnabled} />}</Route>
        <Route path="/admin">{me.isAdmin ? <Admin /> : <Message title="Admins only">This page is for the cluster's admins.</Message>}</Route>
        <Route path="/account"><Account me={me} onLogout={() => setToken(null)} /></Route>
        <Route path="/docs"><Docs /></Route>
        <Route><Message title="Page not found">There is nothing at this address.</Message></Route>
      </Switch>
    </Shell>
  );
}

/** The app for one token, or for none: the login screen. */
function Session({ token }: { token: string | null }) {
  // Read again now and then: an admin may turn the policy agent on or off from another browser.
  const info = useApiQuery<Info>("/api/info", { poll: POLL.slow });
  const me = useApiQuery<User>("/api/me", { poll: POLL.never, enabled: !!token });

  const failed = info.error ?? (token ? me.error : null);
  if (failed && !(info.data && (!token || me.data))) {
    return (
      <Message title="Cannot reach slaim">
        <Stack align="flex-start" gap="sm">
          {failed.message}
          <Button variant="default" onClick={() => (void info.refetch(), token && void me.refetch())}>Try again</Button>
        </Stack>
      </Message>
    );
  }
  if (!info.data || (token && !me.data)) return <Center mih="100vh"><Loader aria-label="Loading" /></Center>;
  if (!token || !me.data) return <Login info={info.data} />;
  return <Pages me={me.data} info={info.data} />;
}

/**
 * Everything that was loaded or typed under one token lives and dies with
 * it. A change of token (login, logout, a 401, another tab logging in as
 * somebody else) starts over with an empty cache and fresh page state, so
 * nothing of one identity is ever shown under another. An answer that
 * arrives late for the old token lands in the discarded cache, and an
 * action still under way then ends silently (see `useAction`).
 */
function LoginLifetime({ token }: { token: string | null }) {
  const [queryClient] = useState(createQueryClient);
  const [lifetime] = useState(() => ({ ended: false }));
  useEffect(() => {
    lifetime.ended = false;
    return () => {
      lifetime.ended = true;
      // Confirm dialogs and notifications are drawn outside this tree: a
      // dialog left open would act for the old token with the new one.
      modals.closeAll();
      notifications.clean();
      queryClient.clear();
    };
  }, [queryClient, lifetime]);
  return (
    <LoginLifetimeContext value={lifetime}>
      <QueryClientProvider client={queryClient}>
        <Session token={token} />
      </QueryClientProvider>
    </LoginLifetimeContext>
  );
}

export function App() {
  const token = useToken();
  return <LoginLifetime key={token ?? ""} token={token} />;
}
