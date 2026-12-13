# The desk

`/desk/` is a content page in three numbered steps, on the same reading surface and tokens as the
other content pages. Its markup is in `src/pages/desk/index.astro` and reads in full without script:
the inspector shows a recorded run and the timing bars show recorded times. `src/desk/desk.ts`
unhides the controls and binds them to `src/desk/pane-modes.ts`.

1. **Run a search.** A form with the search words (default "world record"), Run search, and a Stop
   button that appears while Clpr is starting or running. The hint under it gives the measured
   download and peak memory from the recording.
2. **See what happened.** The inspector's Response, SQL, Timing, Wire and Plan tabs, described in
   [search-inspector.md](search-inspector.md). They show the recorded run until a search answers,
   and again after Stop.
3. **Why the index matters.** The benchmark: Run the benchmark, a Stop button while it runs, the
   timing bars, and a folded psql session, startup log and database counters.

"Under the hood" folds the Clpr build's commit, date, size, Go version and CI run, and the recording's
provenance, cost and fingerprint ([clpr-recording.md](clpr-recording.md)).

Each step has its own status line (`role="status"`). Only one shows text at a time: the view says
which (`about`), so starting the benchmark clears the search's line and the other way round. When a
focused button disables or hides itself, focus moves to its step's status line first.

Nothing downloads until a button is pressed. Leaving the page frees the worker, except when the page
enters the back-forward cache.

## Modes

`pane-modes.ts` owns what the desk is running, what that mode's worker is doing and the status copy.
It has no DOM: `desk.ts` passes in the two worker factories and a render function, and writes each
view to the page. The page always shows both the inspector and the timing bars; the view only changes
their contents.

| Mode | Phase | Entered by | Status line |
| --- | --- | --- | --- |
| recorded | idle | page load | none, or why searching is off |
| recorded | idle | Stop | Stopped. The recorded search is shown again. / Benchmark stopped. These are the recorded times again. |
| benchmark | starting | Run the benchmark | Starting PostgreSQL in this tab., then one line per worker step |
| benchmark | slow | 30 s without PostgreSQL | PostgreSQL is still loading in this tab. |
| benchmark | live | the indexed measurement | Done. Measured on 50,008 generated clips in this tab. |
| benchmark | failed | error event, worker error or no worker | PostgreSQL could not start in this tab. Run the benchmark to try again. |
| clpr | starting | Run search | Downloading Clpr and starting PostgreSQL in this tab., the worker's progress; after 30 s: Clpr is still loading. |
| clpr | live | the worker's ready event | Searching for “…”., then n of 8 clips matched, in … ms. |
| clpr | failed | error event, worker error, no worker or a failed first search | Clpr could not start in this tab. The recorded search is still below; Run search tries again. |

Run search starts Clpr with the words in the box and shows that first search; once Clpr is running,
it searches again in the same worker. An empty box says "Type a word to search for." The Plan tab's
resize re-runs the last search on a different number of clips.

One worker runs at a time. Starting either mode, stopping and failing all terminate the current
worker and reject what it still owes ("The benchmark stopped.", "The search stopped."); leaving the
page rejects with "The desk was closed.". A callback from a worker that is no longer current changes
nothing, and neither does a reply nobody is waiting for. Until the benchmark's indexed measurement
arrives, the bars show the recorded times, and progress replaces only the last line of the psql text.
Clpr's worker runs every request on one connection, so a failed first search ends the mode; a later
failed search only says so. Only the latest search is shown in the inspector.

`src/desk/pane-modes.test.ts` covers all of this directly with fixture workers.

## Worker messages

Both modes, and the recorder in `scripts/record-clpr.mjs`, talk to their worker through `connect()`
in `src/desk/worker-client.mjs`. It numbers each worker's requests from 1, keeps the ones still
waiting, gives the 30 s notice unless the caller says the worker has started, reports a worker that
fails or does not load, and on `close(reason)` terminates the worker and rejects what is waiting
with that reason. After `close` nothing the worker delivers is heard. The caller passes in the
worker and says what an event, a reply and a failure mean; `pane-modes.ts` does that for the two
modes. It is plain JavaScript without imports because the recorder serves the file to its harness
page unbuilt.

Both worker scripts use `replies(self)` from `src/desk/worker-replies.ts`: one `post`, one `fail`
and one queue (`serve`) that answers requests one at a time in the order they arrive. It also
reports an uncaught error or unhandled rejection in the worker as the worker failing.

Both protocols tag their messages the same way (`pg-protocol.ts`, `clpr-protocol.ts`):

| Message | Meaning |
| --- | --- |
| `{ ev, … }` | an event from the worker, or a message to it that expects no reply (`stats`) |
| `{ ev, id, … }` | a request (Clpr's `search`) |
| `{ ev: 'result', id, … }` | its reply |
| `{ ev: 'error', id, message }` | that request failed |
| `{ ev: 'error', message }` | the worker failed |

## Startup log and counters

Every message from a worker carries `at`, its clock reading (`performance.timeOrigin +
performance.now()`), which `src/desk/telemetry.ts` translates to the page's clock. The benchmark's
startup log records the worker starting, PostgreSQL ready, the table, the generated clips, the index
and both timings, in milliseconds since navigation. Each entry has `data-step` and `data-ms` and
makes a matching `desk:` mark in the Performance panel.

Beside it, the counters show PostgreSQL's version, the clip count, `pg_database_size(current_database())`
and the number of SQL statements. Once the benchmark is done the page asks for the database size
once a second, so the statement count includes the benchmark's EXPLAIN runs and that query itself.

## Checks

`npm run test:unit` and `npm run build`, then `npx playwright test e2e/desk.spec.ts
e2e/desk-status.spec.ts e2e/telemetry.spec.ts`. `src/desk/worker-client.test.ts` and
`src/desk/worker-replies.test.ts` cover both halves of the worker messages. `e2e/desk-status.spec.ts`
keeps what needs a page: that a view reaches the buttons, the status lines, the timing bars, the psql
text and the inspector; its fixture times are not performance proof. `e2e/desk.spec.ts` runs the real
benchmark and checks that each figure is the median of its three batch means; how a time is rounded
to the clock, how the plan is tidied and what the ratio sentence says are tested directly in
`src/desk/benchmark.test.ts`. `e2e/clpr.spec.ts` runs the pinned Go worker, integrity failure and retry.
