import { execFile, execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_KEY, JoinRequests, MAX_REQUESTS, fingerprint, joinScript } from "../src/join.ts";
import { tempDir, testCluster, type TestCluster } from "./helpers.ts";

const key = (fill: string) => `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${fill.repeat(43)}`;
const HOSTKEY = key("A");
const HOUR = 60 * 60_000;
const asked = { name: "m1", host: "m1", port: 22, hostKey: HOSTKEY };

afterEach(() => void vi.useRealTimers());

/** Asks to join as the script does: `m1` at its own name, unless told otherwise. */
async function ask(c: TestCluster, over: { name?: string; address?: string; hostKey?: string } = {}) {
  const name = over.name ?? "m1";
  const res = await c.slaim.app.request("/api/join", { method: "POST", body: new URLSearchParams({ name, address: name, hostKey: HOSTKEY, ...over }) });
  return { status: res.status, text: await res.text() };
}

/** What the machine hears of its request. */
async function outcome(c: TestCluster, code: string) {
  const res = await c.slaim.app.request(`/api/join/${code}`);
  return { status: res.status, text: await res.text() };
}

const request = (c: TestCluster, code: string, user: string | null = "admin") => c.api(user, "GET", `/api/admin/join-requests/${code}`);
const answer = (c: TestCluster, code: string, what: "approve" | "refuse", user: string | null = "admin") => c.api(user, "POST", `/api/admin/join-requests/${code}/${what}`);

/** Holds up every probe until the returned function is called. */
function holdProbes(c: TestCluster): () => void {
  const probe = c.executor.probe.bind(c.executor);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  c.executor.probe = async (target) => (await held, probe(target));
  return release;
}

describe("join requests", () => {
  it("have random, readable codes, taken in any case and with or without the dash", () => {
    const requests = new JoinRequests();
    const codes = Array.from({ length: 500 }, () => requests.add(asked).code);
    for (const code of codes) expect(code).toMatch(/^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    expect(new Set(codes).size).toBe(500);
    expect(new Set(codes.join("").replaceAll("-", "")).size).toBe(31); // every letter and digit of the alphabet
    expect(requests.get(codes[7]!.toLowerCase().replace("-", ""))?.code).toBe(codes[7]);
    for (const wrong of ["", "ABCD", "-", codes[7]! + "2"]) expect(requests.get(wrong)).toBeUndefined();
  });

  it("last an hour, unless the machine is being checked then", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    const requests = new JoinRequests();
    const [a, b] = [requests.add(asked), requests.add(asked)];
    b.state = "checking";
    vi.setSystemTime(HOUR - 1);
    expect(requests.get(a.code)).toBe(a);
    vi.setSystemTime(HOUR);
    expect(requests.get(a.code)).toBeUndefined();
    requests.add(asked);
    expect(requests.get(b.code)).toBe(b);
  });

  it("are limited in number: the oldest go first, but none that is being checked", () => {
    const requests = new JoinRequests();
    const [checking, oldest, next] = [requests.add(asked), requests.add(asked), requests.add(asked)];
    checking.state = "checking";
    for (let i = 3; i < MAX_REQUESTS; i++) requests.add(asked);
    expect(requests.get(oldest.code)).toBe(oldest);
    requests.add(asked);
    expect([checking, oldest, next].map((r) => requests.get(r.code) === r)).toEqual([true, false, true]);
  });

  it("take a real ed25519 host key and no other, and show its fingerprint as ssh-keygen does", () => {
    const file = join(tempDir(), "k");
    for (const [type, ok] of [["ed25519", true], ["ecdsa", false]] as const) {
      execFileSync("ssh-keygen", ["-q", "-t", type, "-N", "", "-f", `${file}_${type}`]);
      const line = readFileSync(`${file}_${type}.pub`, "utf8");
      const hostKey = line.split(" ").slice(0, 2).join(" ");
      expect(HOST_KEY.test(hostKey)).toBe(ok);
      expect(HOST_KEY.test(line)).toBe(false); // with its comment
      expect(execFileSync("ssh-keygen", ["-l", "-f", `${file}_${type}.pub`], { encoding: "utf8" })).toContain(` ${fingerprint(hostKey)} `);
    }
  });
});

