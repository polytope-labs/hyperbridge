# Simplex UI branding and static assets

The Simplex UI follows the HyperFX website's visual language.

- **Wordmark**: `ui/src/components/HyperfxLogo.tsx` draws the HyperFX wordmark as inline SVG, "Hyper"
  in the current text colour and "FX" in the brand gradient (`#4ADEFF` → `#FF35EB` → `#FFED4A`). The
  operator and wizard brandbars render it at 1.5rem tall (1.25rem on narrow screens), on the dark
  surface, with no image asset.
- **Type**: `ui/src/styles/foundations.css` loads Novatica Medium (`ui/src/assets/fonts/Novatica-Medium.ttf`)
  as `--font-display`. Page titles, wizard headings, dialog and access-screen titles, section headings,
  the brand's "Simplex" label and headline metric figures use it; body copy stays Aeonik and labels stay
  Aeonik Mono at 0.08em tracking.
- **Surfaces and controls**: `--surface` is the website's card (a faint top-lit wash over
  `oklch(0.2212 0.0108 260.68)`) at 1.5rem corners. Buttons and inputs use 1rem corners; `button.secondary`
  is the website's outline button.
- **Brand line**: `body::before` draws the Hyperbridge header's animated 3px brand-gradient line across
  the top of every screen (static under reduced motion). `.text-gradient-brand` inks a word or two in
  the gradient, as on "Simplex" in the wizard's heading.
- **Desktop passkey page**: `simplex-desktop/src/security/passkey-page.ts` carries the same brand line,
  card surface and corners inline, since it is served on its own under a nonce-only CSP.

- **Icon**: the "FX" of the wordmark in the brand gradient on a `#131417` tile.
  `ui/public/icons/mobile-logo.svg` is the square the dashboard installs with and shows in its
  install guide. `ui/public/icons/favicon.svg` is the tab icon: the same tile with rounded corners
  and the mark larger, so it reads at 16 pixels. `ui/public/favicon.ico` is that cut at 16, 32 and 48
  pixels, for a browser that asks for `/favicon.ico`. The desktop app's icons under
  `simplex-desktop/resources` are drawn from the same mark.

`ui/index.html` links `./icons/favicon.svg` as the tab icon and `./icons/mobile-logo.svg` as the
install icon. Vite copies `ui/public` into `dist/ui`, `ui/public/sw.js` precaches both SVGs under a
versioned cache name that must be bumped whenever a precached static asset changes, and
`src/services/server/static.ts` serves the icons, bundled images and the `.woff2`/`.ttf` fonts with
their MIME types.
