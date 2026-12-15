import { Box, Button, Center, Loader, Stack } from "@mantine/core";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { Route, Switch } from "wouter";
import { setToken, useToken } from "./api/client.ts";
import { POLL, useApiQuery } from "./api/hooks.ts";
import type { Info, User } from "./api/types.ts";
import { Notice } from "./components/bits.tsx";
import { Account } from "./pages/Account.tsx";
import { Admin } from "./pages/Admin.tsx";
import { Agent } from "./pages/Agent.tsx";
import { Docs } from "./pages/Docs.tsx";
import { JobDetail } from "./pages/JobDetail.tsx";
import { Jobs } from "./pages/Jobs.tsx";
import { Login } from "./pages/Login.tsx";
import { Machines } from "./pages/Machines.tsx";
import { Overview } from "./pages/Overview.tsx";
import { Shell } from "./Shell.tsx";

const INFO = "/api/info";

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
        <Route path="/"><Overview /></Route>
        <Route path="/jobs"><Jobs me={me} /></Route>
        <Route path="/jobs/:id">{({ id }) => <JobDetail key={id} id={id} me={me} />}</Route>
        <Route path="/machines"><Machines me={me} /></Route>
        <Route path="/agent"><Agent agentEnabled={info.agentEnabled} /></Route>
        <Route path="/admin">{me.isAdmin ? <Admin /> : <Message title="Admins only">This page is for the cluster's admins.</Message>}</Route>
        <Route path="/account"><Account me={me} onLogout={() => setToken(null)} /></Route>
        <Route path="/docs"><Docs /></Route>
        <Route><Message title="Page not found">There is nothing at this address.</Message></Route>
      </Switch>
    </Shell>
  );
}

export function App() {
  const token = useToken();
  const queryClient = useQueryClient();
  const info = useApiQuery<Info>(INFO, { poll: POLL.never });
  const me = useApiQuery<User>("/api/me", { poll: POLL.never, enabled: !!token });

  // Nothing one user loaded is shown to the next one.
  useEffect(() => {
    if (!token) queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey[0] !== INFO });
  }, [token, queryClient]);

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
