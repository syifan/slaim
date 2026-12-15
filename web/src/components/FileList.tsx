import { Button } from "@mantine/core";
import { IconDownload } from "@tabler/icons-react";
import { useContext } from "react";
import { downloadFile, encodePath } from "../api/client.ts";
import { LoginLifetimeContext, notifyError } from "../api/hooks.ts";
import type { FileEntry } from "../api/types.ts";
import { bytes } from "../format.ts";
import { DataTable } from "./DataTable.tsx";

/** A download that needs the login token, so it cannot be a plain link. */
export function DownloadButton({ path, filename, children }: { path: string; filename: string; children: string }) {
  const lifetime = useContext(LoginLifetimeContext);
  // A failure that arrives after the login has changed is not the new user's to see.
  const save = () => downloadFile(path, filename).catch((error: unknown) => lifetime.ended || notifyError(error));
  return (
    <Button variant="default" size="sm" leftSection={<IconDownload size={14} />} onClick={save}>
      {children}
    </Button>
  );
}

/** Files the API serves under `base`, each with a download button. */
export const FileList = ({ files, error, updatedAt, base, empty }: { files: FileEntry[] | undefined; error: Error | null; updatedAt?: number; base: string; empty: string }) => (
  <DataTable
    rows={files}
    error={error}
    updatedAt={updatedAt}
    rowKey={(f) => f.path}
    empty={empty}
    columns={[
      { header: "File", title: true, cell: (f) => <span className="mono">{f.path}</span> },
      { header: "Size", nowrap: true, cell: (f) => bytes(f.size) },
      { header: "", cell: (f) => <DownloadButton path={`${base}/${encodePath(f.path)}`} filename={f.path.split("/").pop()!}>Download</DownloadButton> },
    ]}
  />
);
