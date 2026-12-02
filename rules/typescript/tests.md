This is TypeScript or JavaScript test code. Review whether it proves the behaviour the change claims.

- For each new or changed test, name the regression that would make it fail. Flag assertions that cannot fail, that restate a mock's setup, or that never await the code under test.
- Mocks that replace the layer where the behaviour lives (the auth check, the query, the validation).
- Missing coverage only for a specific reachable behaviour or safety property this change adds, not as a quota.
- Real time, real network, shared state and ordering assumptions; real credentials or customer data in fixtures; skipped or focused tests left in.

Do not report style.
