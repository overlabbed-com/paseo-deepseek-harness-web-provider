# Tasks

## 1. Documentation and OpenSpec change

- [x] 1.1 Update the `## Automated maintenance` section of `README.md` to name `tmt-homelab-factory[bot]` as the author of factory pull requests and show `gh pr view <number> --json author` as the verification command.
- [x] 1.2 Explain in the section that the reviewer and pull request author share the same bot account, so the reviewer posts a `COMMENT` review with its verdict instead of approving its own pull request, and that exact-head review statuses and CI remain the merge gate.
- [x] 1.3 Keep the existing link to `AGENTS.md`, the factory label description and the operator rollout boundary in the section.
- [x] 1.4 Add the `software-factory-maintenance` capability delta with a real `## Purpose` section so the archived durable spec passes strict validation.
- [x] 1.5 Run `npm run test:openspec`, `npm run typecheck` and `npm test`; record the results in the pull request body.
- [x] 1.6 Archive the change with `npx openspec archive document-factory-pr-identity --yes` and verify `npm run test:openspec` exits 0 on the resulting tree.