describe("a machine that asks to join", () => {
  it("must report a host key that ssh does not skip", () => {
    const file = join(tempDir(), "k.pub");
    /** Whether ssh-keygen can read a key with this letter where the end of its length is. */
    const readable = (letter: string) => {
      writeFileSync(file, `${HOSTKEY.slice(0, -43)}${letter}${"A".repeat(42)}\n`);
      return spawnSync("ssh-keygen", ["-l", "-f", file]).status === 0;
    };
    for (const [letter, ok] of [["A", true], ["P", true], ["Q", false], ["/", false]] as const) {
      expect(readable(letter), letter).toBe(ok);
      expect(HOST_KEY.test(readFileSync(file, "utf8").trim()), letter).toBe(ok);
    }
  });

  it("is registered once an admin approves, and ready at once; until then the head does not connect to it", async () => {
    const c = testCluster();
    c.executor.addWorker("gate.lab", { cores: 3 });
    await c.api("admin", "PUT", "/api/admin/settings/ssh", { user: "runner", workDir: "work" });
    const probe = vi.spyOn(c.executor, "probe");
    const { status, text: code } = await ask(c, { address: "gate.lab:2222" });
    expect(status).toBe(201);
    expect(await outcome(c, code)).toEqual({ status: 202, text: "Waiting for an admin." });
    expect((await request(c, code.toLowerCase())).body).toEqual({
      name: "m1", address: "gate.lab:2222", fingerprint: fingerprint(HOSTKEY), state: "waiting", outcome: null, reason: null, registered: false, conflict: null,
    });
    await c.tick();
    expect(probe).not.toHaveBeenCalled();
    expect(c.executor.hostKeys.size).toBe(0);

    const approved = await answer(c, code, "approve");
    expect(approved).toMatchObject({ status: 200, body: { state: "joined", outcome: "This machine is registered as m1, and slaim can use it." } });
    expect(await outcome(c, code)).toEqual({ status: 200, text: approved.body.outcome });
    expect(probe.mock.calls).toEqual([[{ host: "gate.lab", port: 2222, user: "runner", workDir: "work" }, HOSTKEY]]);
    expect((await c.api("alice", "GET", "/api/machines")).body).toMatchObject([
      { name: "m1", host: "gate.lab", port: 2222, sshUser: "runner", workDir: "work", labels: [], capCores: null, status: "ready", error: null, cores: 3 },
    ]);
    expect([...c.executor.hostKeys]).toEqual([["gate.lab:2222", HOSTKEY]]);
    expect((await c.api("admin", "GET", "/api/admin/audit")).body[0]).toMatchObject({
      user: "admin", key: "machines.m1", oldValue: "(not registered)", newValue: `gate.lab:2222, host key ${fingerprint(HOSTKEY)}`,
    });
    expect(c.slaim.store.machineChanges()).toEqual([]); // the agent has been told
  });

  it("is reached at port 22 if it names no other, as the admin sees; one registered without a port stays so", async () => {
    const c = testCluster();
    c.executor.addWorker("m1");
    await c.addMachine("m2"); // its port is left to the head's ssh configuration
    const probe = vi.spyOn(c.executor, "probe");
    for (const [name, port] of [["m1", 22], ["m2", null]] as const) {
      const { text: code } = await ask(c, { name });
      expect((await request(c, code)).body.address).toBe(`${name}:22`);
      expect((await answer(c, code, "approve")).body.state).toBe("joined");
      expect(probe.mock.lastCall![0]).toMatchObject({ host: name, port });
      expect(c.slaim.store.getMachine(name)).toMatchObject({ host: name, port });
      expect(c.executor.hostKeys.get(`${name}:22`)).toBe(HOSTKEY);
    }
  });

  it("can only be let in or refused by an admin, and only by asking for it", async () => {
    const c = testCluster();
    c.executor.addWorker("m1");
    const { text: code } = await ask(c);
    for (const [user, status] of [[null, 401], ["alice", 403]] as const) {
      expect((await request(c, code, user)).status).toBe(status);
      expect((await answer(c, code, "approve", user)).status).toBe(status);
      expect((await answer(c, code, "refuse", user)).status).toBe(status);
    }
    expect((await c.api("admin", "GET", `/api/admin/join-requests/${code}/approve`)).status).toBe(404);
    expect((await outcome(c, code)).status).toBe(202);
    expect(c.slaim.store.listMachines()).toEqual([]);

    expect((await answer(c, code, "refuse")).body).toMatchObject({ state: "refused" });
    expect(await outcome(c, code)).toEqual({ status: 403, text: "An admin refused to add this machine." });
    expect((await answer(c, code, "approve")).status).toBe(409);
    expect(c.slaim.store.listMachines()).toEqual([]);
  });

  it("is not registered when slaim cannot use it, and may ask again", async () => {
    const c = testCluster();
    const { text: first } = await ask(c);
    expect((await answer(c, first, "approve")).body).toMatchObject({
      state: "failed", outcome: "slaim cannot use this machine, so nothing was changed.", reason: expect.stringContaining("cannot reach m1"), registered: false,
    });
    expect(await outcome(c, first)).toEqual({ status: 422, text: "slaim cannot use this machine, so nothing was changed." });
    expect((await answer(c, first, "approve")).status).toBe(409); // one approval, one outcome

    const worker = c.executor.addWorker("m1", { missingTools: ["curl"] });
    const { text: second } = await ask(c);
    expect((await answer(c, second, "approve")).body.reason).toContain("missing tools on the machine: curl");
    expect(c.slaim.store.listMachines()).toEqual([]);
    expect(c.slaim.store.listAudit(10)).toEqual([]);
    expect(c.executor.hostKeys.size).toBe(0);

    worker.probe.missingTools = [];
    const { text: third } = await ask(c);
    expect((await answer(c, third, "approve")).body.state).toBe("joined");
  });

  it("is told at once what the head cannot take", async () => {
    const c = testCluster();
    for (const bad of [
      { name: "" }, { name: "a b" }, { name: ".." }, { address: "" }, { address: "m1:x" }, { address: "m1:0" }, { address: "fe80::1" }, { address: "m1;reboot" },
      { address: "-Econfig.json" }, { name: "-Econfig.json", address: "m1" }, // an option of ssh
      { hostKey: "" }, { hostKey: `${HOSTKEY} root@m1` }, { hostKey: `${HOSTKEY}\n* ${HOSTKEY}` }, { hostKey: HOSTKEY.replace("ssh-ed25519", "ssh-rsa") },
    ]) {
      expect((await ask(c, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await ask(c, { name: "x".repeat(5000) })).status).toBe(413);
  });

  it("hears nothing of what is registered, while the admin sees why it cannot be added", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    c.executor.addWorker("elsewhere");
    const [name, address] = [await ask(c, { address: "elsewhere" }), await ask(c, { name: "m2", address: "M1:22" })];
    for (const r of [name, address]) {
      expect(r).toEqual({ status: 201, text: expect.stringMatching(/^.{4}-.{4}$/) });
      expect(await outcome(c, r.text)).toEqual({ status: 202, text: "Waiting for an admin." });
    }
    expect((await request(c, name.text)).body.conflict).toMatch(/Another machine named m1 is registered, at m1:22\..*--name NAME/);
    expect((await request(c, address.text)).body.conflict).toMatch(/at m1:22 is registered already, as m1\..*remove m1 first/);
    for (const r of [name, address]) expect((await answer(c, r.text, "approve")).status).toBe(409);
    expect(c.slaim.store.listMachines().map((m) => [m.name, m.host])).toEqual([["m1", "m1"]]);

    // Once the other one is gone, the same link works.
    c.slaim.store.deleteMachine("m1");
    expect((await answer(c, name.text, "approve")).body.state).toBe("joined");
  });

  it("cannot be let in under one of two names that are registered at its address", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.addMachine("m2", {}, { host: "m1" });
    for (const [name, other] of [["m1", "m2"], ["m2", "m1"]] as const) {
      const { text: code } = await ask(c, { name, address: "m1" });
      expect((await request(c, code)).body).toMatchObject({ registered: true, conflict: expect.stringMatching(`as ${other}\\. .*remove ${other} first`) });
      expect((await answer(c, code, "approve")).status).toBe(409);
    }
    expect(c.executor.hostKeys.size).toBe(0);
  });

  it("is registered together with its host key, or not at all", async () => {
    const c = testCluster();
    c.executor.addWorker("m1");
    const { text: code } = await ask(c);
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const fail of [vi.spyOn(c.executor, "trustHostKey"), vi.spyOn(c.slaim.store, "addAudit")]) {
      fail.mockImplementationOnce(() => { throw new Error("disk full"); });
      expect(await answer(c, code, "approve")).toMatchObject({ status: 500, body: { error: "disk full" } });
      expect(c.slaim.store.listMachines()).toEqual([]);
      expect(c.slaim.store.listAudit(10)).toEqual([]);
      expect(c.executor.hostKeys.size).toBe(0);
      expect((await outcome(c, code)).status).toBe(202);
    }
    expect((await answer(c, code, "approve")).body.state).toBe("joined");
  });

  it("that is registered already keeps its registration and gets the new host key trusted, if slaim can use it", async () => {
    const c = testCluster();
    await c.addMachine("m1", {}, { labels: ["gpu"], capCores: 4, sshUser: "special" });
    await c.api("admin", "PUT", "/api/admin/machines/m1/note", { note: "by day only", expected: "" });
    const worker = c.executor.workers.get("m1")!;
    const before = c.slaim.store.getMachine("m1")!;
    worker.reachable = false;
    await c.tick();
    await c.tick();
    expect(c.slaim.store.getMachine("m1")!.status).toBe("unreachable");

    const { text: early } = await ask(c, { hostKey: key("B") });
    expect((await request(c, early)).body).toMatchObject({ registered: true, conflict: null });
    const away = c.slaim.store.getMachine("m1");
    expect((await answer(c, early, "approve")).body.state).toBe("failed");
    expect(c.slaim.store.getMachine("m1")).toEqual(away);
    expect(c.executor.hostKeys.size).toBe(0);

    worker.reachable = true;
    const probe = vi.spyOn(c.executor, "probe");
    const { text: code } = await ask(c, { hostKey: key("B") });
    expect((await answer(c, code, "approve")).body.state).toBe("joined");
    expect(probe.mock.calls).toEqual([[expect.objectContaining({ user: "special" }), key("B")]]);
    const { id, name, host, sshUser, labels, capCores, note } = before;
    expect(c.slaim.store.getMachine("m1")).toMatchObject({ id, name, host, sshUser, labels, capCores, note: "by day only", status: "ready", error: null });
    expect(note).toBe("by day only");
    expect(c.executor.hostKeys.get("m1:22")).toBe(key("B"));
    expect(c.slaim.store.listAudit(1)).toMatchObject([{ user: "admin", key: "machines.m1.hostKey", oldValue: "(replaced)", newValue: fingerprint(key("B")) }]);
    // The failures from before are forgotten: one more does not make it unreachable.
    worker.reachable = false;
    await c.tick();
    expect(c.slaim.store.getMachine("m1")!.status).toBe("ready");
  });

  it("is registered once, however many approve at the same time", async () => {
    const c = testCluster();
    c.executor.addWorker("a");
    c.executor.addWorker("b");
    const release = holdProbes(c);
    const { text: code } = await ask(c, { address: "a" });
    const { text: sameName } = await ask(c, { address: "b" });
    const first = answer(c, code, "approve");
    await vi.waitFor(async () => expect((await request(c, code)).body.state).toBe("checking"));
    expect((await outcome(c, code)).status).toBe(202);
    expect((await answer(c, code, "approve")).status).toBe(409);
    expect((await answer(c, code, "refuse")).status).toBe(409);
    // Another machine that wants the same name: the later one is asked about anew.
    const second = answer(c, sameName, "approve");
    await vi.waitFor(async () => expect((await request(c, sameName)).body.state).toBe("checking"));
    release();
    expect((await Promise.all([first, second])).map((r) => r.status)).toEqual([200, 409]);
    expect((await request(c, sameName)).body).toMatchObject({ state: "waiting", conflict: expect.stringContaining("named m1") });
    expect(c.slaim.store.listMachines()).toMatchObject([{ name: "m1", host: "a" }]);
    expect([...c.executor.hostKeys.keys()]).toEqual(["a:22"]);
  });

  it("does not come in the way of an admin who adds the same one by hand meanwhile", async () => {
    const c = testCluster();
    c.executor.addWorker("m1");
    const release = holdProbes(c);
    const { text: code } = await ask(c);
    const approved = answer(c, code, "approve");
    await vi.waitFor(async () => expect((await request(c, code)).body.state).toBe("checking"));
    const byHand = c.api("admin", "POST", "/api/admin/machines", { name: "m1", labels: ["mine"] });
    await vi.waitFor(() => expect(c.slaim.store.getMachine("m1")).toBeDefined());
    release();
    expect((await approved).status).toBe(409);
    expect((await byHand).status).toBe(201);
    expect((await request(c, code)).body).toMatchObject({ state: "waiting", registered: true });
    expect(c.slaim.store.listMachines()).toMatchObject([{ labels: ["mine"], status: "ready" }]);
  });

  it("asks again after a restart of the head", async () => {
    const c = testCluster();
    const { text: code } = await ask(c);
    await c.slaim.stop();
    const again = testCluster({ dataDir: c.dataDir });
    expect(await outcome(again, code)).toEqual({ status: 404, text: expect.stringContaining("Run the join command again") });
    expect((await request(again, code)).status).toBe(404);
    expect((await answer(again, code, "approve")).status).toBe(404);
    await again.slaim.stop();
  });
});

