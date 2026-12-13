# Contributing to Lumiere

Thank you for helping make **Lumiere** better! This project is designed to stay fast, reliable, and effortless to self-host on the **Cloudflare Workers Free Tier**.

## Core Engineering Principles

Before opening a pull request, please keep these project invariants in mind:

1. **Zero runtime dependencies**: `dependencies` must stay empty. Use native Web/Workers APIs and Node.js built-ins for scripts.
2. **Cloudflare Free Tier safety**: Respect the 50 subrequest/invocation ceiling, 6 concurrent outbound socket limit, and D1 daily write quotas. Avoid idle polling or unbounded per-update D1 writes.
3. **Strict TypeScript**: Code must pass `tsc --noEmit` with `strict` and `noUncheckedIndexedAccess` enabled.
4. **Parameterized SQL & escaped HTML**: Always use `.bind()` / positional parameters for D1 and Durable Object SQLite queries, and escape user-controlled strings with `escapeHtml()` before sending HTML messages to Telegram.
5. **No personal credentials or IDs**: Never commit `.dev.vars`, `.sql` dumps, real bot tokens, chat IDs, or personal D1 `database_id` values in `wrangler.jsonc`.

## Local Development Setup

```bash
# 1. Fork and clone the repository
git clone https://github.com/<your-username>/Lumiere.git
cd Lumiere
npm install

# 2. Configure local environment (git-ignored)
cp .dev.vars.example .dev.vars
# Edit .dev.vars with a test Telegram bot token and test IDs

# 3. Apply D1 migrations locally
npm run db:migrate:local

# 4. Run full verification suite
npm run check

# 5. Start local Cloudflare Worker dev server (http://localhost:3000)
npm run dev
```

## Making Changes

1. Create a focused feature or bugfix branch from `main`:
   ```bash
   git checkout -b feat/short-description
   ```
2. Add or update unit tests in `tests/lumiere.test.ts` covering your changes.
3. If your change alters the D1 schema, add a new numbered, idempotent migration in `migrations/` (never edit previously shipped migration files).
4. Run verification before pushing:
   ```bash
   npm run typecheck
   npm test
   npx wrangler deploy --dry-run
   ```
5. Open a Pull Request describing **what** changed, **why**, and any migration or setup notes.

## Reporting Bugs & Requesting Features

- For bugs, please use the **Bug Report** issue template and include Worker logs (with secrets redacted) and steps to reproduce.
- For feature proposals, use the **Feature Request** template and explain how the feature fits within Cloudflare Workers Free Tier and Telegram Bot API constraints.
- For security vulnerabilities, please follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
