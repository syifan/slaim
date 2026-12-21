import { Code, Group, Modal, ScrollArea, SimpleGrid, Stack, Text, Title } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { encodePath, previewFile } from "../api/client.ts";
import { POLL, useApiQuery } from "../api/hooks.ts";
import type { FileEntry, Task } from "../api/types.ts";
import { CopyBlock, Fact, QueryError, StateChip } from "../components/bits.tsx";
import { CancelTask } from "../components/CancelTask.tsx";
import { useIsNarrow } from "../components/DataTable.tsx";
import { DownloadButton, FileList } from "../components/FileList.tsx";
import { resources, size, when } from "../format.ts";

const PREVIEW_BYTES = 64 * 1024;
/** How much of stderr the head keeps at most (see the poll script). */
const STDERR_TAIL = 500;

/**
 * What a task's files belong to, beyond the task: the attempt that wrote
 * them, and whether it still runs. A retry writes to a new directory, and
 * the end of a run is when the output is complete, so either change makes
 * the files and previews be fetched again.
 */
const runScope = (task: Task) => [task.attempt, task.state === "running"] as const;

/** The start of one of a task's text files, e.g. its stdout. */
function Preview({ task, file, live }: { task: Task; file: FileEntry; live: boolean }) {
  const path = `/api/tasks/${task.id}/files/${encodePath(file.path)}`;
  const preview = useQuery({
    queryKey: [path, "preview", ...runScope(task)],
    queryFn: ({ signal }) => previewFile(path, PREVIEW_BYTES, signal),
    refetchInterval: live ? POLL.slow : false,
  });
  return (
    <div>
      <Title order={5} mb={4}>{file.path}</Title>
      <QueryError error={preview.error} updatedAt={preview.dataUpdatedAt} />
      {preview.data && (
        <>
          <ScrollArea.Autosize mah={320} type="auto">
            <Code block className="mono mono-block">{preview.data.text}</Code>
          </ScrollArea.Autosize>
          {preview.data.truncated && <Text size="xs" c="dimmed" mt={4}>The first {PREVIEW_BYTES / 1024} kB. Download the file to see all of it.</Text>}
        </>
      )}
    </div>
  );
}

/** Where the task is, or ran; a finished task without a machine never started. */
const machineOf = (task: Task): string => {
  if (task.state === "queued") return "in the global queue";
  if (task.state === "pending") return `in the queue of ${task.machine}`;
  return task.machine ?? "never started";
};

function Details({ task, mayChange }: { task: Task; mayChange: boolean }) {
  // Reading from the worker costs an SSH round trip, so a running task's output is refreshed at the slow rate.
  const live = task.state === "running";
  // Files exist once the task was started on a machine; they stay on that machine.
  const started = task.machine !== null && task.state !== "queued" && task.state !== "pending";
  const files = useApiQuery<FileEntry[]>(`/api/tasks/${task.id}/files`, { poll: live ? POLL.slow : POLL.never, enabled: started, scope: runScope(task) });
  const env = Object.entries(task.env);
  return (
    <Stack gap="md">
      <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm">
        <Fact label="State" value={<Group gap="xs"><StateChip state={task.state} label={task.state === "pending" ? `pending on ${task.machine}` : task.state} />{mayChange && <CancelTask task={task} />}</Group>} />
        <Fact label="Machine" value={machineOf(task)} />
        <Fact label="Attempt" value={task.attempt} />
        <Fact label="Exit code" value={task.exitCode ?? "none"} />
        <Fact label="Declared" value={resources(task)} />
        <Fact label="Peak memory" value={task.peakMemoryMb == null ? "not measured" : size(task.peakMemoryMb)} />
        <Fact label="Started" value={when(task.startedAt) || "not yet"} />
        <Fact label="Finished" value={when(task.finishedAt) || "not yet"} />
      </SimpleGrid>
      <div>
        <Title order={5} mb={4}>Command</Title>
        <CopyBlock value={task.command} label="Copy command" />
      </div>
      {task.stderrTail && (
        <div>
          <Title order={5} mb={4}>End of stderr</Title>
          <Text size="xs" c="dimmed" mb={4}>Up to the last {STDERR_TAIL} bytes as text, kept by the head when the task exited.</Text>
          <Code block className="mono mono-block">{task.stderrTail}</Code>
        </div>
      )}
      {env.length > 0 && (
        <div>
          <Title order={5} mb={4}>Environment</Title>
          <Code block className="mono mono-block">{env.map(([key, value]) => `${key}=${value}`).join("\n")}</Code>
        </div>
      )}
      {started ? (
        <>
          {files.data
            ?.filter((f) => (f.path === "stdout" || f.path === "stderr") && f.size > 0)
            .map((f) => <Preview key={f.path} task={task} file={f} live={live} />)}
          <div>
            <Group justify="space-between" mb={4}>
              <Title order={5}>Output files</Title>
              {!!files.data?.length && <DownloadButton path={`/api/tasks/${task.id}/archive`} filename={`task-${task.id}.tar.gz`}>All (.tar.gz)</DownloadButton>}
            </Group>
            <FileList files={files.data} error={files.error} updatedAt={files.dataUpdatedAt} base={`/api/tasks/${task.id}/files`} empty="The task has written no files." />
          </div>
        </>
      ) : (
        <Text size="sm" c="dimmed">No output for the current attempt yet: it has not started on a machine.</Text>
      )}
    </Stack>
  );
}

/**
 * One task: its facts, its stdout and stderr, and its output files.
 * An address can name a task of any job; it can be cancelled here only if it
 * is one of the job `cancelFor` (null: none).
 */
export function TaskModal({ taskId, cancelFor, onClose }: { taskId: number; cancelFor: number | null; onClose: () => void }) {
  const narrow = useIsNarrow();
  const task = useApiQuery<Task>(`/api/tasks/${taskId}`);
  return (
    <Modal opened onClose={onClose} stackId="task" title={`Task #${taskId}`} size="xl" fullScreen={narrow}>
      <QueryError error={task.error} updatedAt={task.dataUpdatedAt} />
      {task.data ? <Details task={task.data} mayChange={task.data.jobId === cancelFor} /> : !task.error && <Text size="sm" c="dimmed">Loading…</Text>}
    </Modal>
  );
}
