import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Admin } from "./Admin.tsx";
import { Agent } from "./Agent.tsx";
import { api, getToken, setToken, useApi } from "./api.ts";
import { Table, useAction, when } from "./common.tsx";
import { Dashboard } from "./Dashboard.tsx";
import "./style.css";

interface Info {
  devMode: boolean;
  agentEnabled: boolean;
}

function Instructions() {
  const [text, setText] = useState("Loading…");
  useEffect(() => void fetch("/llms.txt").then((r) => r.text()).then(setText), []);
  return (
    <>
      <p className="muted">
        Give your agent this page. It is also served as plain text at <a href="/llms.txt">/llms.txt</a>.
      </p>
      <pre>{text}</pre>
    </>
  );
}

function Account({ onLogout }: { onLogout: () => void }) {
  const tokens = useApi<any[]>("/api/tokens", 30_000);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const [act, error] = useAction(() => tokens.reload());
  return (
    <>
      <h2>API tokens</h2>
      <p className="muted">Your agent uses a token to act as you. A token is shown once, when it is created.</p>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          act(async () => (setCreated((await api("POST", "/api/tokens", { name })).token), setName("")));
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="token name, e.g. my agent" />
        <button disabled={!name.trim()}>Create token</button>
      </form>
      {created && (
        <div className="card">
          Copy it now: <pre>{created}</pre>
        </div>
      )}
      {error}
      <Table
        rows={tokens.data}
        empty="No tokens."
        columns={{
          Name: (t) => t.name,
          Kind: (t) => (t.kind === "session" ? "website login" : "API token"),
          Created: (t) => when(t.createdAt),
          "Last used": (t) => when(t.lastUsedAt),
          "": (t) => <button onClick={() => act(() => api("DELETE", `/api/tokens/${t.id}`))}>Revoke</button>,
        }}
      />
      <p>
        <button onClick={onLogout}>Log out</button>
      </p>
    </>
  );
}

function Login({ info, onLogin }: { info: Info; onLogin: (token: string) => void }) {
  const [device, setDevice] = useState<any>(null);
  const [devUser, setDevUser] = useState("");
  const [message, setMessage] = useState<string | null>(null);

  const finish = (r: any) => {
    if (r.status === "ok") onLogin(r.token);
    else if (r.status === "not_allowed") setMessage(`${r.login} is not a user of this cluster. Ask an admin to add you.`);
    else if (r.status === "failed") setMessage(`Login failed: ${r.error}`);
    return r.status !== "pending";
  };

  // GitHub device flow: show the code, then poll until the user has entered it.
  useEffect(() => {
    if (!device) return;
    let interval = device.interval;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const r = await api("POST", "/api/auth/device/poll", { deviceCode: device.deviceCode }).catch((e: Error) => ({ status: "failed", error: e.message }));
      if (finish(r)) return setDevice(null);
      interval = r.interval ?? interval;
      timer = setTimeout(poll, interval * 1000);
    };
    timer = setTimeout(poll, interval * 1000);
    return () => clearTimeout(timer);
  }, [device]);

  const start = () => {
    setMessage(null);
    api("POST", "/api/auth/device/start").then(setDevice, (e: Error) => setMessage(e.message));
  };

  return (
    <div className="login">
      <h1>slaim</h1>
      <p className="muted">Slurm in the AI era</p>
      {device ? (
        <>
          <p>
            Open <a href={device.verificationUri} target="_blank" rel="noreferrer">{device.verificationUri}</a> and enter this code:
          </p>
          <div className="code">{device.userCode}</div>
          <p className="muted">Waiting for GitHub…</p>
        </>
      ) : (
        <button onClick={start}>Log in with GitHub</button>
      )}
      {info.devMode && (
        <form className="row" onSubmit={(e) => (e.preventDefault(), api("POST", "/api/auth/dev-login", { login: devUser }).then(finish))}>
          <input value={devUser} onChange={(e) => setDevUser(e.target.value)} placeholder="username (dev mode)" />
          <button>Dev login</button>
        </form>
      )}
      {message && <p className="error">{message}</p>}
      <p className="muted">
        Agents: read <a href="/llms.txt">/llms.txt</a>.
      </p>
    </div>
  );
}

const PAGES = ["dashboard", "agent", "instructions", "admin", "account"] as const;
type Page = (typeof PAGES)[number];
const pageFromHash = (): Page => PAGES.find((p) => p === location.hash.slice(1)) ?? "dashboard";

function App() {
  const [info, setInfo] = useState<Info | null>(null);
  const [me, setMe] = useState<{ login: string; isAdmin: boolean } | null>(null);
  const [checked, setChecked] = useState(false);
  const [page, setPage] = useState<Page>(pageFromHash);

  const loadMe = () => {
    if (!getToken()) return setMe(null), setChecked(true);
    api("GET", "/api/me").then(setMe, () => (setToken(null), setMe(null))).finally(() => setChecked(true));
  };
  useEffect(() => {
    void fetch("/api/info").then((r) => r.json()).then(setInfo);
    loadMe();
    const onHash = () => setPage(pageFromHash());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);

  if (!info || !checked) return null;
  if (!me) return <Login info={info} onLogin={(token) => (setToken(token), loadMe())} />;
  const logout = () => (setToken(null), setMe(null));
  const visible = PAGES.filter((p) => p !== "admin" || me.isAdmin);
  return (
    <>
      <header>
        <h1>slaim</h1>
        <nav>
          {visible.map((p) => (
            <a key={p} href={`#${p}`} className={p === page ? "active" : ""}>
              {p === "agent" ? "Policy agent" : p[0]!.toUpperCase() + p.slice(1)}
            </a>
          ))}
        </nav>
        <span className="muted">{me.login}</span>
      </header>
      <main>
        {page === "dashboard" && <Dashboard />}
        {page === "agent" && <Agent agentEnabled={info.agentEnabled} />}
        {page === "instructions" && <Instructions />}
        {page === "admin" && me.isAdmin && <Admin />}
        {page === "account" && <Account onLogout={logout} />}
      </main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
