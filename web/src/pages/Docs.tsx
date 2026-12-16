import { Anchor, Button, Group, Loader, Paper, Text } from "@mantine/core";
import { IconExternalLink } from "@tabler/icons-react";
import { useTextQuery } from "../api/hooks.ts";
import { CopyTextButton, Page, QueryError } from "../components/bits.tsx";

/** The instructions for agents, as served at /llms.txt. */
export function Docs() {
  const text = useTextQuery("/llms.txt");
  return (
    <Page
      title="Docs"
      actions={
        <Group gap="xs">
          {text.data && <CopyTextButton value={text.data}>Copy all</CopyTextButton>}
          <Button component="a" href="/llms.txt" target="_blank" variant="default" rightSection={<IconExternalLink size={16} />}>/llms.txt</Button>
        </Group>
      }
    >
      <Text c="dimmed" size="sm">
        Instructions for your agent: how to submit jobs, upload inputs and fetch outputs. Give your agent this text, or the address{" "}
        <Anchor href="/llms.txt" inherit>/llms.txt</Anchor>, and an API token from your account page.
      </Text>
      <QueryError error={text.error} updatedAt={text.dataUpdatedAt} />
      {text.isPending ? <Loader size="sm" /> : text.data && <Paper withBorder p="md"><pre className="mono">{text.data}</pre></Paper>}
    </Page>
  );
}
