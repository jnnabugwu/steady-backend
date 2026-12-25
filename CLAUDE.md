# CLAUDE.md: steady-backend

The server behind [Steady](https://github.com/jnnabugwu/steady), an iPhone app. Vercel
Functions in TypeScript. Today it's the coach and food-estimate proxy; Groups is being added
(tracking: jnnabugwu/steady#416).

`README.md` is the API contract and the full reference. Read the section you're changing
before you change it, and update it in the same PR. `docs/lessons-learned.md` says what has
broken on real phones and why.

## Commands

Node 22.

```sh
npm ci
npm run lint && npm run typecheck && npm test   # what CI runs; run all three before a PR
npx vitest run test/reply.test.ts               # one file
```

The groups tests need a real Postgres: set `GROUPS_TEST_DATABASE_URL` (README, "Tests and CI").
Without it `npm test` skips them locally, so a pass doesn't cover Groups. `npm run try:groups` walks
through Groups over HTTP on this machine.

`npm run reports` changes real people's data in Production (README, "Handling reports"). Jordan runs it, not you.

These cost money or need secrets, so run them only when asked: `npm run eval`,
`npm run eval:food`, `npm run smoke`.

## Layout

- `api/`: Vercel's entry points, one call to `serve` each (`src/serve.ts`). Logic lives in `src/handlers/`.
  Each file is a function, and the Hobby plan allows 12. A new groups endpoint goes in `SHARED_ENDPOINTS`
  (`src/handlers/groups.ts`) with a rewrite in `vercel.json`, not in a file of its own.
- `src/request.ts`: the steps coach and food share. Not for Groups: they log the App Attest key's hash.
- `src/deps.ts`: everything a handler needs from outside. Production builds it from the
  environment; tests pass fakes.
- `src/config.ts`: every environment variable is read here. A missing secret never throws
  while parsing, so the kill switch always works.
- `src/auth.ts`, `src/attest/`, `src/subscription/`: who may call.
- `src/store/`: Redis behind `ProxyStore` (`upstash.ts`, and `memory.ts` for tests).
- `src/coach/`, `src/food/`: the instructions and request checks.
- `src/groups/`, `migrations/`: Groups and its Postgres schema (from #30).
- `src/failure.ts`: what the log says when a request fails.
- `src/http.ts`: error codes and response shapes. `src/log.ts`: what may be logged.

## Boundaries

The compiler and lint enforce these, so a mistake fails CI:

- **Each handler gets only the dependencies it needs** (`CoachDeps`, `FoodDeps`, `GroupsDeps` and the
  others in `src/deps.ts`). Only Groups has `groupsDb`. Widen one only with a reason in the PR.
- **Coach, food and Groups don't import each other**, and only `api/` imports `src/handlers/`
  (`eslint.config.js`). Something two of them need goes in shared code, such as `src/subscription/`.

A new folder or handler under `src/` needs its own line in `eslint.config.js`.
`test/boundaries.test.ts` checks both.

**Coach and food look alike and differ on purpose.** A coach refusal counts and a food refusal is given
back; the coach's errors are SSE and food's are JSON. `test/pipeline.test.ts` pins this, the order of the
checks and the exact error bytes. Don't change its expectations to make a refactor pass.

## Rules

- **Never log or store what people send to the coach or the food estimate.** Logs are
  metadata only, limited to the fields in `LogEntry`. No bodies, raw key ids, transaction ids
  or upstream error messages. A new field needs a reason and a test that no secret reaches it.
- **Send Anthropic no identifier** (no `metadata.user_id`). The App Privacy answers depend on it.
- **The wire contract is shared with apps already on people's phones.** Add fields; don't
  rename or remove them, and don't change what an error code means.
- **Coach instructions are guardrails.** After changing them, the model or the effort level,
  the guardrail eval has to pass again (`evals/README.md`). Say so in the PR; Jordan runs it.
- **The dev bypass never works in production.**
- **The API key stays on the server.** Never commit a secret. This repo is public, so use
  made-up names and data in code, tests, issues and PRs.
- **Pinned dependencies stay pinned** unless the PR is about upgrading one.
- **Tests should be able to catch reality.** The coach once failed on every phone while the
  tests passed, because a fake shared the code's wrong assumption. Prefer recorded fixtures
  and real services over a fake, and say in the PR what wasn't checked for real.

## Groups

The decision is in jnnabugwu/steady, `docs/technical_decisions.md`, "Groups: a few friends, a
small server, no sign-up". Read it before any Groups work. The parts easiest to break:

- Groups data lives in its own Postgres database, with its own credentials. The coach and food
  endpoints never read it, and stay stateless.
- **Never store or log an App Attest key id, or its hash, with a member.** The coach uses the
  same key, so linking them would tie coach use to a named person.
- Store only the SHA-256 of a member's secret, and compare it in constant time.
- Accept only `logged` and `partial` for a day. Refuse `skipped`, never ignore it quietly.
- Never log a name, group name, secret, member id, invite code or push token.
- Member and group ids are `MemberId` and `GroupId` (`src/groups/ids.ts`), never `string` and never
  `as MemberId`. A function that takes two member ids takes named fields: the types can't tell them apart.
- Nobody sees a stone from before its owner joined that group. The server doesn't know anyone's time
  zone, so when a day is unclear it shows less (`src/groups/days.ts`, `readWeek`).
- Going from a group, however it happens, is `takeOut` with the member's row locked, then the groups' in id order.
- The daily clean-up has to be safe late, twice, and at the same time as anything else.
- Test against a real Postgres, not a fake. Force a race to overlap, and check the test fails without the lock.

## Working here

- One PR per issue. Branch off `main`; never commit to it, and never merge unless Jordan asks.
  Merging to `main` deploys to Production.
- Deploying doesn't run migrations. Run `npm run db:migrate` on a database before merging code that
  needs it, and never edit a migration that has been applied to a real one.
- Review comments from cubic get fixed or answered before a merge.
- In a cloud session `gh pr` and `gh issue` may fail, because GraphQL is blocked there. Use
  `gh api repos/jnnabugwu/steady-backend/issues/25` and the like.
- Keep docs, comments and PRs in plain words.
