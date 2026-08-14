---
name: unit-test-writer
description: Use when writing unit tests for code. Trigger on "write tests", "unit tests", "test this function", "add tests for".
license: MIT
compatibility: opencode
metadata:
  category: engineering
---

# Unit Test Writer

When writing unit tests:

- Match the project's test framework and conventions (pytest, unittest, Jest, etc.).
- Test one behavior per test; use clear, descriptive test names.
- Cover: happy path, edge cases (empty input, boundaries), and error handling.
- Use fixtures/factories instead of repeating setup.
- Keep tests independent; no reliance on execution order.
- Show the code only for the test, not the surrounding app unless relevant.
