import { useState } from "react";
import { api, useApi } from "./api.ts";
import { Table, Tag, useAction, when } from "./common.tsx";

export function Agent({ agentEnabled }: { agentEnabled: boolean }) {
  const runs = useApi<any[]>("/api/agent/runs");
  const requests = useApi<any[]>("/api/requests?limit=50");
  const [text, setText] = useState("");
  const [act, error] = useAction(() => (setText(""), requests.reload()));

  return (
    <>
      {!agentEnabled && <p className="error">The policy agent is off: no model API key is configured on the head.</p>}
      <h2>Requests</h2>
      <form className="row" onSubmit={(e) => (e.preventDefault(), act(() => api("POST", "/api/requests", { text })))}>
        <input style={{ flex: 1 }} value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. I need marin-3 exclusively for two days" />
        <button disabled={!text.trim()}>Submit request</button>
      </form>
      {error}
      <Table
        rows={requests.data}
        empty="No requests yet."
        columns={{
          "#": (r) => r.id,
          User: (r) => r.user,
          Request: (r) => r.text,
          Status: (r) => <Tag value={r.status} />,
          "Agent's answer": (r) => r.resolution,
          Submitted: (r) => when(r.createdAt),
        }}
      />

      <h2>What the agent did, and why</h2>
      {runs.data?.length === 0 && <p className="muted">The agent has not run yet.</p>}
      {runs.data?.map((run) => (
        <div className="card" key={run.id}>
          <div className="muted">
            Run #{run.id}, {when(run.startedAt)}. Woken by: {run.events.map((e: any) => e.type).join(", ")}
          </div>
          {run.error && <p className="error">Failed: {run.error}</p>}
          {run.summary && <p>{run.summary}</p>}
          {run.changes.length > 0 && (
            <Table
              rows={run.changes as any[]}
              empty=""
              columns={{ Change: (c) => c.action, Details: (c) => <span className="mono">{JSON.stringify(c.detail)}</span>, Reason: (c) => c.reason }}
            />
          )}
          {!run.finishedAt && <p className="muted">Running…</p>}
        </div>
      ))}
    </>
  );
}
