# `main` ruleset

`main.json` is the reviewed definition. GitHub does not apply rulesets from
files, so it must be imported once (and re-imported after any change).

## Apply in the UI

1. Repository → **Settings** → **Rules** → **Rulesets** → **New ruleset** →
   **Import a ruleset**.
2. Choose `main.json`, review the rules, set enforcement to **Active**, save.
3. Verify: a direct `git push origin main` is rejected; a PR cannot merge
   until `install`, `lint`, `typecheck`, `test`, `codeql`, `gitleaks` and
   `dependency-review` are green, with a linear, signed history.

## Apply with the API

Requires a token with admin rights on the repository.

```bash
gh api repos/Sangam44957/codexio/rulesets \
  --method POST \
  --input .github/rulesets/main.json
```

## Notes

- `required_approving_review_count` is 0 because the project is solo. Raise it
  when a second maintainer joins.
- `require_code_owner_review` is false for the same reason: GitHub does not
  count an author's own approval. CODEOWNERS still requests a review on
  security-critical paths.
- Bypass actors are empty, so no one can push directly — including admins.
