import { Button } from "@mantine/core";
import { IconDownload } from "@tabler/icons-react";
import { downloadFile, encodePath } from "../api/client.ts";
import { notifyError } from "../api/hooks.ts";
import type { FileEntry } from "../api/types.ts";
import { bytes } from "../format.ts";
import { DataTable } from "./DataTable.tsx";

/** A download that needs the login token, so it cannot be a plain link. */
export const DownloadButton = ({ path, filename, children }: { path: string; filename: string; children: string }) => (
  <Button variant="default" size="sm" leftSection={<IconDownload size={14} />} onClick={() => downloadFile(path, filename).catch(notifyError)}>
    {children}
  </Button>
);

/** Files the API serves under `base`, each with a download button. */
export const FileList = ({ files, error, base, empty }: { files: FileEntry[] | undefined; error: Error | null; base: string; empty: string }) => (
  <DataTable
    rows={files}
    error={error}
    rowKey={(f) => f.path}
    empty={empty}
    columns={[
      { header: "File", title: true, cell: (f) => <span className="mono">{f.path}</span> },
      { header: "Size", nowrap: true, cell: (f) => bytes(f.size) },
      { header: "", cell: (f) => <DownloadButton path={`${base}/${encodePath(f.path)}`} filename={f.path.split("/").pop()!}>Download</DownloadButton> },
    ]}
  />
);
