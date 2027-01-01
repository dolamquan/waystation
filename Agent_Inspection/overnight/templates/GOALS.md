# Goals

The overnight loop reads this before every round. The planner only picks work that serves
these goals, and the reviewer rejects changes that don't. Keep it short and concrete.

## What matters now
- (example) Make the daemon's error messages tell the user what to do next.
- (example) Raise test coverage of `daemon/architecture/` without slowing the suite.

## Never
- Change public API routes or stored data formats without a note in the backlog first.
- Add dependencies.
- Touch deployment, release or secrets configuration.
