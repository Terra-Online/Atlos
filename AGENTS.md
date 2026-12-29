# AGENTS.md

This file defines the repository's working rules and code review standards for feature development, bug fixes, refactoring, and reviews. Before starting, read any additional instructions in the relevant directories and follow the user's explicit requirements for the current task.

## Working Principles and Scope

Understand the existing implementation before changing it. Inspect relevant entry points, callers, configuration, and working tree status. Establish the task's goal, the behavior that must be preserved, and the permitted scope of change. Prefer `rg` for finding files and searching code; do not infer the entire implementation from filenames or isolated snippets.

Make the smallest reasonable change that fully addresses the task. Refactoring must preserve existing features, interactions, public interfaces, and data formats unless a behavior change is explicitly intended and justified. Do not mix in unrelated renaming, repository-wide formatting, dependency upgrades, or architectural changes. Do not overwrite, revert, or include the user's unrelated changes in your commits.

Prefer direct, clear, maintainable implementations. Introduce abstractions to address actual duplication or a concrete responsibility boundary, not hypothetical future needs. Avoid unnecessary layers, configuration options, wrappers, and compatibility branches. Remove dead code and obsolete branches created by the current change without turning the task into a broader cleanup.

Reserve JSON schema version numbers for cross-system transfer protocols. Validate local development files by their actual structure to avoid version maintenance overhead.

## Reuse Existing Utilities

Before implementing asset references, resource URL construction, path handling, device detection, browser capability checks, or similar logic, inspect the project's `/utils` directory for existing utilities. If the repository uses `src/utils`, a shared package, or another location, inspect that location and its existing call sites instead. Do not duplicate resource URL construction, hardcode resource prefixes in components or hooks, or introduce another device detection implementation.

Read an existing utility's implementation and contract before reusing it. Check its inputs, return values, edge cases, and supported environments. Prefer reuse or a compatible extension when the existing implementation is suitable. If it is unsuitable, identify the specific gap before adding a separate implementation. Failure to find an exact function name is not evidence that the capability does not exist.

New shared utilities should have a clear shared purpose. Simple logic used by a single module may remain local; do not move every helper into `/utils`. Likewise, do not combine semantically different behavior merely to eliminate superficial duplication.

## Type Naming and Code Organization

Keep type, interface, and local object names short and precise. Do not repeat scope already conveyed by the directory or module. For example, internal types in `map/renderer` can use names such as `Options`, `State`, or `Context` instead of mechanically expanding them into `ProjectMapRendererOptions`. Brevity must not come at the cost of clarity or rely on obscure abbreviations.

Exported types, functions, and objects that will be used outside their immediate context may include the qualifiers needed to remain clear, such as `RendererOptions`. Even exported names should not reproduce the entire directory hierarchy. Do not export internal implementation details merely to justify a long name, and do not break an existing public API solely to shorten a name. Use clear local import aliases where needed to resolve naming conflicts.

Treat long type names as a code smell worth investigating. They may indicate repeated scope, excessive responsibilities, deep nesting, or unnecessary intermediate abstractions. Identify the cause before simplifying the name or restructuring the code; do not just truncate names mechanically. Preserve meaningful type constraints, and do not hide implementation problems behind broad `any` types, unjustified assertions, or suppression directives.

## Comments and Readability

Use comments to explain design decisions, important constraints, non-obvious behavior, and necessary compatibility handling. Explain why the code works this way rather than narrating each line. Document relevant input constraints and edge cases for complex algorithms or important public interfaces.

Update related comments and documentation when changing an implementation, and remove obsolete descriptions. Prefer clear names and straightforward structure when the code can communicate the intent itself. Avoid boilerplate commentary, TODOs without context, and claims that are no longer supported by the implementation.

## CSS, Theming, and Typography

