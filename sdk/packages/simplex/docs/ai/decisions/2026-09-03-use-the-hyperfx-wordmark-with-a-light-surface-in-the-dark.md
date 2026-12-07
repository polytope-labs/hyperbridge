# 2026-09-03 — Use the HyperFX wordmark with a light surface in the dark Simplex shell

> Superseded on 2026-12-07: the wordmark is now inline SVG on the dark surface. See
> [the branding flow](../flows/simplex-ui-branding-and-static-assets.md).

Chosen: import the supplied HyperFX WebP wordmark in both Simplex brandbars and render it inside a
small white surface. The source asset has dark lettering on transparency, while the Simplex shell is
dark; rendering it directly would make the wordmark disappear. The favicon is copied from the local
HyperFX website so browser chrome uses the same established brand asset.

Alternatives rejected: keeping the Hyperbridge mark leaves the operator UI inconsistently branded;
using a CSS inversion would also invert the blue `FX` accent; using the website's larger alternate
wordmark would introduce unnecessary transparent padding.
