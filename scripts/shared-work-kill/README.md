# Kill test

Two real backend processes share a real MongoDB and Postgres. The test kills one of
them in the middle of an action and checks that whatever was owed still arrives.

It runs in GitHub Actions (`shared-work-kill.yml`), because it needs databases and
kills processes. Its own unit tests run anywhere: `node --test scripts/shared-work-kill/test/*.test.mjs`.

## How a kill is placed
`preload/` is loaded into the backend with `node --require`. It watches the MongoDB
and Postgres drivers and logs each write in order: store, table, kind, never content.
A request can carry `x-kill-id` and `x-kill-at` headers. The process then kills itself
with SIGKILL right after the named write is confirmed, or before the first one. The
backend's code has no marks for this and never loads these files itself.

Each action first runs twice without a kill. That shows which writes it makes, and it
must show what is owed. Then it runs again for every gap between those writes.

## What a result means
- **kept**: the action ran, every gap was reached, and what was owed arrived each time.
- **broken**: something owed never came, came as two different events, or was saved by half.
- **broken (without a kill)**: it fails even when nothing is killed, so its gaps say nothing.
- **not tested**: the kill didn't land where it was meant to, or nothing was seen.

The same event delivered again is allowed. The server's own reminder about open work is
counted apart: it's no duplicate, and it doesn't make up for a wake that was lost.

Results are read only through the API and through polls, never from the database.
