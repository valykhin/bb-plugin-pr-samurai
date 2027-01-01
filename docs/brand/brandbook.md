# Brandbook — PR Samurai (`bb-plugin-pr-samurai`)

Git-first visual identity and voice guidelines for **PR Samurai**. Machine-readable design
tokens live in [tokens.json](tokens.json), vector marks and GitHub media live in
[`../../assets/`](../../assets/), and an interactive Light/Dark showcase renders live in
[preview.html](preview.html).

## 1. Positioning and brand character

| Attribute | Definition |
|-----------|------------|
| Positioning | For engineers using **bb**, **PR Samurai** is a conversational, read-only GitHub PR reviewer that guards `main` with evidence-backed inline comments and firm verdicts — without webhooks or open ports. |
| Brand character | **Disciplined** (evidence over opinion — *Gi*), **Honest** (explicit coverage — *Makoto*), **Resolute** (never approves broken code — *Yu*), **Respectful** (judges code, not authors — *Rei*), **Concise** (zero review noise — *Meiyo*). |
| What we are not | Not theatrical anime cosplay, not a noisy linter that posts 40 style nits, not a black-box cloud SaaS holding repo credentials. |
| Visual direction | **Editorial Japanese-Swiss minimalism**: strict 8px grid, flat solid surfaces, hairline rules, single vermilion *hanko* stamp accent, paired with *sumi-e* ink illustration for the bot avatar. |

## 2. Voice and tone

User-configurable persona presets live in [`src/persona.ts`](../../src/persona.ts). All four presets obey the same five Bushido review rules; only the voice shifts:

| Context / Preset | Tone emphasis | Sample line |
|------------------|---------------|-------------|
| `shogun-samurai` (default) | Dignified, concise gatekeeper of `main`; addresses requester via `@handle` and opens with a brief Bushido simile | *"@author, strong foundation, yet like newly forged steel needing a final pass on the stone, this PR needs one fix — `src/auth.ts:48` returns a stale cached login after logout."* |
| `calm-sensei` | Composed senior mentor explaining root causes and trade-offs | *"Two paths share this lock; moving the fetch outside avoids holding it across network I/O."* |
| `neutral-engineer` | Direct staff-engineer prose with zero samurai imagery | *"`can_merge`: 0 blocking/limited findings across 4 changed files; runtime tests not executed."* |
| Errors & configuration | Calm, factual, actionable next step first | *"Polling skipped: `allowedAuthors` is empty (fail-closed). Set at least one GitHub username."* |

## 3. Logo, icon, hero, and avatar marks

| Variant | File | Surface & role | Minimum size |
|---------|------|----------------|--------------|
| BB plugin icon (kamon) | [`assets/icon.svg`](../../assets/icon.svg) | Monochrome CSS mask in BB sidebar, menus, CLI, and settings (`bb.branding.icon`) | `16×16 px` |
| GitHub App avatar | [`assets/avatar.png`](../../assets/avatar.png) | Sumi-e woodblock emblem for `@pr-samurai[bot]` GitHub App profile & PR comments | `32×32 px` (512–1024 px source) |
| README hero (light) | [`assets/hero-light.svg`](../../assets/hero-light.svg) | GitHub light theme via `<picture>` | `480 px` width |
| README hero (dark) | [`assets/hero-dark.svg`](../../assets/hero-dark.svg) | GitHub dark theme via `<picture>` | `480 px` width |

* **Clear space:** Maintain at least `0.25×` of the mark's width as unobstructed margin around the kamon and hanko seal.
* **Prohibited modifications:** Never stretch, add drop shadows or neon/purple gradients, place raw dark ink on dark backgrounds without switching to `hero-dark.svg`, or overlay text onto `avatar.png`.

## 4. Color, typography, and WCAG 2.1 AA contrast

Exact hex values, font stacks, spacing, radii, and elevation live in [tokens.json](tokens.json). Avoid pure `#000000` — use warm Obsidian (`color.primitive.obsidian-950`) paired with Ivory Washi (`color.primitive.washi-50`) and theme-shifted Crimson Hanko Vermilion (`vermilion-600` on light, `vermilion-400` on dark).

Every required semantic pair in [tokens.json](tokens.json) was mathematically verified against WCAG 2.1 AA (`>= 4.5:1` for text, `>= 3.0:1` for borders):

| Semantic pair | Light ratio | Dark ratio | AA floor |
|---------------|-------------|------------|----------|
| `text` on `surface` | `16.80:1` | `16.80:1` | `4.5:1` |
| `text` on `surface-subtle` | `15.24:1` | `15.26:1` | `4.5:1` |
| `text-muted` on `surface` | `7.31:1` | `10.41:1` | `4.5:1` |
| `border` on `surface` | `5.20:1` | `6.20:1` | `3.0:1` |
| `on-accent` on `accent` | `6.00:1` | `5.43:1` | `4.5:1` |
| `accent` on `surface` | `5.61:1` | `5.43:1` | `4.5:1` |
| `success` / `warning` / `danger` on `surface` | `6.08` / `5.76` / `6.55:1` | `9.23` / `9.33` / `6.29:1` | `4.5:1` |

## 5. Layout, grid, and imagery

* **Grid and rhythm:** 4px/8px spacing steps (`space.1`–`space.12`), concentric corner radii (`inner = outer - padding`), left-aligned multi-line prose, crisp `1.5×–2.5×` display-to-body scale.
* **Illustrations:** Modern Japanese *sumi-e* / *hanga* woodblock minimalism restricted strictly to obsidian, washi ivory, sumi stone, and hanko vermilion — zero text inside imagery.
* **Iconography:** Single-weight `1.9–2.1 px` strokes on a `24×24` grid with rounded caps, reading cleanly at `16×16` as a monochrome BB mask.

## 6. Do and Don't

| Area | Do | Don't |
|------|----|-------|
| Mark & icon | Use `assets/icon.svg` as a clean monochrome mask in BB and `<picture>` light/dark heroes in GitHub README. | Use single-theme dark text SVGs that vanish on GitHub dark mode, or embed text inside the bot avatar. |
| Color & contrast | Keep vermilion strictly as the single brand accent and seal; pair every status badge with a text label (`APPROVE`, `REQUEST_CHANGES`). | Add competing purple/cyan gradients or rely on red/green color alone to convey a review verdict. |
| Voice & copy | Lead with concrete evidence (`file:line` + failure scenario) and honest `Coverage`. | Pad reviews with hype slogans, emoji walls (`🚀✨🔥`), or theatrical roleplay that obscures the defect. |

## 7. Design tool synchronization

* **Adapter mode:** `none` (Git-first single source of truth in `docs/brand/` and `assets/`).
* **Change log:** `2027-01-01` — Initial PR Samurai brandbook, W3C DTCG tokens, kamon SVG, theme-aware README heroes, and sumi-e avatar set.
