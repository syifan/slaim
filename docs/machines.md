# Machines

A machine is a Linux or macOS computer that Slaim reaches over SSH. It needs nothing
installed beyond sshd, a POSIX shell and common tools (curl, ps, tar). Each machine has
a queue, which the [policy agent](policy-agent.md) fills, and starts the tasks of that
queue as they fit. A partition of a Slurm cluster can be a machine as well: see
[Slurm clusters](slurm.md).

## Add a machine

Run the join command, which Admin > Machines shows too, on each new machine.
Its SSH server must be on; on macOS that is Remote Login (System Settings >
General > Sharing).

```sh
curl -fsSL https://<head>/join.sh | sudo sh
```

It creates the service account (default `slaim`), installs the head's public
key, shows a link and waits. Open the link on any device, log in as an admin,
compare the SSH host key with the one in the terminal, and approve. The head
then connects to the machine and probes it. If Slaim can use it, it is
registered and ready at once; if not, nothing is changed, and the page says
why. The command says only that it failed, as the reason can tell how a machine
is registered. Run it again for a new link then. A link works for an hour, and
not beyond a restart of the head. Stopping the command does not matter: the
link still works.

### Name and address

The machine joins under its host name up to the first dot, and at its Tailscale
IPv4 address if it has one, else at its host name. The port is 22, whatever the
head's `~/.ssh/config` says. To choose others:

```sh
curl -fsSL https://<head>/join.sh | sudo sh -s -- --name m1 --address m1.lab:2222
```

The head uses the system `ssh`, so host aliases from the head account's
`~/.ssh/config` and Tailscale names work as machine addresses.

### The machine's host key

From then on the head accepts only the SSH host key that the machine reported,
also if the extra `ssh` arguments switch that check off or name other files. It
keeps the key in `host_keys/` in its data directory, even when the machine is
removed. After a machine was installed anew, run the join command there again:
once approved, the new host key takes the place of the old one, and the machine
keeps its labels, limits and note. The command sets up the default account only:
if the machine is registered with an SSH user of its own, create that account
and authorise the head's public key for it first.

### Add a machine by hand

To give a machine labels, or to limit from the start how much of it Slaim may use,
add it by hand. Run the command with `--account-only`, which creates the account and
does not ask to join, then fill in the form under "Add it by hand" in Admin >
Machines. The head trusts the host key that such a machine shows at the first
connection, unless it has a key on record for the address from an earlier join:
then only that one is accepted, and only the join command replaces it.

## SSH user and work directory

A machine gets the SSH user and work directory that are the defaults at that
moment (Admin > SSH defaults), unless you give it its own. To change them
later, use "SSH settings" on the machine's page. That works only while the machine is
idle: drain it and wait for its tasks. The machine is then probed with the new
values; files of earlier tasks stay where they were written.

## Limits

Every user sees on a machine's page how much of it Slaim may use. An admin can change
that at any time, there or in Admin > Machines (`PUT /api/admin/machines/<name>/limits` with `capCores`,
`capMemoryMb` and `capGpus`, each a number, or null for all there is). It counts
at once, and the policy agent is told. A task starts only if the cores and GPUs that it
declares and the memory that is booked for it fit within the limits, whatever the agent
decides, so a bound that must not depend on an LLM belongs here. What a running program
really takes is not bound by them.
A lower limit stops nothing: running tasks go on, and new ones start once there is room
below it. Pending tasks that are too large for it go back to the global queue.

## The machine's queue

Each machine has a queue, which the policy agent fills from the global
queue and may take tasks back from. The machine starts the tasks of its queue
in their order as they fit; a task that fits goes before one ahead of it
that does not fit yet. It fits if the tasks that run there leave it its cores, its GPUs
and the memory that the agent booked for it, and if the machine as measured, other
processes included, is not too loaded and has enough free memory and disk. A share of
the memory is always kept free (see [Memory](how-tasks-run.md#memory)).

The agent refuses to put there what can never run on
the machine (another OS, architecture or labels than the job asks for, or
more cores, memory or GPUs than the machine has for tasks; free disk changes,
so a task that needs more than is free waits until it is).

The queues have no size limit: the agent gives each machine enough work to last until it
runs again and much to spare, an hour or more. What is beyond that waits
in the global queue, from where it can still go to any machine. A machine's page
shows its queue: its tasks, the cores they declare, and how long the oldest has waited.

## How busy the machines are

The Machines page shows all machines side by side, each with its cores and
memory over the last six hours: what Slaim scheduled there and what the whole
machine measured, other processes included. A machine's page shows the last
day. The head records these every 5 minutes and keeps them for 7 days
(`GET /api/machines/history`).

## Notes on machines

A machine can have a note, in plain language: "Note" in the menu on the
machine's page. Every user sees it there, and the policy agent keeps to it as to
the [global note](policy-agent.md#the-global-note): write there what holds for this
machine only, e.g. "someone works at it during the day, use it only from 8 pm to 8 am".
If an admin says such a thing in a session, the agent may write it into the note itself.

For times at which nobody's tasks may start on a machine the agent takes the
tasks out of its queue, by a wake-up it schedules for that time, and puts
them back later. Tasks that run when such a time begins are not stopped.

## Drain a machine

Draining a machine (on its page) makes it start nothing more from its
queue; what runs there finishes. Its pending tasks stay in the queue until
the agent takes them back to the global queue.

## When a machine has a problem

A machine gets tasks only while it is `ready`, which takes a successful probe
(the probe also measures its load and free memory).

If a task cannot be started on a machine (for example its disk is full), the machine
goes into the `error` state with the message shown on the website; the head probes it
again every few minutes (Admin > Monitor), and "Probe" on the machine's page does so
at once.

A machine that stops answering is `unreachable`; when it answers again it is probed
before it is used. It keeps its queue; its running tasks go back to the global queue
for a new attempt, and the agent is told.

## Remove a machine

Drain it on its page, wait for its tasks, remove it. Slaim refuses while it still has
cancelled or requeued tasks to kill there (it does so when it next reaches the machine);
for a machine that is gone for good, the page then offers to force the removal
(`DELETE /api/admin/machines/<name>?force=true`).
