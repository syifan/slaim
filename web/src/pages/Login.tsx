import { Anchor, Box, Button, Center, Divider, Group, Paper, Stack, Text, TextInput, Title } from "@mantine/core";
import { IconBrandGithub, IconExternalLink } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { api, setToken } from "../api/client.ts";
import { errorMessage } from "../api/hooks.ts";
import type { DeviceCode, Info, LoginResult } from "../api/types.ts";
import { CopyIcon, Notice } from "../components/bits.tsx";
import { ColorSchemeMenu, HuscarlLockup } from "../components/brand.tsx";

/** What to tell the user about a login attempt that did not succeed; null while it is still pending. */
function failure(result: LoginResult): string | null {
  switch (result.status) {
    case "not_allowed":
      return `${result.login} is not a user of this cluster. Ask an admin to add you.`;
    case "failed":
      return `Login failed: ${result.error}`;
    default:
      return null;
  }
}

export function Login({ info }: { info: Info }) {
  const [device, setDevice] = useState<DeviceCode | null>(null);
  const [starting, setStarting] = useState(false);
  const [devUser, setDevUser] = useState("");
  const [message, setMessage] = useState<string | null>(null);

  /** Logs in on success; otherwise reports whether the attempt is over. */
  const finish = (result: LoginResult): boolean => {
    if (result.status === "ok") setToken(result.token);
    else setMessage(failure(result));
    return result.status !== "pending";
  };

  // GitHub device flow: show the code, then poll until the user has entered it.
  useEffect(() => {
    if (!device) return;
    let interval = device.interval;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const poll = async () => {
      const result = await api<LoginResult>("POST", "/api/auth/device/poll", { deviceCode: device.deviceCode }).catch(
        (e): LoginResult => ({ status: "failed", error: errorMessage(e) }),
      );
      if (stopped) return;
      if (finish(result)) return setDevice(null);
      if (result.status === "pending" && result.interval) interval = result.interval;
      timer = setTimeout(poll, interval * 1000);
    };
    timer = setTimeout(poll, interval * 1000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [device]);

  const start = () => {
    setMessage(null);
    setStarting(true);
    api<DeviceCode>("POST", "/api/auth/device/start")
      .then(setDevice, (e) => setMessage(errorMessage(e)))
      .finally(() => setStarting(false));
  };

  const devLogin = () => {
    setMessage(null);
    api<LoginResult>("POST", "/api/auth/dev-login", { login: devUser.trim() }).then(finish, (e) => setMessage(errorMessage(e)));
  };

  return (
    <Center mih="100vh" p="md">
      <Box w="100%" maw={400}>
        <Group justify="flex-end" mb="sm">
          <ColorSchemeMenu />
        </Group>
        <Paper withBorder p="xl">
          <Stack gap="md">
            <div>
              <Title order={1}>slaim</Title>
              <Text c="dimmed">Slurm in the AI era</Text>
            </div>

            {device ? (
              <Stack gap="sm">
                <Text size="sm">Enter this code on GitHub:</Text>
                <Group justify="center" gap="sm" wrap="nowrap">
                  <Text ff="monospace" fw={700} fz={30} lts={3} data-testid="user-code">{device.userCode}</Text>
                  <CopyIcon value={device.userCode} label="Copy code" />
                </Group>
                <Button component="a" href={device.verificationUri} target="_blank" rel="noreferrer" rightSection={<IconExternalLink size={16} />}>
                  Open GitHub
                </Button>
                <Text size="sm" c="dimmed" ta="center">Waiting for GitHub…</Text>
                <Button variant="subtle" size="compact-sm" onClick={() => setDevice(null)}>Start over</Button>
              </Stack>
            ) : (
              <Button size="md" leftSection={<IconBrandGithub size={18} />} loading={starting} onClick={start}>
                Log in with GitHub
              </Button>
            )}

            {info.devMode && (
              <>
                <Divider label="Dev mode" />
                <form onSubmit={(e) => (e.preventDefault(), devLogin())}>
                  <Group gap="xs" align="flex-end" wrap="nowrap">
                    <TextInput style={{ flex: 1 }} label="Username" value={devUser} onChange={(e) => setDevUser(e.currentTarget.value)} autoCapitalize="none" />
                    <Button type="submit" variant="default" disabled={!devUser.trim()}>Dev login</Button>
                  </Group>
                </form>
              </>
            )}

            {message && <Notice tone="bad">{message}</Notice>}

            <Text size="sm" c="dimmed">
              Agents: read <Anchor href="/llms.txt" inherit>/llms.txt</Anchor>.
            </Text>
          </Stack>
        </Paper>
        <Center mt="xl">
          <HuscarlLockup height={22} />
        </Center>
      </Box>
    </Center>
  );
}
