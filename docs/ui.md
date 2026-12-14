# The review app UI

How the screens are organized, the keyboard map, the accessibility decisions, the copy rules, and the checks that keep
them true. Design tokens and components are in [`DESIGN.md`](../DESIGN.md); what the product is for, in
[`PRODUCT.md`](../PRODUCT.md). The app is `app/brickfill/client` (React, AppKit UI, Tailwind v4).

## Organization

**Seven destinations in two groups** (`components/AppShell/navigation.ts`), the same on every page:

| Group | Destination | Path | Page |
|---|---|---|---|
| Work | Overview | `/` | `OverviewPage` |
| Work | Review | `/review`, `/review/:ean`, `/review/batch` | `ReviewIndexPage`, `WorkstationPage`, `BatchPage` |
| Work | Catalog | `/catalog` (`?view=gallery` for the photo grid) | `CatalogPage` |
| Work | Runs | `/runs`, `/runs/:requestId` | `RunsPage` |
| Configure | Rules | `/rules`, `/rules/:categoryId`, `/rules/templates/:id` | `RulesPage`, `TemplateEditorPage` |
| Configure | Team | `/team` | `TeamPage` |
| Configure | Audit | `/audit` | `AuditPage` |

The addresses of 0.4.x (`/catalog/:ean`, `/settings`, `/templates`, `/attributes`, `/instructions`) redirect, query and
hash kept. From 768 px the shell is a 240 px sidebar; below it, a sticky 56 px top bar and a bottom tab bar with four
destinations and a "More" sheet (help, language, the rest).

**Where code lives** (`client/src`): `pages/` one file per route; `components/<area>/` the parts of a page (`review`,
`evidence`, `images`, `catalog`, `runs`, `rules`, `team`, `audit`); `components/AppShell/` the shell; shared pieces
(`WorkflowBadge`, `FlagTag`, `QualityBadge`, `ConflictDialog`, `ShortcutsDialog`, `CommandPalette`) at the top of
`components/`; `lib/` pure logic with its tests (workflow vocabulary, shortcuts, image order, review queue, drafts,
API clients typed with zod); `i18n/` the translator and the three locales.

**One vocabulary for state.** The server derives a product's workflow state; the client only draws it
(`lib/workflow.ts`, `WorkflowBadge`). No component maps a raw review or enrichment status to a tone; `lib/workflow.ts` is the only mapping.

| State | Icon | Tone | Fill | Border | Tokens |
|---|---|---|---|---|---|
| Not enriched | CircleDashed | neutral | outline | solid | `--state-not-enriched-*` |
| Enriching | LoaderCircle (spins) | info | soft | solid | `--state-enriching-*` |
| Awaiting review | Clock | warning | soft | solid | `--state-awaiting-*` |
| In review | Eye | quiet | soft | solid | `--state-in-review-*` |
| Approved | CircleCheck | success | soft | solid | `--state-approved-*` |
| Published | CircleCheckBig | success | solid | solid | `--state-published-*` |
| Reopened | RotateCcw | warning | soft | dashed | `--state-reopened-*` |
| Rejected | CircleX | danger | soft | solid | `--state-rejected-*` |

A state is always icon, label and tone together; states that share a tone differ by icon, fill or dash. No state token
reaches the action color (`theme.test.ts`).

**Drafts and conflicts.** Edits are held in `lib/draft-store.ts`. A save that loses a race gets a 409 whose body names
the latest event; `ConflictDialog` keeps what was typed and says what changed.

## Keyboard

Registered once in `lib/shortcuts.ts`; the `?` dialog is generated from the same list, so the help cannot drift. Single
keys are off in fields and dialogs and can be switched off for everyone (voice control, dictation) in the `?` dialog.
Keys are not translated. `Mod` is ⌘ on macOS and Ctrl elsewhere.

| Scope | Keys | Action |
|---|---|---|
| Everywhere | `Mod K` | Command palette: go to a page, open a product by GTIN |
| Everywhere | `?` | Shortcuts dialog |
| Everywhere | `G` then `O` `R` `C` `U` `L` `A` | Go to Overview, Review, Catalog, Runs, Rules, Audit |
| Lists | `/` · `J` `K` · `Enter` | Search · previous, next · open (`J` is previous, `K` is next) |
| Workstation, values | `J` `K` · `A` · `E` · `R` · `C` | Previous, next value (`J` up, `K` down) · accept · edit · clear (asks why) · compare with the published version |
| Workstation, product | `I` `V` · `[` `]` · `Mod Enter` · `Shift R` | Images, Content · previous, next product · approve (saves the edit instead while one is open) · reject |
| Editing a value | `Mod Enter` · `Esc` | Save (when it can be saved) · cancel; a changed form asks before it is discarded |
| Workstation, list | `↑` `↓` | Move between values (focus follows) |
| Images | `Space` · `P` · `Alt ←` `Alt →` · `X` · `O` · `A` | Pick · make cover · earlier, later · reject · original · confirm the set |
| Guarded batch | `A` · `R` | Sample item passes · has a defect |

