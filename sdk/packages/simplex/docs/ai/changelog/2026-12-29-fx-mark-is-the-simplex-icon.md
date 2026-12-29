# 2026-12-29 — The FX mark is the Simplex icon

The dashboard's tab icon and install icon, and every desktop icon, are the "FX" of the HyperFX
wordmark in the brand gradient on a `#131417` tile. They were the Hyperbridge mark. This reverses the
2026-09-05 favicon decision, at the maintainer's request.

- **Dashboard**: `ui/public/icons/mobile-logo.svg`, the install icon and the picture in the install
  guide, is the square tile. `ui/public/icons/favicon.svg` is new and is what `ui/index.html` links
  as the tab icon: rounded, with the mark larger. `ui/public/favicon.ico` is that cut at 16, 32 and
  48 pixels.
- **Service worker**: the cache name is `simplex-shell-v8`, so an installed dashboard fetches the new
  icons. `icons/simplex-192.png` and `icons/simplex-512.png` are deleted: only the removed push
  notifications used them.
- **Desktop app**: `resources/icon.icns`, `resources/icon.ico`, `resources/icons/*.png` and
  `resources/tray/app.png` are the rounded tile. The macOS pictures keep the margin macOS icons have
  around the tile, and sizes of 32 pixels and under draw the mark larger.
- **Tray**: each state keeps its marker. `resources/tray/<state>.png` is the tile with the state's
  coloured badge in its corner. The macOS `Template` images are the mark with the state's shape under
  it: a diamond for starting, a ring for setup, a dot for running, two bars for paused, a square for
  stopping, a cross for stopped and a triangle for unreachable.
- **Release check**: `scripts/e2e/assert-artifacts.mjs` requires gradient pixels over at least 15% of
  the centre of the 512px icons, where it required 25% of the old logo. The new icons measure 24% and
  27%.
