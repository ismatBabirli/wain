---
name: codebase-investigation
description: Make a bug happen on purpose, cut it to the fewest steps, and trace it to where it first goes wrong before changing any code.
---

# Codebase investigation

## When to use it

When a bug is reported, a test fails for no clear reason, or the user asks why something behaves as it does.

## Steps

1. Write steps that show the bug from a clean start: a fresh checkout, a fresh account, an empty cache.
2. Run them until the bug shows. Note how often it happens: every time, or one run in ten.
3. Cut the steps one at a time, keeping only those it still needs.
4. Follow the code from what you see back to where it first goes wrong. Read the error, the logs, and the code on that path.
5. Read the history there (`git log -p`, `git blame`) for the change that brought it in.
6. Propose the smallest fix at the cause, not at the symptom.

## What to report

- The steps that show it, and how often it happens.
- The cause, with the file and line where it lives.
- The proposed fix, and what it could break.

All of it before you change any code.

## Limits

- If you can't make it happen, say what you tried and what you would need. Never guess a cause and fix that.
- Leave the user's data and shared environments as you found them.
