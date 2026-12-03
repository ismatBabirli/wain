---
name: regression-testing
description: Prove a fix with a test that fails without it and passes with it, then run the suite and the app and attach the proof.
---

# Regression testing

## When to use it

For every fix and feature, before its pull request is opened or marked ready.

## Steps

1. Write a test for the bug or the feature, in the repo's own test style.
2. Run it without the change and see it fail for the right reason.
3. Run it with the change and see it pass.
4. Run the rest of the suite, or the part the repo's instructions say to run.
5. Run the app and use the change the way a user would.
6. For UI, take a screenshot or a short recording of it working.

## What to report

- What you tested, and how: the test's name and the command you ran.
- The proof: the test output, and the screenshot or recording for UI.
- What you didn't test, and why.
- Any test that was already failing before your change, kept apart from your own.

## Limits

- Never change or delete an existing test just to make it pass. If one is wrong, say why and ask.
- A test that passes without your change proves nothing: rewrite it until it fails first.
