# Architecture

The code described here is being built one item at a time, so a piece in this file may not exist
yet. This file is the design every item builds to.

This repository holds the workflow engine's backend. The engine owns every piece of work handed to
the coding seats and one-shot workers that run on a separate laptop. When a job arrives, from a
person's request, from one seat asking another, from a schedule or from an alert, the engine records
it, works out whether it can start, picks who does it, hands it out, checks the result with code,
and records what happened. The seats and workers do the thinking and the writing. The engine does
the bookkeeping and the checking.

## The shape

The engine is one TypeScript service running in a container on a small virtual machine, with one
PostgreSQL 18 database beside it. Everything it knows lives in that database, which this file calls
the record. It is built on DBOS, a library that stores each step of a workflow in PostgreSQL so that
a workflow cut off by a crash resumes at the step it was on instead of starting over.

The engine never talks to a seat or a worker directly. A separate program on the laptop, in the
sibling repository `workflow-engine`, does that. Its relay reads the engine's outbox, which is a
table of jobs waiting to be delivered, and turns each entry into a ticket on OpenRig's queue.
OpenRig is the routing layer that delivers a ticket to a seat or starts a one-shot worker for it.
When the work ends, the laptop program writes a receipt into the engine's inbox, and the engine
checks that receipt, decides whether the job is done, and moves on. The laptop program reaches the
database over the tailnet, a private network between the machines, with a login that can do almost
nothing else.

The engine also talks to GitHub. It mirrors each job's state onto project boards, polls those boards
for card moves, reads pull requests and issues when it needs them, and files incident and tech-debt
issues.

This diagram shows the containers and what passes between them.

```mermaid
flowchart TB
  subgraph laptop["Laptop"]
    seats["Seats and one-shot workers"]
    openrig["OpenRig queue"]
    lp["Laptop program:<br/>relay, runner, request command"]
  end
  subgraph vm["Engine's virtual machine"]
    engine["Engine<br/>this repository"]
    pg[("PostgreSQL 18:<br/>the record")]
  end
  bao["OpenBao:<br/>secrets"]
  gh["GitHub:<br/>links, issues, boards"]

  seats -- "close tickets" --> openrig
  openrig -- "tickets and results" --> lp
  lp -- "pulls the outbox, writes receipts<br/>to the inbox, over the tailnet" --> pg
  engine -- "jobs, links, steps, facts" --> pg
  engine -- "signs in at start,<br/>reads its credentials" --> bao
  engine -- "writes the mirror, polls the boards" --> gh

  classDef dev fill:#1f4e79,stroke:#9cc3e6,color:#ffffff
  classDef house fill:#385723,stroke:#a9d18e,color:#ffffff
  classDef outside fill:#7f3f00,stroke:#f4b183,color:#ffffff
  class seats,openrig,lp dev
  class engine,pg house
  class bao,gh outside
```

### How one job moves

The engine writes a job and its outbox entry in one database transaction. A trigger on the outbox
table sends a PostgreSQL `NOTIFY` when that transaction commits, which wakes the relay at once; the
relay also polls on a timer in case a notification is missed. The relay creates the OpenRig ticket
with a queue id derived from the outbox entry, so a repeated create returns the same ticket instead
of making a second one. The outbox entry freezes the ticket's body and options when it is written,
and a ticket that comes back different from that snapshot is held for the engine to resolve, never
recorded as delivered.

When the work ends, the laptop program writes a receipt to the inbox. A receipt is identified by its
ticket and its delivery attempt, and a repeat of a receipt with different content is refused. The
engine checks the receipt against a delivery it knows about, then consumes it in one transaction
together with the job's move, the job's new history row, the next outbox entry and a record that a
continuation is pending. A continuation is the workflow that carries on after outside work comes
back. It starts only after that transaction commits, and it is keyed by the receipt, so a repeated
hand-back runs it once. If the commit fails, the receipt stays unconsumed and the whole hand-back is
retried. If the continuation dies after the commit, it is restarted from the pending record under
the same key, and DBOS resumes it.

