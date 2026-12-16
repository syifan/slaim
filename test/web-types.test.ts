import { expectTypeOf, test } from "vitest";
import type * as Web from "../web/src/api/types.ts";
import type { DeviceCode, LoginResult } from "../src/auth.ts";
import type * as Db from "../src/db.ts";
import type { OutputFile } from "../src/executor/types.ts";
import type { SchedulerParams } from "../src/scheduler.ts";
import type { SettingsView } from "../src/settings.ts";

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
  expectTypeOf<Web.Policy>().toEqualTypeOf<Db.Policy>();
  expectTypeOf<Web.Reservation>().toEqualTypeOf<Db.ReservationRow>();
  expectTypeOf<Web.AgentRequest>().toEqualTypeOf<Db.Request>();
  expectTypeOf<Web.AgentChange>().toEqualTypeOf<Db.AgentLogEntry>();
  expectTypeOf<Omit<Web.AgentRun, "changes">>().toEqualTypeOf<Db.AgentRun>();
  expectTypeOf<Web.FileEntry>().toEqualTypeOf<OutputFile>();
  expectTypeOf<Web.SchedulerParams>().toEqualTypeOf<SchedulerParams>();
  expectTypeOf<Web.Settings>().toEqualTypeOf<SettingsView>();
  expectTypeOf<Web.AuditEntry>().toEqualTypeOf<Db.AuditEntry>();
  expectTypeOf<Web.DeviceCode>().toEqualTypeOf<DeviceCode>();
  expectTypeOf<Web.LoginResult>().toEqualTypeOf<LoginResult>();
  // The views the API builds on top of the stored rows (src/api.ts).
  type MachineUse = "capacity" | "runningTasks" | "usedCores" | "usedMemoryMb" | "scheduledMemoryMb" | "usedGpus";
  expectTypeOf<Omit<Web.Machine, MachineUse>>().toEqualTypeOf<Db.Machine>();
  expectTypeOf<Omit<Web.MemoryGroup, "scheduledMb" | "mismatch">>().toEqualTypeOf<Db.MemoryGroup>();
});
