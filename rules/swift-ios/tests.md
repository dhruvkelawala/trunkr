This is iOS test code. Review whether it proves the behaviour the change claims.

- For each new or changed test, name the regression that would make it fail. Flag assertions that cannot fail or only restate a mock's setup.
- Async tests that finish before the awaited work runs, or expectations that are never fulfilled or never waited for.
- Missing coverage only for a specific reachable behaviour or safety property this change adds (an authentication gate, a stored-data migration, an amount calculation), not as a quota.
- Real time, real network, shared state and ordering assumptions; real keys or customer data in fixtures.

Do not report style.
