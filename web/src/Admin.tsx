import { useState } from "react";
import { api, useApi } from "./api.ts";
import { Table, Tag, useAction, when } from "./common.tsx";

function Policies() {
  const policies = useApi<any[]>("/api/admin/policies", 30_000);
  const [text, setText] = useState("");
  const [act, error] = useAction(() => (setText(""), policies.reload()));
  return (
    <>
      <h2>Policies</h2>
      <p className="muted">Scheduling policy in plain language. The policy agent applies it by setting priorities, reservations, quotas and slow-start parameters.</p>
      <Table
        rows={policies.data}
        empty="No policies."
        columns={{
          Policy: (p) => p.text,
          By: (p) => p.author,
          Added: (p) => when(p.createdAt),
          "": (p) => <button onClick={() => act(() => api("DELETE", `/api/admin/policies/${p.id}`))}>Remove</button>,
        }}
      />
      <form onSubmit={(e) => (e.preventDefault(), act(() => api("POST", "/api/admin/policies", { text })))}>
        <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. alice has higher priority this week" />
        <button disabled={!text.trim()}>Add policy</button>
      </form>
      {error}
    </>
  );
}

function Users() {
  const users = useApi<any[]>("/api/admin/users", 30_000);
  const [login, setLogin] = useState("");
  const [act, error] = useAction(() => (setLogin(""), users.reload()));
  const put = (name: string, isAdmin: boolean) => act(() => api("PUT", `/api/admin/users/${name}`, { isAdmin }));
  return (
    <>
      <h2>Users</h2>
      <Table
        rows={users.data}
        empty="No users."
        columns={{
          "GitHub user": (u) => u.login,
          Role: (u) => (u.isAdmin ? "admin" : "user"),
          "Core quota": (u) => u.quotaCores ?? "none",
          "": (u) => (
            <span className="row">
              <button onClick={() => put(u.login, !u.isAdmin)}>{u.isAdmin ? "Make user" : "Make admin"}</button>
              <button onClick={() => act(() => api("DELETE", `/api/admin/users/${u.login}`))}>Remove</button>
            </span>
          ),
        }}
      />
      <form className="row" onSubmit={(e) => (e.preventDefault(), put(login, false))}>
        <input value={login} onChange={(e) => setLogin(e.target.value)} placeholder="GitHub username" />
        <button disabled={!login.trim()}>Add user</button>
      </form>
      {error}
    </>
  );
}

function Machines() {
  const machines = useApi<any[]>("/api/machines");
  const join = useApi<any>("/api/admin/join", 600_000);
  const blank = { name: "", host: "", sshUser: "", labels: "", capCores: "", capMemoryGb: "", capGpus: "" };
  const [form, setForm] = useState(blank);
  const [act, error] = useAction(() => machines.reload());
  const field = (key: keyof typeof blank, placeholder: string, width = 110) => (
    <input style={{ width }} value={form[key]} placeholder={placeholder} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
  );
  const add = () =>
    act(async () => {
      await api("POST", "/api/admin/machines", {
        name: form.name.trim(),
        host: form.host.trim() || undefined,
        sshUser: form.sshUser.trim() || undefined,
        labels: form.labels.split(",").map((l) => l.trim()).filter(Boolean),
        capCores: form.capCores ? Number(form.capCores) : undefined,
        capMemoryMb: form.capMemoryGb ? Number(form.capMemoryGb) * 1024 : undefined,
        capGpus: form.capGpus ? Number(form.capGpus) : undefined,
      });
      setForm(blank);
    });
  const post = (name: string, action: string, body?: unknown) => act(() => api("POST", `/api/admin/machines/${name}/${action}`, body));

  return (
    <>
      <h2>Machines</h2>
      <p>
        1. On the new machine, run this with sudo. It creates the <code>{join.data?.sshUser}</code> account and installs the head's SSH key
        (on macOS, also turn on Remote Login):
      </p>
      <pre>{join.data?.command}</pre>
      <details>
        <summary className="muted">Head's public key</summary>
        <pre>{join.data?.publicKey}</pre>
      </details>
      <p>2. Register it. The head probes it over SSH; leave the limits empty to use the whole machine.</p>
      <form className="row" onSubmit={(e) => (e.preventDefault(), add())}>
        {field("name", "name")}
        {field("host", "address (default: name)", 170)}
        {field("sshUser", "SSH user", 90)}
        {field("labels", "labels, comma separated", 170)}
        {field("capCores", "max cores", 90)}
        {field("capMemoryGb", "max GB", 80)}
        {field("capGpus", "max GPUs", 90)}
        <button disabled={!form.name.trim()}>Add and probe</button>
      </form>
      {error}
      <Table
        rows={machines.data}
        empty="No machines."
        columns={{
          Machine: (m) => <b>{m.name}</b>,
          Address: (m) => `${m.sshUser}@${m.host}${m.port ? `:${m.port}` : ""}`,
          Status: (m) => <><Tag value={m.draining ? "draining" : m.status} /> <span className="error">{m.error}</span></>,
          Tasks: (m) => m.runningTasks,
          "Preference (higher is used first)": (m) => (
            <input
              style={{ width: 60 }}
              type="number"
              defaultValue={m.preference}
              onBlur={(e) => Number(e.target.value) !== m.preference && post(m.name, "preference", { preference: Number(e.target.value) })}
            />
          ),
          "": (m) => (
            <span className="row">
              <button onClick={() => post(m.name, "probe")}>Probe</button>
              <button onClick={() => post(m.name, "drain", { draining: !m.draining })}>{m.draining ? "Stop draining" : "Drain"}</button>
              <button onClick={() => act(() => api("DELETE", `/api/admin/machines/${m.name}`))}>Remove</button>
            </span>
          ),
        }}
      />
      <p className="muted">
        To remove a machine: drain it, wait for its tasks to finish, then remove it. A machine in the error state could not start a task; it is
        probed again every few minutes, or at once with Probe.
      </p>
    </>
  );
}

function Params() {
  const params = useApi<Record<string, number>>("/api/params", 30_000);
  const [act, error] = useAction(() => params.reload());
  const labels: Record<string, string> = {
    slowStartTasks: "Slow start: tasks of a new command that run before its memory use is known",
    slowStartProbeSeconds: "Slow start: seconds a task must run before its memory use counts as known",
    memoryMargin: "Memory margin: scheduled memory = max(declared, observed peak × margin)",
    maxLoadFactor: "A machine is full when its measured load exceeds cores × this factor",
  };
  return (
    <>
      <h2>Scheduler parameters</h2>
      <p className="muted">The policy agent may tune these too.</p>
      {params.data &&
        Object.entries(labels).map(([key, label]) => (
          <div className="row" key={key}>
            <input
              style={{ width: 70 }}
              type="number"
              step="any"
              defaultValue={params.data![key]}
              onBlur={(e) => Number(e.target.value) !== params.data![key] && act(() => api("PUT", "/api/admin/params", { [key]: Number(e.target.value) }))}
            />
            <span>{label}</span>
          </div>
        ))}
      {error}
    </>
  );
}

export const Admin = () => (
  <>
    <Policies />
    <Users />
    <Machines />
    <Params />
  </>
);