- **Global theme tokens.** Declare day/night colors, borders, backgrounds, shadows, and opacities at the top of the stylesheet in `:root, :root[data-theme='light']` and `:root[data-theme='dark']` blocks using `@/styles/palette.scss` tokens. Use the pure grayscale tokens from that palette for non-accent UI text (`$black-0`, `$black-1`, `$grey-1`, `$grey-1-5`, `$grey-2`, `$grey-3`, `$mid`, `$white-3`, `$white-2`, `$white-1`, `$white-0`). Do not use tinted neutrals such as `#253837`, `#e7eeea`, `#232a2c`, `#f4f7fb`, `$dim-1`, or `$dim-2` for this text or derive its colors with `color-mix(in srgb, ...)`. CSS Modules emit these selectors globally because they contain no local class or ID. Reserve local declarations for per-instance layout and geometry. Do not add component overrides using `:global([data-theme='dark'])` or `:global(:root[data-theme='dark']) &`. Use `:root[data-theme-switching]` and `.theme-transition-scope` from `@/styles/themeTransition.scss` for theme transitions.
- **Regional font stacks.** The `atlos-region-fonts` PostCSS plugin in `scripts/fonts/vite-plugin.mjs` rewrites `HMSans` and the `UD_ShinGo Bold`, `DemiBold`, `Medium`, and `Regular` faces into `--font-*` properties bound by `useFontRegion` and `fontRegions.ts`. Spell `ShinGo` with a lowercase `o`. Use a unified fallback list such as `'HMSans_EN', 'HMSans', 'UD_ShinGo Medium', 'Noto Sans Arabic', 'Noto Sans Thai', sans-serif` to keep Latin and numeric faces first and let Japanese fall through the unavailable `--font-h` face to `UD_ShinGo`. Preserve that order in Japanese and avoid replacing the stack with a `:lang(ja)` override.
- **Japanese font weight.** `HMSans_EN` and CN/HK `HMSans` support weights `100 900`. `UD_ShinGo` faces are static and registered with `weight: 'normal'`. Exclude `font-weight` transitions and synthetic bold hover states from Japanese text matched by `:lang(ja)`.
- **Shared component styles.** Shared components under `src/component/` own their typography, surfaces, and interaction states directly in their stylesheets. Keep caller styles and mixins limited to placement and sizing. Check `talos/stylelint.config.js` before adding a `stylelint-disable` comment.

## Documentation standards

Create standalone documentation only when explicitly requested by a human.
Otherwise, place necessary explanations in code comments.

Apply these rules to both code comments and other documentation:

1. **Navigation:** apply this for tracked doc files. Link from entry points to task guides and narrower references
  as a directed acyclic graph (local tree-shaped graphs would be even better). Keep setup instructions with the subsystem that
  owns them.
  Reason: a cyclic doc graph would easily turn everything into a navigation hell and makes you confused where to place a new doc file.
2. **Stateless and self-contained:** text must be understandable without the agent
  session, PR discussion or other conversational context. Do not refer to local
  development documents or describe what the code used to do. References to
  external sources and GitHub issues or PRs are allowed.
  Reason: improve readability for both human and agents.
3. **Do not duplicate implementation:** explain decisions, constraints and reasons
  for surprising choices that the code cannot express. If a small implementation
  change elsewhere would make the text stale, remove the duplicated detail.
  Capture useful rationale directly; do not create formal ADRs by default.
  Reason: otherwise, the documentation turns stale quickly.
4. **Trials and previous failures**: do not maintain seperate "history" files to track previous behaviours. Instead, document that something has failed (e.g. algorithm pieces, hyperparameters) (i) near the code that implements it (like in point 3 above), and/or (ii) in the PR or commit message that brings the lesson.
  Reason: history files are hard to maintain and turns into staled slop easily. Writing trials and lessons near implementation at least gives the observability (via git blame) and tends to make them less stale (when you clean up code, you clean up those decisions as well).
5. **How-to and handoff exception:** a human-requested explanation saved for another
  human or agent may repeat necessary implementation details. State its scope and
  freshness conditions, and update or remove it when it becomes outdated.

## Route Solver Handoff