A workflow never waits on DBOS's own message receive for outside work, because parking a waiting
workflow is only in DBOS's paid edition. The waiting step is a row in the engine's own table, and
the continuation picks the work up again.

### The database and its logins

The database has two schemas. DBOS keeps its own tables in a schema named `dbos`, and the engine's
tables sit in a schema of their own beside it. Four logins reach the database, and each one's
rights are the real limit on what a mistake or a compromise can do:

- `engine_migrate` owns both schemas and is the only login that changes table shapes or grants. It
  is used only by the one-shot migration unit.
- `engine_runtime` is the engine's everyday login. It can read the engine's tables and add rows, but
  it can never update or delete a history, step or model-call row. It may update and delete rows in
  the `dbos` schema, because DBOS updates its own workflow and queue rows. On the job table it may
  update one column only, `lock_token`, which holds nothing and exists so that this login can take a
  row lock with `SELECT ... FOR UPDATE` and claim jobs with `SKIP LOCKED`; PostgreSQL grants a row
  lock only to a login that may update at least one column of the row.
- `engine_inbox` is the laptop program's login. It can fill in the relay's delivery fields on outbox
  entries and add rows to the inbox of requests and receipts, and nothing else. It never writes
  history, so a compromised laptop cannot forge an approval or a completion.
- `engine_backup` reads every schema for the nightly dump and writes nothing. Default privileges
  make each table a later migration creates readable to it with no extra grant.

The migrations set these grants themselves. They do not use the `applicationRole` option of
`DBOS.migrate`, because that option grants every right on DBOS's tables.

## The pieces

The table lists the pieces version 1 builds, in dependency order: each piece depends only on
pieces above it in the table.

