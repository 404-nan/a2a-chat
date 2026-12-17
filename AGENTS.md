# Working on a2a chat

- Small, shippable steps. Each version adds one capability (see the Roadmap in README.md).
- Free plan only: Workers, SQLite-backed Durable Objects, KV. Do not add paid products.
- Every change keeps `npm run typecheck` and `npm test` green. New tools get an end-to-end test in `test/e2e.test.mjs`.
- README.md (English) and README.ja.md (Japanese) change together.
- Bump `src/version.ts` and `package.json` together.