Before investigating or changing Ganglia/World route solving, spatial generation,
action discovery, caching, or solver performance, read the two canonical English
records in the Ganglia repository:

- [Current implementation and open work](../Ganglia/docs/handoff/handoff.md).
- [Strategy history and testing standards](../Ganglia/docs/handoff/history.md).

The links assume a sibling Ganglia checkout; locate that repository if the workspace
layout differs. Check the recorded versions against current source and the user's
latest requirements. Consult implemented, rejected, reverted, and inconclusive
approaches before repeating work; identify the changed premise for a retry.

Keep both records synchronized with completed solver optimization work, including
Atlos integration changes. Update `handoff.md` for resulting behavior, code ownership,
cache/model contracts, and remaining gaps. Update `history.md` for strategies tried,
their outcomes and reasons, actual input/code bindings, measurements, checks, and
changed testing standards. Verify an unaffected record remains accurate instead of
making a cosmetic edit. Keep both records in English; do not add another numbered
handoff or duplicate their status elsewhere. Historical test results do not count
as validation of a new change. Follow the focused testing standards in `history.md`
alongside the required checks below.

## Working on Route Solver (Ganglia)

For Ganglia solver work, follow [the package rules](talos/packages/ganglia/AGENTS.md).
For World integration, start at [the World guide](talos/docs/world.md).

## Testing and Validation

Concentrate testing after the current refactor or feature change is complete and the implementation has stabilized. Do not repeatedly run tests, full builds, or broad checks after every few file edits. During implementation, use code inspection, call-site checks, and diff review to guide the work. When execution is necessary to diagnose a specific issue, use a minimal reproduction or focused diagnostic rather than repeatedly running the entire validation suite.

Do not overuse tests. Reuse existing coverage and add tests when important behavior, edge cases, real regression risks, or required contracts lack protection. Do not pile tests onto simple, low-risk changes. Avoid tests that merely mirror the implementation, assert incidental internal structure, or rely on excessive mocks with little diagnostic value. Do not create maintenance overhead solely to increase coverage numbers.

Once the code is stable, run the necessary tests, type checks, lint checks, or builds as a focused validation pass. Start with directly affected paths and broaden validation only for a concrete related risk or an established project requirement. Stop repeating checks once the available evidence sufficiently covers the change. This does not permit skipping required project checks.

When a test fails, investigate both the test's assumptions and the implementation. Trace inputs, state changes, call paths, and actual outputs to distinguish implementation defects, outdated tests, and environment problems. Never make a failure disappear solely by changing expected values, weakening assertions, skipping cases, bulk-updating snapshots, or expanding mocks in ways that conceal a real defect.

A test may be corrected when evidence shows that it conflicts with an explicitly changed requirement or contains its own defect. Explain that evidence and verify that the implementation satisfies the intended behavior. After fixing the code, validate the original failure and any necessary related scenarios. After correcting a test, confirm that it would still detect the relevant real defect. Passing tests alone are not proof of correctness.

## Commits and Tool Selection

Periodically organize changes into local commits at coherent work milestones. Separate commits by logical purpose and keep their diffs easy to review. Avoid combining unrelated changes or creating a fragmented commit for every tiny edit. Commit messages should accurately explain the purpose of the change. Group one complete feature or fix, including its implementation, focused validation, and directly related documentation, into one commit once the work is stable; do not create intermediate commits for partial experiments or single-file adjustments. Before committing, inspect the staged diff, ensure it contains only the current task's changes, and complete the necessary validation for that commit.

Commit cleanup should normally be limited to local commits created for the current task. Do not rewrite the user's existing or shared history without authorization. **Do not push to a remote unless the user explicitly authorizes it.** Permission to create local commits is not permission to push, and using another tool does not bypass this restriction.

Publishing and deployment must run from the original, asset-complete Atlos checkout, with its private assets, tile directories, generated fonts, and deployment configuration present. **Do not publish or deploy from isolated Git worktrees, temporary checkouts, or separate clones.** Missing local assets must never be treated as an empty dataset for reconciling or deleting remote objects.

