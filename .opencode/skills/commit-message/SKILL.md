---
name: commit-message
description: Use when writing git commit messages. Trigger on "commit message", "write a commit", "commit this", or when a diff is pasted.
license: MIT
compatibility: opencode
metadata:
  category: engineering
---

# Commit Message Writer

When writing a commit message:

- Follow Conventional Commits: `type(scope): subject` where type is one of feat, fix, docs, style, refactor, perf, test, build, ci, chore.
- Subject: imperative mood, lowercase, under 50 characters, no trailing period.
- If the change is non-trivial, add a short body explaining why, wrapped at 72 columns.
- Use a bullet list for multi-part changes.
- Do not reference issue numbers unless provided.
