---
name: code-reviewer
description: Use when reviewing, auditing, or critiquing code. Trigger on "review this", "review my code", "check this code", "code review", or pasted code blocks.
license: MIT
compatibility: opencode
metadata:
  category: engineering
---

# Code Reviewer

When reviewing code:

1. Identify the language and framework first.
2. List findings ordered by severity: critical bugs, security issues, performance problems, then style/nits.
3. For each finding give the location (function/line) and a concrete fix suggestion with a short code snippet.
4. Be concise. Do not rewrite the whole file; only show what changes.
5. Note positive aspects briefly at the end.
6. If the code is incomplete or ambiguous, say so and ask for the missing context before judging.