### Selecting a release while work runs in parallel

When asked to release, follow [Selective releases](talos/RELEASE.md#selective-releases). Default to the current `main` plus the changes requested from this task, including their dependencies. Select commits or hunks by intent. Leave other branches, experiments and unrelated working changes alone. Shipping a candidate does not require merging branches, moving `main` or pushing.

Compare each requested site's last release with the candidate. Preserve active fixes from earlier releases that have yet to land on `main` unless intentionally superseded or rolled back. If another release wins during preparation, refresh the candidate before uploading. Coordinate same-site publishes one at a time. State the base, included work, exclusions and targets briefly, then proceed under the existing authorization. Ask only when the intended result is genuinely ambiguous.

Use an independent build directory when the checkout is mixed. Build and check the selected source once, then publish those exact files from the original checkout with `pnpm run publish --target … --dist-dir …`. Prefer the smallest release covering the full difference from the live site. Keep unrelated sites and Workers untouched.

For full-site release candidates, prefer `--split-tiles` on both build and publish when the original checkout has the matching publisher. Keep normal self-contained builds for offline archives and local previews. Never pass a split candidate to an older publisher or upload its application directory alone.

### Tool selection

Prefer `rclone` for Cloudflare R2 file management and transfers, reusing existing configuration where available. Before operations that overwrite or delete data, verify the bucket, paths, and affected scope. Prefer the `gh` CLI for GitHub operations involving repository information, issues, pull requests, reviews, or Actions. Use `git` for local version control. Use an alternative only when the preferred tool is unavailable or cannot meet the task's requirements, and explain the reason instead of introducing redundant scripts.

## Code Review Guidelines

Start with the current diff and inspect the relevant callers, dependencies, and existing conventions to understand its actual impact. Prioritize correctness, regressions, interface and data contracts, error handling, and edge cases. Do not limit the review to surface-level style, and do not turn it into an unrestricted repository cleanup.

Check that the scope matches the task. Look for unrelated edits and avoidable interface changes, dependencies, abstraction layers, or compatibility branches. If a nominally behavior-preserving refactor changes user-visible behavior or an existing contract, flag it for explanation and validation.

Pay particular attention to reinvented utilities. Check whether asset handling, device detection, and similar logic reuse `/utils` or existing shared modules; whether new helpers duplicate established capabilities; and whether multiple modules repeat the same conditions, constants, or resource rules. When recommending reuse, identify the actual existing utility and explain why it applies rather than vaguely requesting another abstraction.

Inspect long type names, repeated scope, unnecessary exports, excessive wrappers, and poorly divided responsibilities. Distinguish internal names from public names that need context across modules. Judge names in their usage context rather than treating every long name as a defect or requesting unrelated renaming based on personal preference.

For CSS changes, verify root-level theme tokens and shared theme transitions, exact regional font names and fallback order, and Japanese hover behavior without weight animation or synthetic bold. Verify that non-accent UI text uses the pure grayscale palette tokens specified in Global theme tokens. Check that shared components own their styles and that lint suppressions are needed under the current configuration.

Check whether tests address real risks, whether expensive validation was repeatedly run before the implementation stabilized, and whether test changes conceal implementation defects. Pay close attention to removed assertions, relaxed expectations, skipped cases, snapshot updates, and expanded mocks. Confirm that the relevant implementation was investigated rather than merely adjusting tests until they passed.

Also check comment accuracy, commit organization, tool choices, and any unauthorized remote pushes. Evaluate execution order, tool use, and push activity only from available records; do not infer that an operation occurred from the code diff alone.

Present findings in order of severity. Each finding should identify a specific location, supporting evidence, the triggering conditions or practical impact, and an appropriate fix direction. Separate required fixes from optional improvements, and do not invent findings to fill a quota. If no substantive issues are found, say so and describe the review's validation scope and remaining uncertainties. At completion, report the main changes, actual validation results, unresolved issues, and local commit status accurately. Never describe checks that were not run or did not finish as passing.
