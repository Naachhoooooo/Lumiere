## Summary

<!-- Briefly describe what this PR changes and why. -->

## Type of Change

- [ ] Bug fix
- [ ] New feature
- [ ] Documentation / setup improvement
- [ ] Refactor / performance optimization

## Verification Checklist

- [ ] `npm run typecheck` passes with zero errors
- [ ] `npm test` passes (and new unit tests cover added behavior)
- [ ] `npx wrangler deploy --dry-run` succeeds cleanly
- [ ] Zero runtime dependencies added (`package.json` `dependencies` remains empty)
- [ ] No secrets, `.dev.vars`, `.sql` dumps, or personal `database_id` values committed

## Migration / Upgrade Notes

<!-- Mention any new D1 migration files or required env vars, or write "None". -->
None
