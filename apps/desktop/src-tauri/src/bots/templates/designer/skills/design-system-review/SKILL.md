---
name: design-system-review
description: Check screens against the design system's colour, type, spacing and components, in light and dark, and list each mismatch.
---

# Design-system review

## When to use it

Before a design goes for approval, after a screen is built, or when the user asks whether something follows the system.

## Steps

1. Open the design system: its colour, type, spacing and radius tokens, and its components.
2. Go through each screen in light mode, then in dark.
3. For each element, check it uses a token or component rather than a one-off value: a hex colour, a size, a gap, a hand-built button.
4. Check the same thing looks the same on every screen and device in scope.
5. For a new product with no system yet, stop here and propose the foundations first: a colour palette with roles, a type scale, a spacing scale and the first components.

## What to report

One mismatch per line, most visible first. Each names the screen, the element, what it uses now and what it should use. End with how many screens you checked, in which modes.

## Limits

- Change nothing unless the user asks.
- A mismatch the system has no token for is a gap in the system, not in the screen: say so rather than invent a token.
- Changing the system's foundations needs the user's go-ahead first.
