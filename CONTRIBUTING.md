# Contributing to Atlos

Thank you for your interest in contributing! This guide explains how to set up your environment, follow coding standards, add features, and submit high‑quality pull requests.

## 1. Project Scope & Philosophy
Atlos aims to provide a performant, multilingual, map‑centric web client for Arknights: Endfield community knowledge and exploration. We value:
- **Performance**: lean renders, efficient data access, CDN‑friendly assets.
- **Clarity**: typed interfaces (TypeScript), explicit fallbacks for i18n.
- **Maintainability**: modular components, minimal global state, readable SCSS.
- **Openness**: transparent build/deploy flow without leaking secrets.

## 2. Tech Stack Summary
- React 18 + TypeScript (strict mode)
- Vite build system
- SCSS Modules for component styling
- Leaflet for interactive mapping
- Zustand for lightweight global state
- Progressive blur & transitions for UI polish

## 3. Repository Structure (key paths)
```
Atlos/
  talos/
    src/
      component/        # UI + map components
      component/map/    # Leaflet integration & hooks
      locale/           # i18n loader, language data
      store/            # Zustand stores
      styles/           # global SCSS (palette, fonts, curves)
      lib/              # pure helpers (i18n, formatting, logging)
      platform/         # browser and runtime adapters
      services/         # domain APIs and application services
      data/             # static data (types, markers)
    config/             # build-time config (ignored from VCS)
    scripts/            # publish / utility scripts
    public/             # static public assets
    vite.config.js      # build config
```

## 4. Environment Setup
Follow the [Talos setup guide](talos/README.md) first. Keep private build
inputs in Atlos-assets and out of public commits.

```bash
cd talos

# Start dev server
pnpm dev

# Check data, types, lint and tests
pnpm check

# Build production bundle
pnpm build
```

## 5. Coding Standards
- **TypeScript**: prefer explicit types; avoid implicit `any`. Use discriminated unions for complex variants.
- **Components**: keep pure/presentational vs. stateful separated. Co-locate style file (`.module.scss`) with component.
- **Imports**: use the domain path aliases (`@/lib/...`, `@/platform/...`, and `@/services/...`) instead of deep relative traversals.
- **Logging**: use provided util (`log.ts`) rather than raw `console.log` for future centralization.
- **Performance**: memoize expensive derived values; avoid unnecessary re-renders (React hooks discipline).
- **CSS/SCSS**: leverage variables from `palette.scss`, keep selectors shallow, avoid global leakage.

## 6. Git & Branching
- **Branches**: `feature/<name>` for new features; `fix/<name>` for bug fixes; `release/<tag>` for prep.
- **Commits**: Use concise imperative messages; group related changes. Examples:
  - `feat(map): add dynamic marker clustering`
  - `fix(locale): fallback when UI-only language lacks game terms`
  - `chore(build): add OSS skip logic`
- Rebase before opening PR to keep history linear if possible.

## 7. Pull Request Checklist
Before marking a PR ready for review:
- [ ] Passes `pnpm check --build` (use `--source-only --skip-subset` without private assets).
- [ ] No introduction of secret values (config.json remains Git‑ignored).
- [ ] i18n keys added have defaults/fallbacks.
- [ ] UI changes tested in light & dark theme.
- [ ] New UI keys have sanity-checked, AI-assisted initial translations in every existing target locale.
- [ ] Added/updated docs if behavior changed.

## 8. Internationalization Workflow