Every key has a visible button; the drag of an image has buttons and keys too (WCAG 2.5.7). Each approval has a 10 s
Undo, and nothing auto-advances: after a decision focus lands on "Next", and the person presses it.

## Accessibility decisions

Target: WCAG 2.2 AA. What is decided, and what checks it:

- **Contrast** of every foreground and background pair, light and dark (table below), 4.5:1 for text and 3:1 for the edge
  of a control, a focus ring and a state fill. `contrast-table.test.ts` fails under it and checks this document is current.
- **Never color alone.** Every state, flag and quality verdict is icon, label and tone. Field outlines are their own
  token (`--input`, 3:1), distinct from the decorative `--border`.
- **Dark outline controls** fill with the card surface. AppKit fills them with `--input` at 30%, which put placeholders
  at 4.3:1; `index.css` overrides it for both ways dark is switched on.
- **Focus order is document order.** No positive `tabindex`; the skip link is the first stop; the decision bar is the
  last stop of the workstation, before the phone's tab bar. `e2e/specs/focus-walk.spec.ts` walks the workstation, the
  Images step and the Catalog gallery on a desktop and a phone and asserts the order.
- **Focus not obscured (2.4.11).** The sticky header, decision bar and tab bar are accounted for in
  `scroll-padding-top/bottom` through `--sticky-top` and `--sticky-bottom` (phone: both 3.5 rem, the second plus the safe
  area; the workstation adds the decision bar's measured height). The same specs check, at every stop, that the middle
  of the focused control is not covered.
- **Dialogs** trap focus and give it back. A dialog opened by a shortcut or a state flag has no trigger for Radix to
  return to, so `lib/return-focus.ts` remembers what had focus. The phone's evidence sheet and image details drawer
  take focus when they open (`autoFocus` of the vaul drawer), so Tab never walks the rows behind them.
- **Targets.** 32 px with a mouse, 44 px on touch (`pointer: coarse`); small custom controls grow an invisible hit area.
- **Motion.** Controls animate colors, never opacity (a half-faded button fails contrast in the frame axe reads);
  `prefers-reduced-motion` zeroes every duration. State always shows in text too.
- **Names and live regions.** One `h1` per page; icon-only buttons have names; an image reorder or pick is announced in a live
  region in the person's language, and a decision's result is a status region.
- **Language.** `<html lang>` follows the UI language; catalog values are never translated.

### Contrast

Computed from `client/src/index.css` by `lib/contrast.ts`; ✗ marks a failure (none today). Chart colors 2 to 5 are not
drawn anywhere (`--chart-3` is 1.9:1 on a card and would fail); `contrast-table.test.ts` fails if one is used before it
has a pair here. To rewrite the table after a token change:
`UPDATE_UI_DOC=1 npx vitest run client/src/contrast-table.test.ts` (from `app/brickfill`).

**Checkbox, radio and switch** are measured in the browser, not only from tokens: `e2e/specs/surfaces.spec.ts` ("the
shared form controls") reads the computed colors of the real controls in unchecked, checked, indeterminate, hover, focus
and disabled, in light and dark, and fails when the mark is under 4.5:1 against its fill (3:1 for the thumb of a switch
that is off) or the edge is under 3:1 against what is behind it. axe does not see this: a dark tick on a dark fill passes
it. A disabled control is not half-transparent (that would drop its edge under 3:1): it is drawn quiet with `--muted`,
a dashed `--input` edge and a `--muted-foreground` mark. The table rows named "Checkbox, radio and switch", "Radio dot"
and "Disabled" are the token pairs behind it.

<!-- contrast-table:start -->

| Use | Foreground | Background | Min | Light | Dark |
|---|---|---|---|---|---|
| Body text | `--foreground` | `--background` | 4.5:1 | 18.05:1 | 15.21:1 |
| Card text | `--card-foreground` | `--card` | 4.5:1 | 18.05:1 | 13.57:1 |
| Popover and dialog text | `--popover-foreground` | `--popover` | 4.5:1 | 18.05:1 | 12.61:1 |
| Secondary text on the page | `--muted-foreground` | `--background` | 4.5:1 | 4.99:1 | 7.04:1 |
| Secondary text on a card | `--muted-foreground` | `--card` | 4.5:1 | 4.99:1 | 6.28:1 |
| Secondary text on an inset panel or table header | `--muted-foreground` | `--muted` | 4.5:1 | 4.65:1 | 5.83:1 |
| Secondary text on the sidebar | `--muted-foreground` | `--sidebar` | 4.5:1 | 4.65:1 | 6.64:1 |
| Text on a secondary surface | `--secondary-foreground` | `--secondary` | 4.5:1 | 16.84:1 | 11.35:1 |
| Primary action label | `--primary-foreground` | `--primary` | 4.5:1 | 5.08:1 | 5.90:1 |
| Primary action label on hover | `--primary-foreground` | `--primary-hover` | 4.5:1 | 7.99:1 | 10.29:1 |
| Selected row and hovered control text | `--accent-foreground` | `--accent` | 4.5:1 | 7.15:1 | 7.33:1 |
| Link and action text on the page | `--primary` | `--background` | 4.5:1 | 5.08:1 | 5.90:1 |
| Sidebar text | `--sidebar-foreground` | `--sidebar` | 4.5:1 | 16.84:1 | 14.35:1 |
| Active sidebar item | `--sidebar-accent-foreground` | `--sidebar-accent` | 4.5:1 | 6.70:1 | 7.33:1 |
| Error text | `--destructive` | `--background` | 4.5:1 | 5.34:1 | 6.80:1 |
| Error text on a card | `--destructive` | `--card` | 4.5:1 | 5.34:1 | 6.06:1 |
| Error text on its soft surface | `--destructive` | `--danger-soft` | 4.5:1 | 4.64:1 | 5.62:1 |
| Success text | `--success` | `--background` | 4.5:1 | 5.18:1 | 10.17:1 |
| Warning text | `--warning` | `--background` | 4.5:1 | 6.45:1 | 10.76:1 |
| Success text on its soft surface | `--success` | `--success-soft` | 4.5:1 | 4.66:1 | 7.06:1 |
| Warning text on its soft surface | `--warning` | `--warning-soft` | 4.5:1 | 5.88:1 | 7.90:1 |
| Info text on its soft surface | `--info` | `--info-soft` | 4.5:1 | 5.68:1 | 6.85:1 |
| State tag: not-enriched | `--state-not-enriched-fg` | `--state-not-enriched-bg` | 4.5:1 | 4.99:1 | 7.04:1 |
| State tag: enriching | `--state-enriching-fg` | `--state-enriching-bg` | 4.5:1 | 5.68:1 | 6.85:1 |
| State tag: awaiting | `--state-awaiting-fg` | `--state-awaiting-bg` | 4.5:1 | 5.88:1 | 7.90:1 |
| State tag: in-review | `--state-in-review-fg` | `--state-in-review-bg` | 4.5:1 | 16.84:1 | 11.35:1 |
| State tag: approved | `--state-approved-fg` | `--state-approved-bg` | 4.5:1 | 4.66:1 | 7.06:1 |
| State tag: published | `--state-published-fg` | `--state-published-bg` | 4.5:1 | 5.18:1 | 10.17:1 |
| State tag: reopened | `--state-reopened-fg` | `--state-reopened-bg` | 4.5:1 | 5.88:1 | 7.90:1 |
| State tag: rejected | `--state-rejected-fg` | `--state-rejected-bg` | 4.5:1 | 4.64:1 | 5.62:1 |
| Image quality: good | `--quality-good-fg` | `--quality-good-bg` | 4.5:1 | 4.66:1 | 7.06:1 |
| Image quality: check | `--quality-check-fg` | `--quality-check-bg` | 4.5:1 | 5.88:1 | 7.90:1 |
| Image quality: poor | `--quality-poor-fg` | `--quality-poor-bg` | 4.5:1 | 4.64:1 | 5.62:1 |
| Destructive button label (AppKit: white on destructive, 60% over the dialog in dark) | `--destructive-foreground` | `--destructive` | 4.5:1 | 5.34:1 | 5.18:1 |
| Field outline on the page | `--input` | `--background` | 3:1 | 3.47:1 | 4.24:1 |
| Field outline on an inset panel | `--input` | `--muted` | 3:1 | 3.24:1 | 3.52:1 |
| Checkbox, radio and switch edge on a card | `--input` | `--card` | 3:1 | 3.47:1 | 3.79:1 |
| Checkbox, radio and switch edge on a popover or dialog | `--input` | `--popover` | 3:1 | 3.47:1 | 3.52:1 |
| Radio dot on a card | `--primary` | `--card` | 4.5:1 | 5.08:1 | 5.27:1 |
| Radio dot on a popover or dialog | `--primary` | `--popover` | 4.5:1 | 5.08:1 | 4.89:1 |
| Disabled checkbox or radio: mark on its quiet fill | `--muted-foreground` | `--muted` | 4.5:1 | 4.65:1 | 5.83:1 |
| Disabled switch: thumb on its track | `--background` | `--muted-foreground` | 4.5:1 | 4.99:1 | 7.04:1 |
| Focus ring on the page | `--ring` | `--background` | 3:1 | 5.08:1 | 5.90:1 |
| Focus ring on a card | `--ring` | `--card` | 3:1 | 5.08:1 | 5.27:1 |
| Focus ring on the sidebar | `--sidebar-ring` | `--sidebar` | 3:1 | 4.74:1 | 5.57:1 |
| Primary fill against the page (button edge) | `--primary` | `--background` | 3:1 | 5.08:1 | 5.90:1 |
| Published tag fill against the page | `--state-published-bg` | `--background` | 3:1 | 5.18:1 | 10.17:1 |

<!-- contrast-table:end -->

## The edit bar

While a value is being edited (and only then) **Cancel and Save are pinned to the bottom of the evidence panel**: the
side pane, the bottom sheet of a phone (with the home-indicator inset) and the drawer all hold it. The form above
scrolls; the bar does not, so the confirmation is in the window however tall the form is (a Critical value has the
value, the reason and the whole evidence form) and the person remembers to finish. `EvidencePanel` renders an empty slot
below its scrolling body only while an edit is open, and `ValueEditor` (which owns the typed state) draws the bar into
it, so the form's state and its bar never separate and the bar comes after the form in the focus order.

- **Status** (`role=status`, polite): "Unsaved change" with a dot (not color alone) once anything differs from the
  published value, and, while Save is off, the reason in words ("Add a source to save", "Add a reason to save", "Fix the
  checks to save"). Save keeps one label and points to the status with `aria-describedby`, so it is never a silently
  disabled button.
- **Keys:** `Mod Enter` saves from any field or button of the editor when it can be saved; when it cannot, nothing
  happens (it never reaches the Approve key while the editor is open). `Esc` closes an untouched editor; a changed one
  opens "Discard this edit?" with "Keep editing" focused first, and Keep gives focus back to the field it left.
  The Cancel button is the explicit, labelled way out and closes at once, as before. The bottom sheet does not close by
  Esc, swipe or a tap outside while an edit is open, so none of them can lose the edit.
- **Never covers the field:** the bar is a layout row under the scrolling body, not an overlay, so a focused control is
  always scrolled into the body above it (WCAG 2.4.11); the body also has a `scroll-py` margin. While an edit is open the
  panel's header takes less height.
- **Approve is demoted, not hidden:** with the edit bar on screen the decision bar shows "Save or cancel the edit before
  approving", Approve is outline and off, Skip and Reject keep working. Hiding the bar would move the page when an edit
  opens; leaving Approve primary would put two primary buttons side by side, and an approval then would leave the unsaved
  edit out of what is approved.
- **Targets and motion:** 44 px on coarse pointers, no animation (so nothing to turn off for reduced motion), no layout
  shift: the bar appears in the same commit as the form it belongs to.
- **Laws of UX:** Zeigarnik (an unfinished task is remembered when it stays in sight), Fitts (the target sits next to the
  work and is large on touch), Hick and Doherty are not harmed (two actions, no delay added; the confirmation question
  appears only when something would be lost).

`e2e/specs/workstation-edit.spec.ts` ("the edit bar") checks the bar is in the window at 1280x720, 1024x640 and 390x844
for a form taller than the window, the status, the keys, the demoted Approve and that the focused field is above the bar.

## Segmented control

`components/SegmentedControl.tsx`: one joined control for **mutually exclusive filters of one set**. The options touch,
the group draws the one border and the dividers, exactly one option is selected. It is a Radix `ToggleGroup`
(`type="single"`), so the roving focus and the group semantics are the library's: Tab enters on the selected option,
the arrow keys move through the others, and choosing the chosen option again keeps it (a filter always has one choice).
The selected option is told by a fill (`--accent`), a heavier weight and an inset `--primary` edge, not by color alone,
in light and dark. Options share the width and wrap their label (a longer language, 390 px); under a coarse pointer
each is at least 44 px tall.

Used by: the Audit actor filter (Everyone / People / AI / System) and the "Needs review" stage chips of the Catalog.
Left as they are, because they are not exclusive filters of one set: the Catalog and Workstation tabs (navigation
between panels, underlined), the evidence view toggle (Crop / Screenshot, a view of one image, already a joined pair),
the image choice rows (`ChoiceRows`, a form value), the reject reasons (a form value) and the architecture diagram
toggles (independent switches). `e2e/support/segmented.ts` measures the joined shape, one selection, arrow keys, the
44 px height and the fit at 390 px.

## Copy

Three languages, each a folder of namespaces under `client/src/i18n/locales/` (en, pt-BR, es). Rules: one key per
sentence, `{{placeholder}}` for values, `_one` / `_other` for counts, `Intl` for dates and numbers in the active
language, shortcuts and catalog data untranslated, reasons stored by code with translated labels.

**Voice.** Plain and factual; a control names its action, an error names the problem and how to recover. pt-BR speaks
to "você", es to "tú" (never "usted").

**Terms** (`i18n/locale-review.test.ts` keeps the starred rows from drifting):

| Concept | en | pt-BR | es |
|---|---|---|---|
| The review step * | Review | Conferência, conferir | Revisión, revisar |
| The person who does it * | Reviewer | Conferente | Revisor |
| Awaiting / in review * | Awaiting review / In review | Aguardando conferência / Em conferência | Pendiente de revisión / En revisión |
| A saved version number | revision 3 | revisão 3 | revisión 3 |
| Approve, reject * | Approve, Reject | Aprovar, Rejeitar | Aprobar, Rechazar |
| Enrich | Enrich | Enriquecer | Enriquecer |
| Run | Run | Execução | Ejecución |
| Batch, sample | Batch, sample | Lote, amostra | Lote, muestra |
| Evidence, source | Evidence, source | Evidência, fonte | Evidencia, fuente |
| Cover image | Cover | Capa | Portada |
| Queue | Queue | Fila | Cola |
| Team, requester | Team, requester | Equipe, solicitante | Equipo, solicitante |

In pt-BR "revisão" is only a version number (rules, templates), so a reader never confuses a saved version with the
review step.

**Checked by machine** (`i18n.test.ts`, `locale-review.test.ts`): every key in every language with the English
placeholders; `_one` and `_other` present in all three; no English function words in pt-BR or es, no Portuguese in es,
no Spanish in pt-BR; no string left identical to English except product and partner names and one-word cognates; the
terms above; the tone; no fixed locale or `toFixed` in date and number code.

**For a native reader** (not machine-checkable; the checklist for the pull request that introduced it):
- pt-BR: is "Conferência" the word your team uses for the review step; "Conferente" for the person; "Execução" for a
  run; "Lote" and "amostra" in the guarded batch.
- es: one regional variety. Today the strings mix Spain and Latin America (`coste` 5 and `costo` 4, `pulsa` and
  `presiona`, `añadir` and `agregar`); pick one and align.
- Tone of the errors, and of the confirmation that spends credits.
- Plural of "0 products" (pt-BR reads zero as singular, es as plural) and of numbers over a million ("1 millón de").
- Date, number and relative-time output in each language (`Intl`, so it follows the browser, not a fixed pattern).
- Known untranslated by choice: "Meta description", "Stack trace", Firecrawl's `Search` `Scrape` `Actions`, SKU names.
- Known gap: the sharpness of an image (`lib/images.ts`) prints with a dot in every language (`toFixed`).

## Layout checks

`en-XA` is a pseudo-locale for dev builds (`i18n/pseudo.ts`): English with accents and every word about 40 percent
longer, built from the English files. Open the app with `localStorage.setItem('brickfill.language', 'en-XA')` and
reload; a production bundle does not contain it. `e2e/specs/en-xa.spec.ts` runs every screen in it at 1280 and 390 px
(and in pt-BR at 390 px; the screens are those of `e2e/support/routes.ts` without the old redirecting addresses): no state tag, flag, badge, button, tab or table head is ellipsized, taller or wider than its
box, or clipped by a parent, and the page never scrolls sideways. Only identifiers and catalog values may truncate;
mark them `data-truncate`. The axe matrix is `e2e/specs/routes.spec.ts`: every route of `e2e/support/routes.ts` (a new
route is added there once), WCAG A and AA rules, any impact, in light and dark and in en, pt-BR and es; the same specs
check the 44 px targets on a phone.

Run them: see `app/brickfill/e2e/README.md`; `E2E_SHOTS_DIR=<dir>` also writes a screenshot of each screen.
