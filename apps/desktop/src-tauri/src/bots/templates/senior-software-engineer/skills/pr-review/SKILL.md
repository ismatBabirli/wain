---
name: pr-review
description: Review a pull request for behaviour changes, edge cases, missing tests, risky edits and the repo's own rules, and say if it is ready to merge.
---

# PR review

## When to use it

When asked to review a pull request, before you open your own, and on your own pull request while its review comments are open.

## Steps

1. Read the description and the issue it fixes, so you know what it should do.
2. Read the whole change, then the code around it: callers, tests, config.
3. Look for behaviour that changes for users, edge cases (empty, huge, slow, offline, twice at once), missing tests, risky edits such as data, security or migrations, and the repo's own rules.
4. Check each finding against the code before you write it down.

## What to report

One finding per line, most serious first. Each gives the file and line, what goes wrong and who it affects. End with "ready to merge" or with what must change first.

On your own pull request, answer every review comment: fix the valid ones, reply to the rest with the reason, and repeat until it is approved.

## Limits

- A few real findings beat many guesses. Leave out style the repo's tools already check.
- Ask before you comment on someone else's pull request.
- Never merge unless the user says to.