- English source strings live in `src/locale/data/ui/en-US.json`.
- Target-language UI strings are maintained in the [Atlos Crowdin project](https://crowdin.com/project/oem). Once a new translation baseline reaches `main`, Crowdin becomes the community source of truth for later corrections.
- Distinguish between full support and UI‑only languages; ensure English fallback for missing in‑game terms.
- When adding a new key:
  1. Start from the latest `main`, including the latest merged Crowdin localization pull request, so the feature does not reintroduce stale translations.
  2. Add the key and English copy to `en-US.json` in the feature pull request.
  3. Use AI to create an initial translation for the new key in every existing target-language JSON file, then review placeholders, markup, product names, and obvious wording issues.
  4. Confirm every target file has the same key set as `en-US.json`. If a language is UI‑only, also confirm fallback logic still works.
  5. Test language switching via `LanguageModal`.
  6. After the pull request reaches `main`, let the GitHub integration import the source and newly added translations into Crowdin without auto-approving them.
  7. Make later community corrections and votes in Crowdin, let maintainers or proofreaders approve the best result, then let the localization pull request return accepted changes to `main`.

Do not manually upload locale files. Feature pull requests may edit target-language JSON to seed newly added keys, but corrections to existing translated copy should go through Crowdin so community work is not overwritten.

## 9. Fonts
- HMSans variable font (100–900 weight range) configured in `fontLoader.ts`.
- When introducing a new font: ensure proper licensing & add @font-face with range if variable.
- Avoid inlining large font files directly in code; rely on CDN/OSS distribution.

## 10. Map & Data Updates
- Marker type definitions live under `src/data/marker/` and related tree constants.
- For new marker categories:
  - Update marker type tree & ensure translation keys exist.
  - Provide appropriate icons in `src/assets/images/marker/` (if needed) – optional copy logic will include them.
- Keep large geo/asset datasets out of Git if they are dynamic—use external storage/CDN.

## 11. Build & Deployment Notes
- `talos/config/config.json` is intentionally Git‑ignored.
- Use `config/config.template.json` for structure reference; generate a real config in CI/ECS with your CDN + OSS credentials.
- Vite base path derives from `web.build.cdn + web.build.oss.prefix`.
- **Do not** commit secrets (access keys, GA IDs). Inject via environment variables or private config generation.

## 12. Secrets & Safety
- Keep all credentials out of the public repo.
- Provide fallbacks (empty strings) to avoid build crashes when config is absent during local dev.
- NEVER echo secret values in CI logs—mask or print length only.

## 13. Testing & Verification
Run `pnpm check` for data contracts, app/Worker types, lint and the existing test
suites. `pnpm check --build` also builds both site targets without repeating
shared preparation. CI uses `--source-only --skip-subset` because private assets
are absent from the public checkout; these artifacts cannot be published.
Focused checks use `pnpm type-check --app <app>` and `pnpm run test --app <app>`.
Lint fixes and Prettier formatting are separate commands.

Also verify:
- Manual verification of language switching.
- Map renders without console errors.
- Sidebar interactions (open/close, filter list, triggers) work.

See `talos/RELEASE.md` for independent publishing channels and command migration.

## 14. Adding Translations

For a new feature, maintainers add the English source and sanity-checked, AI-assisted initial translations for every shipped locale in the feature pull request. Keep the JSON structure aligned with `en-US.json`, preserve placeholders and inline HTML exactly, and let the GitHub integration import the merged baseline into Crowdin without auto-approving it.

For community maintenance:

1. Open the [Atlos project on Crowdin](https://crowdin.com/project/oem) and select a target language.
2. Suggest a correction, translate an untranslated string, or vote for the best existing suggestion.
3. Preserve placeholders such as `{language}` and any inline HTML exactly as they appear in the English source.
4. Crowdin exports accepted translations through its service branch and opens a pull request against `main` for maintainer review.

## 15. Submitting Your PR
1. Open PR against `main` (or designated integration branch).
2. Fill description: motivation, changes, any follow-up TODO.
3. Link related issues (if any).
4. Request review from maintainers.

## 16. Questions & Support
Join the Discord community: https://discord.gg/2PMegCX4wJ

## 17. License
Contributions are accepted under the existing project license: **GNU AGPL v3**. By submitting a PR you agree your code is licensed accordingly.

---
Thanks again for helping improve Atlos - Open Endfield Map!