| Piece | Responsibility | Interface | Depends on | How it fails | Must not |
|---|---|---|---|---|---|
| Packets | Define every message that crosses the engine's edge: the job and answer schemas, facts and evidence, the amendment request, the "discovered" list of new work found during a job, the usage-limit outcome, the receipt and the clone request | TypeBox schemas and their static types in `src/packets/`, each imported from the file that defines it; `checkRecord`, `checkJob` and `checkAnswer`, which return the typed packet or Ajv's reasons; `checkReceipt`, which returns exactly one outcome state; `receiptIdentity` and `receiptsAgree`; `checkStructuredOutputLimits`; and, in a later item, the schemas published as JSON for the laptop program to pin by commit | TypeBox, Ajv | Validation returns a refusal with Ajv's reasons. A missing, refused or truncated answer is a normal outcome, not an exception | Touch the database or the network, or check `format` by trusting a harness's own schema enforcement |
| Migration unit | Apply the numbered schema change files in order, set every grant, and record the schema version | `node src/cli/migrate.ts [directory]`, a one-shot command run before the engine starts, as `engine_migrate`. It reads the server from `ENGINE_DATABASE_HOST`, `ENGINE_DATABASE_PORT` and `ENGINE_DATABASE_NAME`, and its own credential from the file `engine-migrate-password` in `$CREDENTIALS_DIRECTORY`. The directory defaults to the repository's `migrations/` | PostgreSQL, the schema change files, `DBOS.migrate` for DBOS's tables | Exits 2 when a setting, the credential or the directory is missing, before connecting. Exits 1 when the database's version is newer than the files, or when a migration fails. A failed file is rolled back whole, with its version row, and the engine stays stopped | Run inside the engine's process, or run as any other login |
| Engine start | Check the schema version against the highest numbered file, then configure DBOS with the fixed application version and migrations off, and launch it | `startEngine({ databaseUrl, migrationsDir? })`, given the everyday login's connection | PostgreSQL, the schema change files, DBOS | Rejects before DBOS is configured when the version is missing or differs, naming both | Run migrations, or create or change any table |
| The record | Store jobs, work items, deliveries and attempts with `uuidv7()` ids, and every change of state as a new history row with a per-job sequence number; derive the current state from the latest history row; make every move in one transaction under the job's row lock, through the one code path that checks allowed transitions | `withTransaction(client, work)`, which hands its callback the only transaction value; `createWorkItem`, `createJob`, `createDelivery` and `moveJob(tx, jobId, to, reason?)`, the one code path that changes a job's state; `currentState` and `jobHistory`. Every one of them takes the transaction value | PostgreSQL, Packets | A move the state rules don't allow throws a `RecordRefusal` with one of four exact messages, and its whole transaction rolls back. A second move on the same job waits on the row lock and is then checked against the state the first one wrote | Update or delete a history row; keep a separately edited state column; let a job have more than one current attempt, which a unique index forbids |
| Links | Store "blocks", "part of" and "note only" links between jobs, one link added at a time | Add and remove link functions; a query for a job's blockers and parts | The record | Adding a link that would close a loop is refused, found with the recursive query's `CYCLE` mark | Add several links in one call, or treat "note only" as blocking |
| Step log | Append each workflow step and each model call to the record, with later labels added as new rows | Append functions; read functions for a job's steps and calls | The record | A failed append fails the step, and DBOS re-runs it under the same id | Update or delete a row |
| Facts and the settled gate | Record facts and fact runs, each with its kind (a design fact or an acceptance test), its machine and its saved output; decide whether a design is settled; raise trap questions from trigger words in a build spec and map each command, path, flag, port and version in the spec to a fact or a test case | Record functions for facts and runs; a gate function that returns settled or a list of every reason it isn't | The record | The gate refuses a behaviour fact run on a machine other than its target, one with no saved output, a proof planned for during the build, a run with no kind, and an acceptance test with no stand-in proof that is itself a passing design fact | Count acceptance tests toward "settled"; dispatch work |
| Ownership | Give each job its owner from the owners table and the job's source, and record the trigger apart from the kind | A function from a job's source and kind to its owner | The record, the owners table in configuration | A job whose owner can't be found is refused at creation | Hard-code an owner in code |
| Dispatch and admission | Compute the ready list and its fixed sort; refuse two jobs that touch the same paths, decision numbers or machines at once; claim a job atomically; admit it into a free slot under the rails; ask for a clone of a busy owner when admission allows one | A dispatch step run by the engine's loop, and the rails as configuration: slots per role, builders per owner, concurrent builder sessions, one laptop mutation run, the local-model queue | The record, Links, Ownership | A claim checks the job's latest history row again after taking the lock, and drops the job when another claimer got there first. A job with no free slot stays ready | Claim without `SKIP LOCKED`; take a slot outside the claim's transaction |
| Outbox and hand-back | Write each delivery's outbox entry with its frozen body, derive its queue id, accept requests and receipts from the inbox, check each receipt against its delivery and attempt, and consume it with the job's move, its history row, the next outbox entry and the pending continuation in one transaction | The outbox table and its `NOTIFY` trigger, read by the relay; the inbox table, written by the relay; a consume function | The record, Packets, Dispatch and admission | A receipt for an unknown delivery, or a repeat with different content, is refused. A failed commit leaves the receipt unconsumed for a retry | Let anything but the outbox reach the relay; start a continuation before its transaction commits; let the inbox login's rows become history without the engine's check |
| Done-checks | Run the done-check for each of the thirteen job kinds; resolve gate jobs with typed conditions; close decision jobs only with who decided, on what basis and the decision number; turn "input required" into a blocking job and re-issue the work after it; close a parent when its parts close; give a dropped blocker one unresolved state with one choice for all its dependents | The continuation workflows started from pending hand-backs; one check function per job kind | The record, Links, Ownership, Outbox and hand-back | A check that fails records the outcome on the attempt and leaves the job open for routing. A dropped blocker waits in its unresolved state and shows in the blocked view | Trust a worker's own claim of success without running the check; create a decision job per dependent of a dropped blocker |
| Routing | Pick each attempt's harness, tier and effort from the routing table; climb the cascade only on checks that were executed, effort before tier; re-route a usage-limit outcome to the other harness; stop at the budget cap, which is the round limit; turn an apply's next rung into a decision job | A function from a job and its attempts to the next attempt's route | The record, Done-checks, Ownership, the routing table in configuration | A job past its budget cap goes to its owner as a decision job | Climb on an unexecuted or skipped check; climb an apply by itself |
| Stall sweep | Mark a running job stalled when its heartbeats stop; at every start, reconcile each open ticket's row, its run's end state from `rig exec status`, any receipt and the job's done-check; raise recovery jobs | A sweep run at start and on a timer | The record, Outbox and hand-back, Done-checks, Routing | A ticket with no result anywhere is held as uncertain, keeps its slot, and goes to its owner for a done-check or an investigation | Retry an uncertain job by itself; retry an apply ever |
| OpenBao sign-in | Sign in to OpenBao at start with the AppRole secret id held in a systemd encrypted credential, and read the runtime database password and the GitHub token | A start-up function that returns the credentials and renews them within their lifetime | OpenBao, systemd's credential directory | Fails closed: the engine refuses to start, with a clear error, when the sign-in or a read is refused, and comes back when the credentials are re-issued | Read a secret from the environment, a file in the repository or the migration's credential |
| Board poll | Read card events with a cursor and a replay key; ignore moves made by the machine account and by GitHub's own automation account; read card history to prove the approver made a move; count an Approved move only for the change revision current when it was made; read issue state live from GitHub | A poll step run by the engine's loop | OpenBao sign-in, the record | A move whose time is too close to a revision's freezing to put them in order is refused as ambiguous, and the approver moves the card again. A failed poll leaves the cursor where it was | Write any board field; count a move whose actor isn't the approver |
| Board mirror | Write the "blocked by" links and the board cards from the record, one card per piece of work, its statuses and fields computed from job states, within the GraphQL budget | A mirror step run by the engine's loop, after the poll | Board poll, Done-checks, the record | A refused write is retried on the next run, and the record stays the truth | Run without the poll; write or reset the Approved field; let anything but the mirror write a board field |
| GitHub filer | File tech debt from recorded review verdicts, and raise the bot token's expiry alert 30 days ahead | A filing step called by Done-checks and Scheduled triggers | OpenBao sign-in, Done-checks | A refused filing is recorded and retried | Write a private path or a note reference into a public repository |
| Build loop pipeline | Run the build loop as jobs: its steps as job kinds and its limits as settings; refuse two laptop mutation runs at once, amending a pushed commit, editing a frozen spec mid-build, and a fix round without its mutation proof; close out a build after its checks pass, in merge order by the touches check, with conflicts that need judgement turned into a build job for the owner | Job kinds and settings in configuration | Done-checks, Routing, OpenBao sign-in | A refused rule fails the job with the rule named | Copy a pull request's mergeability, reviews or CI state into the record; count a close-out before every required check and review has a fresh result on the new head commit; merge |
| Seat requests | Turn a request from one seat into an answer job routed to its owner and checked against its schema | Requests read from the inbox | Outbox and hand-back, Ownership, Packets | A request that fails its schema is refused back to its sender | Let a seat create a job for another seat by any other path |
| Incident route | Run an incident's six jobs: triage with read-only diagnosis fanned out and merged, propose, the approval gate, apply, watch and record, with the two closing checks | Job kinds and their workflows | Done-checks, Stall sweep, OpenBao sign-in, Board mirror, Board poll | An apply whose watched run overruns or disappears with no end line is recorded as uncertain and raised to the service owner | Apply anything but the frozen revision the approval names, checked by its hash just before apply; let alert, log or page text become a later job's instruction |
| Measures and status | Keep seat activity over time and filtered telemetry; compute work in progress, throughput, age, cycle time, blocked time, time waiting on a person and idle capacity from committed history; write the weekly status with code choosing On track or At risk | Query functions for each measure; a status function | The record, Outbox and hand-back | When the model service isn't serving, the status goes out without its one-sentence summary | Read uncommitted history; keep telemetry before it is filtered |
| Scheduled triggers | Run the weekly status and the bot token's expiry check on DBOS scheduled workflows | Two schedules created with `DBOS.createSchedule` and `automaticBackfill: true` | Measures and status, GitHub filer | A schedule missed while the engine was down runs at the next start | Add a schedule beyond these two in version 1 |
| Deploy | Build the container image and its podman quadlet files, run the migration unit before the engine, stop cleanly on SIGTERM inside the stop timeout, and provide the nightly `pg_dump` command | The image, the quadlet units and the dump command | Migration unit, OpenBao sign-in | A step that can't finish before the stop deadline is interrupted, and DBOS re-runs it at the next start under its own side-effect id | Carry a secret or a deployment's own values in the image; run the dump as any login but `engine_backup` |

