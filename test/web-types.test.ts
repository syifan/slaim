import { expectTypeOf, test } from "vitest";
import type * as Web from "../web/src/api/types.ts";
import type { AdminSettings } from "../src/api.ts";
import type { DeviceCode, LoginResult } from "../src/auth.ts";
import type * as Db from "../src/db.ts";
import type { OutputFile } from "../src/executor/types.ts";
import type { JoinRequestView } from "../src/join.ts";
import type { NotificationsView } from "../src/notifier.ts";
import type { AgentStatus } from "../src/policy/engine.ts";
import type { SchedulerParams } from "../src/scheduler.ts";
import type { SourceView } from "../src/sources.ts";
import type { Attention, ClusterSummary, MachineView, SlurmView } from "../src/views.ts";

/**
 * The website keeps its own copy of the API's types, because the server's
 * files import Node modules. This fails the type check (`npm run typecheck`)
 * when a copy no longer matches the server.
 */
test("the website's API types match the server's", () => {
  expectTypeOf<Web.User>().toEqualTypeOf<Db.User>();
  expectTypeOf<Web.Token>().toEqualTypeOf<Db.Token>();
  expectTypeOf<Web.Job>().toEqualTypeOf<Db.JobSummary>();
  expectTypeOf<Web.Task>().toEqualTypeOf<Db.Task>();
  expectTypeOf<Web.TaskEvent>().toEqualTypeOf<Db.TaskEvent>();
  expectTypeOf<Web.Session>().toEqualTypeOf<Db.Session>();
  expectTypeOf<Web.Message>().toEqualTypeOf<Db.Message>();
  expectTypeOf<Web.Wakeup>().toEqualTypeOf<Db.Wakeup>();
  expectTypeOf<Web.AgentChange>().toEqualTypeOf<Db.AgentLogEntry>();
  expectTypeOf<Web.AgentRun>().toEqualTypeOf<Db.AgentRun>();
  expectTypeOf<Web.AgentRunDetail>().toEqualTypeOf<Db.AgentRunDetail>();
  expectTypeOf<Web.WaitingKind>().toEqualTypeOf<Db.WaitingKind>();
  expectTypeOf<Web.JobBriefing["briefing"]>().toEqualTypeOf<ReturnType<Db.Store["briefingsShown"]>>();
  expectTypeOf<Web.AgentStatus>().toEqualTypeOf<AgentStatus>();
  expectTypeOf<Web.FileEntry>().toEqualTypeOf<OutputFile>();
  expectTypeOf<Web.SchedulerParams>().toEqualTypeOf<SchedulerParams>();
  expectTypeOf<Web.Settings>().toEqualTypeOf<AdminSettings>();
  expectTypeOf<Web.AuditEntry>().toEqualTypeOf<Db.AuditEntry>();
  expectTypeOf<Web.DeviceCode>().toEqualTypeOf<DeviceCode>();
  expectTypeOf<Web.LoginResult>().toEqualTypeOf<LoginResult>();
  expectTypeOf<Web.JobCounts>().toEqualTypeOf<Db.JobCounts>();
  expectTypeOf<Web.JobProgress>().toEqualTypeOf<Db.JobProgress>();
  expectTypeOf<Web.UsageSample>().toEqualTypeOf<Db.UsageSample>();
  expectTypeOf<Web.MachineHistory>().toEqualTypeOf<Db.MachineHistory>();
  expectTypeOf<Web.FailingJob>().toEqualTypeOf<Db.FailingJob>();
  expectTypeOf<Web.WaitingJob>().toEqualTypeOf<Db.WaitingJob>();
  expectTypeOf<Omit<Web.ClusterSummary, "attention">>().toEqualTypeOf<Omit<ClusterSummary, "attention">>();
  expectTypeOf<Attention["kind"]>().toEqualTypeOf<Web.Attention["kind"]>();
  expectTypeOf<Extract<Web.Attention, { kind: "machines" }>>().toEqualTypeOf<Extract<Attention, { kind: "machines" }>>();
  expectTypeOf<Extract<Web.Attention, { kind: "failures" }>>().toEqualTypeOf<Extract<Attention, { kind: "failures" }>>();
  expectTypeOf<Extract<Web.Attention, { kind: "waiting" }>>().toEqualTypeOf<Extract<Attention, { kind: "waiting" }>>();
  expectTypeOf<Extract<Web.Attention, { kind: "agent" }>>().toEqualTypeOf<Extract<Attention, { kind: "agent" }>>();
  expectTypeOf<Web.TaskSource>().toEqualTypeOf<SourceView>();
  expectTypeOf<Web.Notifications>().toEqualTypeOf<NotificationsView>();
  expectTypeOf<Web.JoinRequest>().toEqualTypeOf<JoinRequestView>();
  // The views the API builds on top of the stored rows (src/api.ts).
  type MachineUse = "capacity" | "runningTasks" | "usedCores" | "usedMemoryMb" | "scheduledMemoryMb" | "usedGpus" | "queue" | "inSlurm";
  expectTypeOf<Omit<Web.Machine, MachineUse>>().toEqualTypeOf<Db.Machine>();
  expectTypeOf<Web.Machine["inSlurm"]>().toEqualTypeOf<MachineView["inSlurm"]>();
  expectTypeOf<Web.SlurmCluster>().toEqualTypeOf<Db.SlurmCluster>();
  expectTypeOf<Web.SlurmView>().toEqualTypeOf<SlurmView>();
  expectTypeOf<Web.SlurmAccess>().toEqualTypeOf<Db.SlurmAccess>();
  expectTypeOf<Omit<Web.MemoryGroup, "mismatch">>().toEqualTypeOf<Db.MemoryGroup>();
});
