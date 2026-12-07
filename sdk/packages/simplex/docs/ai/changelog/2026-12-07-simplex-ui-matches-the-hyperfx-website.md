# 2026-12-07 — Simplex UI and desktop match the HyperFX website

The Simplex dashboard, setup wizard, desktop access screens and the desktop passkey page now use the
HyperFX website's design:

- The HyperFX wordmark is inline SVG with "FX" in the brand gradient, replacing the blue WebP
  (`ui/src/assets/hyperfx-logo.webp` is removed).
- Headings, dialog titles and headline figures are set in Novatica (`--font-display`).
- Cards use the website's top-lit surface at 1.5rem corners; buttons and inputs use 1rem corners, and
  `button.secondary` is the website's outline button.
- An animated 3px brand-gradient line runs across the top of every screen, and the wizard heading inks
  "Simplex" in the brand gradient. The wizard progress bar uses the brand gradient.
- The UI server serves `.ttf` fonts as `font/ttf`.

See [the branding flow](../flows/simplex-ui-branding-and-static-assets.md) for where each piece lives.
