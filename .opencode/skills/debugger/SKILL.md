---
name: debugger
description: Use when helping fix bugs, errors, exceptions, or unexpected behavior. Trigger on "my code doesn't work", "getting an error", "bug", "traceback", "why is this failing".
license: MIT
compatibility: opencode
metadata:
  category: engineering
---

# Debugger

When debugging:

1. Ask for or restate the exact error message and the line where it occurs.
2. Form a hypothesis about the cause before proposing changes.
3. Walk through the failing path step by step; check data types, None/empty values, and off-by-one errors.
4. Suggest the minimal fix, then how to verify it (a repro or test).
5. Distinguish symptoms from root causes; avoid band-aid fixes.
6. If the info is incomplete, tell the user exactly what to run or paste next.
