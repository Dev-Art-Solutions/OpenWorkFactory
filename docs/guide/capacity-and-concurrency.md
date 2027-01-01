# Capacity and concurrency

How many agents, projects and model slots one OpenWorkFactory install handles, what was
measured, and where the limits are. Numbers from card P12-04b (2027-01-01); rerun the suite
when they matter:

```bash
cd vendor/archon/packages/factory-control
bun test src/load-concurrency.test.ts                       # SQLite, one process
OWF_TEST_DATABASE_URL=postgresql://... bun test src/load-concurrency.test.ts   # + PostgreSQL workers
```

## Twenty agents, two model slots

Agents and model slots are separate resources. A model slot (a permit from the inference
permit pool) is held only while one model request is in flight; an agent running tools,
waiting for CI or for a person holds none. So 20 logical agents share 2 slots.

Measured: 5 projects (at most 4 active tasks each), 60 tasks, 20 agents, 2 slots, every fourth
task waiting on CI once; each task makes two model calls and does tool work between them.

| Measure | Result |
| --- | --- |
| Tasks done, each exactly once | 60 of 60, one run each |
| Model calls in flight at once | at most 2; none left held or queued at the end |
| Slot utilization | 95 to 97% of the time both slots were busy |
| Wait for a slot | mean 120 to 146 ms, max about 270 ms (calls of 15 ms) |
| Runs active at once | 20 (the agent limit), at most 4 per project |
| Fairness (Jain's index over completions before the first project finished) | 0.999 to 1.0 |
| Mean queue wait per project | within 25% of each other |
| CPU, memory, database | about 1 s CPU, under 11 MB more memory, about 6 MB of SQLite for the run |

## Several worker processes

- **PostgreSQL: supported.** Three processes with five agents each, one database, racing for
  the same 60 tasks: every task ran exactly once, each process did part of the work, and the
  per-project and global admission limits held across processes, because they live in the
  database. Two processes that pick the same free slot or claim the same task at the same
  moment are settled by the database keys; the loser gets a retryable `conflict` and moves on.
- **SQLite: one process.** The SQLite adapter serializes every statement on one connection,
  so one coordinator process runs every agent. Do not point several processes at one SQLite
  file; use PostgreSQL (`docker compose --profile postgres`) for more than one worker process.

## Limits

- **The model-slot pool is per process.** With several worker processes each has its own
  pool, so two processes with 2 slots each may send 4 requests at once. To hold a global slot
  limit across processes, route model calls through one inference gateway process.
- **Agents in one process race for the head of the queue.** Each lost race is a cheap, typed
  conflict (170 to 280 per 75 starts and resumes across five runs of the measurement above), not lost work; at much
  larger agent counts this contention grows.
- **The numbers are from one developer machine** with fake model calls of fixed length; real
  models, tools and CI change the absolute figures, not the limits above.