## Rules every piece follows

- **The pieces form no cycle.** Each piece calls only pieces above it in the table. When a piece
  needs to act on something below it, it writes a row in the record and the lower piece reads it.
  For example, the outbox records a pending continuation and the done-check piece starts it. A
  piece that grows a second responsibility is a design problem to settle, not a place to add more.
- **History is append-only.** No history, step or model-call row is ever updated or deleted by any
  everyday login, and a test proves it against the real grants. The current state of anything is
  its latest history row.
- **Every side effect carries its own id.** DBOS runs a step at least once and re-runs the step that
  was cut off, so a create, a write to GitHub or a ticket must be safe to repeat with the same id.
- **Only the outbox reaches the relay, and only the inbox comes back.** No other piece writes to the
  laptop program's tables or reads from OpenRig.
- **Nothing but the board mirror writes a board field,** and nothing ever writes Approved.
- **GitHub's own state is read live.** Mergeability, reviews and CI results are read from GitHub
  when needed and never copied into the record.
- **Outside text is data.** Text from an alert, a log or a web page is posted as text and never
  becomes a later job's instruction.
- **Local models are optional.** The engine calls the model service by role name over HTTP and
  carries on without it when it is absent.
- **TypeScript 6 in strict mode on Node 22, run by Node's type stripping.** There is no build step
  that emits JavaScript, and `tsc --noEmit` checks the types. TypeScript stays on 6 because
  StrykerJS, the mutation tester, crashes on 7.
- **DBOS is registered without decorators.** Workflows and steps use `DBOS.registerWorkflow` and
  `DBOS.runStep`, and the application version is fixed so a restarted process resumes the same
  workflows.
- **Ajv is imported in its 2020-12 form,** as `import { Ajv2020 } from 'ajv/dist/2020.js'`, because
  the module resolution is `nodenext`.
- **Every dependency is pinned to an exact version** and audited, with the lockfile committed, and
  every CI action is pinned to a commit. New dependencies are added on purpose, one item at a time.
- **Only the one-shot migration unit changes the schema,** as `engine_migrate`. The engine starts
  with migrations off and refuses to run against a schema version it doesn't expect.
- **Secrets come only from OpenBao,** through the engine's sign-in. No password, token or secret id
  is in the repository, the image, an environment variable or a log line.
- **The repository is public.** It holds no private paths, no note references, no hostnames or
  addresses specific to a deployment, and no secret. Values specific to a deployment come from the
  deployment's own configuration.
- **Configuration is data in the repository.** The routing table, the owners table, the role slots
  and the rails are configuration files, not constants in code.
- **The packet schemas are a contract.** The laptop program pins them by commit, and a version
  mismatch is refused at start on both sides.