/**
 * Runs the script with `sh` against a head in this process, with stand-ins
 * for the commands that would need or change the real machine. The account
 * does not exist, so its "home" is a directory `~<account>` in `dir`.
 */
describe("the join script", () => {
  const ACCOUNT = "slaim-test-nobody";
  const servers: ServerType[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  async function newMachine({ hostName = "m7.lab.example", tailscale = "", os = "Linux" } = {}) {
    let c!: TestCluster;
    const state = { away: false };
    const server = serve({ fetch: (req) => (state.away ? new Response("down", { status: 502 }) : c.slaim.app.fetch(req)), hostname: "127.0.0.1", port: 0 });
    servers.push(server);
    await new Promise((r) => server.once("listening", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    c = testCluster({ config: { publicUrl: url } });
    await c.api("admin", "PUT", "/api/admin/settings/ssh", { user: ACCOUNT });
    const dir = tempDir();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const command = (name: string, script: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    command("id", "echo 0");
    command("uname", `[ "$1" = -s ] && echo ${os} || echo ${hostName}`);
    command("tailscale", tailscale ? `[ "$*" = "ip -4" ] && echo ${tailscale}` : "echo stopped >&2; exit 1");
    command("sleep", "exec /bin/sleep 0.05");
    for (const name of ["chown", "dseditgroup"]) command(name, "true");
    command("ssh-keyscan", "exit 1");
    const hostKey = join(dir, "host_key.pub");
    writeFileSync(hostKey, `${HOSTKEY} root@m7\n`);
    /** Starts the script; `link` is the code in the link it shows. */
    const run = async (...args: string[]) => {
      const script = ((await c.api(null, "GET", "/join.sh")).body as string)
        .replaceAll("/etc/ssh/ssh_host_ed25519_key.pub", hostKey)
        .replaceAll("/Applications/Tailscale.app", join(dir, "no-app"));
      let out = "";
      let err = "";
      const child = execFile("sh", ["-s", "--", ...args], { cwd: dir, env: { PATH: `${bin}:${process.env.PATH}` } });
      child.stdout!.on("data", (d) => (out += d));
      child.stderr!.on("data", (d) => (err += d));
      child.stdin!.end(script);
      const done = new Promise<{ code: number | null; out: string; err: string }>((r) => child.on("close", (code) => r({ code, out, err })));
      const link = () => vi.waitFor(() => out.match(new RegExp(`^  ${url}/join/(.{4}-.{4})$`, "m"))?.[1] ?? expect.fail(`no link in: ${out}${err}`), 5000);
      return { done, link, child };
    };
    return { c, state, dir, hostKey, command, run, prepared: () => existsSync(join(dir, `~${ACCOUNT}`)) };
  }

  it("prepares the account, shows the link and the machine, and waits for the approval through an outage", async () => {
    const m = await newMachine({ tailscale: "100.64.0.7" });
    m.c.executor.addWorker("100.64.0.7");
    const joining = await m.run();
    const code = await joining.link();
    expect(readFileSync(join(m.dir, `~${ACCOUNT}`, ".ssh/authorized_keys"), "utf8")).toBe("ssh-ed25519 AAAATEST slaim-head\n");
    m.state.away = true;
    await new Promise((r) => setTimeout(r, 300));
    m.state.away = false;
    expect((await answer(m.c, code, "approve")).body.state).toBe("joined");
    const { code: exit, out, err } = await joining.done;
    expect([exit, err]).toEqual([0, ""]);
    expect(out).toContain(`Account '${ACCOUNT}' is ready for slaim.\n`);
    expect(out).toContain("To add this machine as m7 at 100.64.0.7, open this link and log in as an admin:");
    expect(out).toContain(`The machine's SSH host key is ${fingerprint(HOSTKEY)}\n`);
    expect(out).toMatch(/\nThis machine is registered as m7, and slaim can use it\.\n$/);
    expect(m.c.slaim.store.getMachine("m7")).toMatchObject({ host: "100.64.0.7", port: 22, status: "ready" });
  });

  it("asks at the host name without Tailscale, and as told with --name and --address; an approval works without it", async () => {
    const m = await newMachine();
    m.c.executor.addWorker("m7.lab.example");
    m.c.executor.addWorker("gate");
    for (const args of [[], ["--address", "gate:2222", "--name", "inner"]]) {
      const joining = await m.run(...args);
      const code = await joining.link();
      joining.child.kill();
      await joining.done;
      expect((await answer(m.c, code, "approve")).body.state).toBe("joined");
    }
    expect(m.c.slaim.store.listMachines()).toMatchObject([{ name: "inner", host: "gate", port: 2222 }, { name: "m7", host: "m7.lab.example", port: 22 }]);
  });

  it("fails and says so when the machine is refused, cannot be used, or the head was restarted", async () => {
    const m = await newMachine();
    const refused = await m.run();
    await answer(m.c, await refused.link(), "refuse");
    expect(await refused.done).toMatchObject({ code: 1, err: "An admin refused to add this machine.\n" });

    const unusable = await m.run();
    await answer(m.c, await unusable.link(), "approve");
    expect(await unusable.done).toMatchObject({
      code: 1, err: expect.stringMatching(/^slaim cannot use this machine, so nothing was changed\.\nAn admin can read the reason on the page behind the link\.\nIs the SSH server.* on.*--address HOST\[:PORT\]\nThen run the command again for a new link\.\n$/),
    });

    const orphan = await m.run();
    await orphan.link();
    m.c.slaim.app = testCluster().slaim.app;
    expect(await orphan.done).toMatchObject({ code: 1, err: expect.stringContaining("the head was restarted meanwhile. Run the join command again") });
  });

  it("stops waiting an hour after it showed the link, however long each request takes", async () => {
    const m = await newMachine();
    // Each look at the clock finds it 1000 seconds later.
    m.command("date", `[ "$*" = +%s ] && echo x >> clock && echo $(($(wc -l < clock) * 1000))`);
    const { code, out, err } = await (await m.run()).done;
    expect(out).toContain("/join/");
    expect([code, err]).toEqual([1, "The link has expired. Run the same command again for a new one.\n"]);
    expect(readFileSync(join(m.dir, "clock"), "utf8")).toBe("x\n".repeat(5)); // the start, three requests, the end
  });

  it("does not say why slaim cannot use the machine, which could tell how it is registered; the admin's page does", async () => {
    const m = await newMachine();
    m.c.executor.addWorker("m7.lab.example");
    await m.c.addMachine("m7", {}, { host: "m7.lab.example", sshUser: "special" });
    // As ssh puts it.
    m.c.executor.probe = async ({ host, user }) => Promise.reject(new Error(`command on ${host} failed (exit 255): ${user}@${host}: Permission denied (publickey).`));
    const joining = await m.run();
    const code = await joining.link();
    const approved = await answer(m.c, code, "approve");
    expect(await outcome(m.c, code)).toEqual({ status: 422, text: "slaim cannot use this machine, so nothing was changed." });
    const { code: exit, out, err } = await joining.done;
    for (const leak of ["special", "Permission denied", "exit 255"]) expect(out + err).not.toContain(leak);
    expect(exit).toBe(1);
    expect(err).toContain("An admin can read the reason on the page behind the link.");
    for (const { body } of [approved, await request(m.c, code)]) {
      expect(body).toMatchObject({ state: "failed", registered: true, reason: expect.stringContaining("special@m7.lab.example: Permission denied") });
    }
  });

  it("says so when the head refuses the name, or does not answer at all", async () => {
    const m = await newMachine();
    expect(await (await m.run("--name", "a b")).done).toMatchObject({ code: 1, err: expect.stringContaining('no machine named "a b"') });
    m.state.away = true; // a proxy answers in its place
    expect(await (await m.run()).done).toMatchObject({ code: 1, err: expect.stringMatching(/^The head at \S+ did not answer \(HTTP status 502\)\. Run the same command again later\.\n$/) });
    m.command("curl", "exit 7");
    expect(await (await m.run()).done).toMatchObject({ code: 1, err: expect.stringMatching(/ did not answer\. Run/) });
  });

  it("asks for the SSH server first when there is no host key, and changes nothing", async () => {
    const m = await newMachine({ os: "Darwin" });
    execFileSync("mv", [m.hostKey, `${m.hostKey}.later`]);
    const early = await (await m.run()).done;
    expect(early).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/no SSH host key.*turn on Remote Login .*then run the same command again/) });
    expect(m.prepared()).toBe(false);
    // macOS makes the keys when the first connection arrives.
    m.command("ssh-keyscan", `mv '${m.hostKey}.later' '${m.hostKey}'`);
    const joining = await m.run();
    await answer(m.c, await joining.link(), "refuse");
    expect((await joining.done).code).toBe(1);
  });

  it("only prepares the account with --account-only", async () => {
    const m = await newMachine({ os: "Darwin" });
    const prepared = await (await m.run("--account-only")).done;
    expect(prepared).toMatchObject({ code: 0, err: "", out: expect.stringMatching(/is ready for slaim\.\nReminder: turn on Remote Login[^]*Now register this machine on the slaim admin page\.\n$/) });
    expect(prepared.out).not.toContain("/join/");
  });

  it("refuses arguments it does not know, before it changes anything", async () => {
    const m = await newMachine();
    for (const args of [["x"], ["--nmae", "x"], ["--name"], ["--name", "x", "--address"]]) {
      expect(await (await m.run(...args)).done, args.join(" ")).toMatchObject({ code: 2, out: "", err: expect.stringContaining("The arguments are") });
    }
    expect(m.prepared()).toBe(false);
  });

  it("quotes what the head puts into it", () => {
    expect(joinScript("https://head.test/it's", "slaim", "ssh-ed25519 AAAA slaim-head")).toContain(`head='https://head.test/it'\\''s'`);
  });
});
