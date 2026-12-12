---
name: BrickFill
description: Evidence-first catalog enrichment on Databricks, a review app that reads as part of the Databricks workspace it runs in.
colors:
  action-blue: "#2272b4"
  action-blue-foreground: "#ffffff"
  action-blue-deep: "#0e538b"
  blue-wash: "#edf3f9"
  sidebar-selected: "#e4ecf4"
  slate-ink: "#11171c"
  slate-secondary: "#5f7281"
  white: "#ffffff"
  cool-gray-surface: "#f6f7f9"
  cool-border: "#d1d9e1"
  field-outline: "#7a8c9b"
  success: "#277c43"
  success-soft: "#e9f6ec"
  warning: "#8a5100"
  warning-soft: "#fff4d6"
  info-violet: "#5b4fb8"
  info-violet-soft: "#f1effb"
  danger: "#c82d4c"
  danger-soft: "#fcebee"
  brick: "oklch(0.553 0.174 38.4)"
typography:
  page-title:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.375rem"
    fontWeight: 600
    lineHeight: "1.75rem"
    letterSpacing: "-0.025em"
  dialog-title:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "-0.025em"
  metric:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 600
    lineHeight: "2rem"
    fontFeature: "tnum"
  panel-title:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: 1
  body:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: "1.25rem"
  reading:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: "1.75rem"
  table-head:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 600
    lineHeight: 1.4
  label:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: "1.25rem"
  editorial:
    fontFamily: "ui-serif, 'Iowan Old Style', 'Palatino Linotype', Georgia, serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: "1.75rem"
  wordmark:
    fontFamily: "ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 800
    lineHeight: 1
    letterSpacing: "-0.025em"
rounded:
  tag: "4px"
  control: "6px"
  panel: "8px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "20px"
  2xl: "24px"
  3xl: "32px"
  control: "32px"
  touch: "44px"
  sidebar: "240px"
components:
  button-primary:
    backgroundColor: "{colors.action-blue}"
    textColor: "{colors.action-blue-foreground}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "6px 12px"
    height: "32px"
  button-primary-hover:
    backgroundColor: "{colors.action-blue-deep}"
    textColor: "{colors.action-blue-foreground}"
  button-outline:
    backgroundColor: "{colors.white}"
    textColor: "{colors.slate-ink}"
    rounded: "{rounded.control}"
    padding: "6px 12px"
    height: "32px"
  button-outline-hover:
    backgroundColor: "{colors.blue-wash}"
    textColor: "{colors.action-blue-deep}"
  button-icon:
    backgroundColor: "{colors.white}"
    textColor: "{colors.slate-ink}"
    rounded: "{rounded.control}"
    size: "32px"
  input:
    backgroundColor: "{colors.white}"
    textColor: "{colors.slate-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "4px 12px"
    height: "32px"
  sidebar-item:
    textColor: "{colors.slate-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "0 10px"
    height: "32px"
  sidebar-item-active:
    backgroundColor: "{colors.sidebar-selected}"
    textColor: "{colors.action-blue-deep}"
  panel:
    backgroundColor: "{colors.white}"
    textColor: "{colors.slate-ink}"
    rounded: "{rounded.panel}"
    padding: "24px"
  table-header:
    backgroundColor: "{colors.cool-gray-surface}"
    textColor: "{colors.slate-secondary}"
    typography: "{typography.table-head}"
    height: "36px"
  tag-neutral:
    backgroundColor: "{colors.white}"
    textColor: "{colors.slate-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.tag}"
    padding: "2px 8px"
  tag-quiet:
    backgroundColor: "{colors.cool-gray-surface}"
    textColor: "{colors.slate-ink}"
    rounded: "{rounded.tag}"
    padding: "2px 8px"
  tag-info:
    backgroundColor: "{colors.info-violet-soft}"
    textColor: "{colors.info-violet}"
    rounded: "{rounded.tag}"
    padding: "2px 8px"
  tag-success:
    backgroundColor: "{colors.success-soft}"
    textColor: "{colors.success}"
    rounded: "{rounded.tag}"
    padding: "2px 8px"
  tag-warning:
    backgroundColor: "{colors.warning-soft}"
    textColor: "{colors.warning}"
    rounded: "{rounded.tag}"
    padding: "2px 8px"
  tag-danger:
    backgroundColor: "{colors.danger-soft}"
    textColor: "{colors.danger}"
    rounded: "{rounded.tag}"
    padding: "2px 8px"
---

# Design System: BrickFill

## Overview

**Creative North Star: "Native to the Workspace"**

BrickFill is the Databricks workspace product UI, played straight. The curator opens the app from the workspace and
finds no seam: the left sidebar, the gray table headers, the 4px status tags, the underline tabs and the one blue
button act like the rest of Databricks. Attention goes to the values and their proof. The next decision is always the
blue button.

The system is Databricks AppKit UI (shadcn components on Tailwind v4), themed through its CSS variables in
`app/brickfill/client/src/index.css`. An unlayered convention layer keyed on each component's `data-slot` applies the
workspace conventions to the AppKit components themselves:
- borders instead of card shadows;
- rectangular tags;
- 32px controls;
- gray table headers;
- underline tabs.

New screens inherit all of this by using the AppKit components and do not restyle them locally. The world is cool and
exact: white surfaces, a cool gray secondary surface, near-black slate text, 1px cool-gray borders, and workspace
density. The one warm note is the brick fill of the BrickFill mark.

It replaces an earlier warm workbench world (cream paper, terracotta action color, soft pill badges, top navigation).
None of those devices carry over.

**Key Characteristics:**
- White and cool gray surfaces, slate text, 1px cool borders; flat panels with no shadow at rest.
- Databricks action blue for the primary action, the current place, links, selection and focus, and nothing else.
- Status tags are 4px rectangles: a soft tone surface, same-hue text, an icon and a label.
- The system sans at workspace density: 14px controls and tables, 32px controls with a mouse, 44px on touch.
- A fixed 240px left sidebar on desktop; on phones a top bar and a bottom tab bar.
- Light and dark themes with their own values (dark is Databricks' navy-slate, not an inversion), and an optional
  customer accent that replaces only the blue.

## Colors

A cool, near-monochrome workspace palette with one action blue, four status tones and a single warm brand note.

### Primary
- **Action Blue** (`action-blue`): the Databricks primary. It is used for the filled primary button ("Open review
  queue", "Save settings", "Next to review"), the active tab's underline, links, focus rings, native checkboxes, the
  caret and text selection (at 22%). In dark it is `#4299e0` with near-black text.
- **Deep Action Blue** (`action-blue-deep`): the hover and press step of the primary button, and the text color on the
  blue washes. In dark it is the lighter `#8acaff`.
- **Blue Wash** (`blue-wash`): the hover surface of outline and ghost controls and of selected rows.
- **Sidebar Selected** (`sidebar-selected`): the surface of the current sidebar item, under Deep Action Blue text.
- **Customer accent:** `BRAND_ACCENT_COLOR` (applied by `lib/branding.ts`) replaces the primary, the ring, the
  sidebar primary and ring, and chart-1. It picks white or slate text by contrast and derives its own hover step
  (the accent mixed 78% with black or white). It never touches the status tones or the brick.

### Neutral
- **Slate Ink** (`slate-ink`): all text and headings; also the dark theme's page background.
- **Slate Secondary** (`slate-secondary`): descriptions, metadata, help text, table header text, inactive tabs and
  placeholders.
- **White** (`white`): the page, panels, popovers and fields.
- **Cool Gray Surface** (`cool-gray-surface`): the sidebar, the mobile top bar, table header rows, quiet tags and
  inset panels.
- **Cool Border** (`cool-border`): every decorative 1px line (panel edges, row dividers, the tab baseline, the sidebar
  edge, the dividers of the summary panel).
- **Field Outline** (`field-outline`): the border of inputs, selects and textareas. It is at least 3:1 against white
  and the gray surface (WCAG 1.4.11), unlike the decorative Cool Border.

### Status tones
Each tone is a soft surface carrying text of the same hue, always with an icon and a word.
- **Success Green** (`success`, `success-soft`): approved and published, good image quality, official source.
- **Warning Amber** (`warning`, `warning-soft`): awaiting review, reopened, check, incomplete capture.
- **Info Violet** (`info-violet`, `info-violet-soft`): enriching, human edit. It is violet rather than blue so that no
  status is ever drawn in the action color.
- **Danger Red** (`danger`, `danger-soft`): rejected, poor image quality, errors, and the destructive confirm button.
- **Quiet** (Cool Gray Surface, Slate Ink) is for in review. **Neutral** (outline only) is for not enriched.

### Workflow state tokens
A product is in one of eight states, drawn only by `WorkflowBadge` from `lib/workflow.ts` through
`--state-<name>-{fg,bg,border}` (components consume meaning, not hue; the server decides the state):

| State | Icon | Tone | Fill | Border | Name |
|---|---|---|---|---|---|
| Not enriched | CircleDashed | neutral | none | solid | `not-enriched` |
| Enriching | LoaderCircle, spinning | info | soft | solid | `enriching` |
| Awaiting review | Clock | warning | soft | solid | `awaiting` |
| In review | Eye | quiet | soft | solid | `in-review` |
| Approved | CircleCheck | success | soft | solid | `approved` |
| Published | CircleCheckBig | success | solid | solid | `published` |
| Reopened | RotateCcw | warning | soft | dashed | `reopened` |
| Rejected | CircleX | danger | soft | solid | `rejected` |

Published is the one solid fill, and its label is `--success-foreground` (white in light, ink in dark, where the green is
light). Flags beside a state (`FlagTag`: previously enriched, exception, images to check) are outline tags with no fill,
so they never compete with it. Image verdicts (`QualityBadge`: good, check, poor) use `--quality-{good,check,poor}-{fg,bg}`,
the same soft pairs. `--highlight-crop` (amber at 35%) outlines the matched value over a page crop. No state or quality
token reaches the action color or anything a customer accent replaces (`theme.test.ts`). Every pair is measured in
[`docs/ui.md`](docs/ui.md#contrast).

### Tertiary
- **Brick** (`brick`, `--brand-fill`): the filled courses of the BrickFill mark, and nowhere else. In dark it is
  `oklch(0.681 0.178 40.6)`.

### Named Rules
**The One Blue Rule.** Blue means "act here", "you are here" or "go there": the primary action, the current tab and
sidebar item, links, focus and selection. Nothing that only describes a state is blue. One filled blue button per
area.

**The Never Color Alone Rule.** Every status carries an icon and a label next to its tone (the table above). A grayscale
screenshot must still be readable.

**The One Warm Note Rule.** The mark's brick is the only warm brand color on the page. The sanctioned exceptions are
amber as the warning tone and in charts, and Firecrawl's own orange inside the "How it works" dialog as partner
credit.

**The Twin Dark Rule.** The dark palette is written twice in `index.css`, once for a `.dark` class and once for
`prefers-color-scheme: dark`. `theme.test.ts` fails if the two differ, so change both together.

## Typography

**Display Font:** the system sans (`ui-sans-serif, system-ui, sans-serif`), Tailwind's default stack.
**Body Font:** the same system sans.

**Character:** the workspace's own voice: one native sans at product density, with weight and the gray secondary
color doing the hierarchy. AppKit's base gives real heading elements -0.025em tracking (the kit default), which the
build keeps.

### Hierarchy
- **Page title** (600, 1.375rem / 1.75rem): one h1 per page, at the start of the title row, followed by a one-line
  description in body Slate Secondary. On the product page the h1 is the product's generated title.
- **Dialog title** (600, 1.25rem): titles of dialogs and of the evidence audit sheet. Section headings inside the "How
  it works" dialog use 1.125rem.
- **Metric** (600, 1.5rem, tabular numerals): the figures of the summary panel and the product's quality and
  coverage.
- **Panel title** (600, 1rem, line-height 1): panel headings ("Short description", "Key Features"), exposed to
  assistive technology as level-2 headings. Small in-panel headings ("Next step", rule groups) use 14px semibold.
- **Body** (400, 0.875rem): controls, tables, sidebar items, descriptions. Fields are 14px with a mouse and keep 16px
  on touch so iOS does not zoom into them.
- **Reading** (400, 1rem / 1.75rem): generated content paragraphs only.
- **Editorial** (400, 1rem / 1.75rem, `--font-content`): the texts the agent wrote (title, descriptions, FAQ) and the
  product title on the resume card. A system serif (`ui-serif, 'Iowan Old Style', 'Palatino Linotype', Georgia`), no
  webfont; `font-editorial` in Tailwind. One line in `index.css` reverts it to the sans.
- **Table head** (600, 0.8125rem, Slate Secondary): column headers on the gray header row.
- **Label** (400, 0.75rem, Slate Secondary): metadata, field help, the labels of label/value pairs, stacked-table
  cell labels and sidebar credits.
- **Wordmark** (800, 1.125rem, -0.025em): "BrickFill" next to the mark, in the text color.

### Named Rules
**The Inherited Line Rule.** Paragraphs inherit the line height of their context. AppKit's 1.75rem prose line height
is reset in `@layer base` so table rows and lists stay single-height; reading text sets its own (1.75rem).

**The Editorial Serif Rule.** The serif marks what the model wrote and a person is judging. Nothing else uses it: not
labels, values the catalog supplies, or UI copy.

**The Tabular Figures Rule.** Percentages, counts, page numbers and step numbers use tabular numerals.

## Layout

- **Shell:** a two-column grid from 768px up:
  - a fixed 240px left sidebar on the Cool Gray Surface, with a right border and contents that stick to the
    viewport. It holds the mark and wordmark, the search / `⌘K` launcher, two labeled groups (Work: Overview, Review,
    Catalog, Runs; Configure: Rules, Team, Audit), the resume chip, and at the bottom the shortcuts, "How it works",
    the language select and the credits. Review shows the count of products waiting; Runs shows a live dot.
  - the content column holds the page, centered in a 1280px maximum (`max-w-7xl`). It pads 16px × 24px, or
    32px × 28px from 768px up. The review workstation uses the full height instead of scrolling the page.
- **Phones (below 768px):** a sticky 56px top bar on the gray surface (mark and the page's name) and a fixed bottom tab
  bar, 3.5rem high plus the safe area, with Overview, Review, Catalog, Runs and "More" (a sheet with the other
  destinations, help and language). Tab labels wrap to two lines rather than truncate.
- **Title row:** every page opens with the title and description on the left, and the page's actions right-aligned
  on the same row (they wrap below on phones). Sections of a page stack 24px apart.
- **Rhythm:**
  - panels pad 24px (summary figures 16px, or 20px from 640px up);
  - a panel's heading sits 12px from its content;
  - a field's label, control and help are 6px apart;
  - toolbar controls sit 8px apart.
- **Density:** 32px controls and 14px text with a mouse. With a coarse pointer, every button, trigger, tab, field,
  select item and sidebar item grows to 44px (`min-height`, never fixed). Small custom controls (`.touch-target`) keep
  their size and grow an invisible 12px hit area; `.touch-min` grows an icon-only control to 44px.
- **Sticky layers:** `--sticky-top` (the phone header) and `--sticky-bottom` (the phone tab bar) feed
  `scroll-padding`, and the workstation adds its decision bar's measured height, so a focused control is never under a
  sticky bar (WCAG 2.4.11).
- **Nothing a person must read is cut.** Tags, buttons, tabs and table heads grow or wrap in a longer language;
  `min-height` rather than `height`, `overflow-wrap: anywhere` rather than `truncate`. Selects stay inside their panel
  and wrap their value. Only identifiers and catalog values may ellipsize, marked `data-truncate`.
- **Breakpoints (Tailwind defaults):**
  - **768px:** sidebar versus top bar and sheet. The catalog filters collapse behind a "Filters" toggle below it.
  - **1024px:** the catalog table becomes a divided list, and action tables become labeled stacked blocks
    (`.stack-table`), so actions never hide behind a horizontal scroll.
  - **1280px:** the overview's summary panel shows four figures in one row (two by two below).

## Elevation & Depth

Flat and bordered. Panels, tables and tags sit in the page and are separated by a 1px Cool Border or a step to the
gray surface. Shadows exist only on layers that float above the page. The convention layer strips AppKit's rest
shadows from cards, buttons, inputs, textareas and select triggers.

### Shadow Vocabulary
- **Floating** (`box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)`): popovers, select
  menus, dropdowns.
- **Overlay** (`box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)`): dialogs and sheets,
  over a dimmed backdrop.

### Named Rules
**The Border, Not Shadow Rule.** Anything that sits in the page is separated by a border or a tone step, never a
shadow. A shadow means "this floats".

## Shapes

- **Corners:** small and scaled to the object, as in the workspace:
  - status and identifier tags are 4px rectangles (`tag`);
  - buttons, fields, select triggers and sidebar items are 6px (`control`, the base `--radius`);
  - panels, the summary panel, dialogs, inset tiles and evidence images are 8px (`panel`).
- The contract's 4px controls landed at 6px, AppKit's `rounded-md` over the 6px base radius; the build wins.
- Full circles appear only for small round objects: numbered pipeline steps in the "How it works" dialog and the
  icon-only info trigger.
- **Borders:** always 1px, except the active tab's 2px blue underline. Nothing has a colored side stripe.
- **The mark:** three rounded brick courses (3px corners in a 64px grid), with the empty courses at 18% of the text
  color and the filled ones in Brick.

## Components

### Buttons
Workspace buttons: one blue fill per area, and outlines everywhere else.
- **Shape:** 6px corners, 32px tall (icon buttons 32px square), 14px medium text, a 16px icon with an 8px gap.
- **Primary:** an Action Blue fill with white text. On hover it steps to Deep Action Blue rather than fading, and in
  dark it lightens instead. A primary link (the overview's "Open review queue") uses the same treatment.
- **Outline:** white with a Cool Border and Slate Ink text. On hover it takes the Blue Wash with Deep Action Blue text.
- **Ghost:** no chrome until the Blue Wash hover. It is used for "Back to the catalog" and in-row actions.
- **Destructive:** a Danger Red fill, used only to confirm a deletion inside an alert dialog.
- **Focus:** the border takes the ring color plus a 3px Action Blue ring at 50%. Custom items use a 2px ring.
  Disabled controls drop to 50% opacity.
- **Refresh:** every page has one refresh control on its title row: an outline icon button with a RefreshCw icon that
  spins while it reloads and is disabled while busy. A short status line ("Updated …") may sit beside it in 12px Slate
  Secondary.

### Chips (status tags)
- **Style:** a 4px rectangle with 2px × 8px padding, 12px medium text and a 12px icon, never wrapping. Tone tags have no
  border and use the soft surface with same-hue text. Identifier tags (GTIN, ID, category, content language) are
  outline rectangles in Slate Ink.
- **State tag:** one per product, always shown, from the eight workflow states (Colors → Workflow state tokens). Flags
  and the image quality verdict are separate, quieter tags.

### Cards / Containers (panels)
- **Corner Style:** 8px.
- **Background:** white on the white page.
- **Shadow Strategy:** none (see Elevation & Depth).
- **Border:** 1px Cool Border.
- **Internal Padding:** 24px, with the heading 12px from the content. A panel holding a table or list drops its
  padding so rows run edge to edge. Inset groups inside a panel are 8px tiles with a border or the gray surface at
  50%, never another card.
- **Summary panel:** the overview's four figures live in one bordered panel, split by 1px dividers (a 1px gap over the
  border color) rather than in four cards. Each figure has a 14px medium Slate Secondary label with a 16px icon (the
  icon takes the tone of the status it counts), the 24px metric, and a 12px line saying what it means.

### Tables
- **Header row:** the gray surface, 36px tall, 13px semibold Slate Secondary.
- **Rows:** divided by Cool Border.
- **Product name:** the product name is the row link. The whole row is its hit area, and the name turns blue and
  underlined on hover. There is no arrow column.
- **Numbers:** numeric columns (quality, coverage) are right-aligned with tabular numerals. A product that was never
  enriched shows "—", not "0%".
- **Small screens:** below 1024px the catalog becomes a divided list. Action tables become stacked blocks with each
  cell labeled by its header.

### Inputs / Fields
- **Style:** white (in dark, the card surface, so a placeholder keeps 4.5:1), a 1px Field Outline, 6px corners, 32px tall, 14px text,
  Slate Secondary placeholder. A search field has a leading 16px icon inset 12px.
- **Focus:** the border turns Action Blue with a 3px blue ring at 50%.
- **Error / Disabled:** an invalid field takes a danger border and ring, with the message next to it. Disabled fields
  sit at 50% opacity.
- **Toolbar:** catalog filters are a single wrapping row: the search field first, then the select triggers, then the
  actions.
- **Tag field** (`TagInput`): a list of short values (synonyms, fields, facts) edited inside one field outline. Each
  value is a 4px quiet tag with its own remove button; Enter, comma or Tab adds, a pasted list adds every line, and
  Backspace in the empty field removes the last tag. It replaces "one per line" textareas.

### Navigation
- **Sidebar items:** 32px rows with a 16px icon and 14px label, 6px corners and 10px side padding. Inactive items are
  Slate Ink, with Sidebar Selected at 60% on hover. The current page is Sidebar Selected with Deep Action Blue
  semibold text.
- **Tabs:** an underline row on a 1px baseline, 20px between triggers. Inactive tabs are Slate Secondary and turn
  Slate Ink on hover. The active tab is Slate Ink semibold with a 2px Action Blue underline. Tabs stay on one line
  and scroll sideways. On phones the right edge fades out (over 40px) so the hidden tabs read as "scroll for more".
- **Sidebar groups:** the items sit in two labeled groups, Work (Overview, Review, Catalog, Runs) and Configure (Rules,
  Team, Audit). The group label is 12px medium Slate Secondary, 20px above the group.
- **Bottom tabs (phones):** five equal columns, a 20px icon over a 11px label that may wrap to two lines; the current one
  is Deep Action Blue semibold.
- **Command palette and shortcuts:** `⌘K` / Ctrl+K opens a dialog to go to any page or open a product by GTIN; `?` lists
  every key, generated from the registry. The keyboard map is in [`docs/ui.md`](docs/ui.md#keyboard).
- **Skip link:** "Skip to content" slides in on the first Tab, as a 6px primary-blue button.
- **Unknown address:** a 404 page in the shell (icon tile, page title, one line, an outline button back to the
  overview), never the router's default error screen.

### Review workstation (signature)
One screen per product (`/review/:ean`), made to be finished without the mouse. Top to bottom: the **identity strip**
(generated title in the editorial serif, GTIN with copy, state tag and flags, the compare toggle for a reopened product)
and the **queue bar** (position, previous, next); the **Content / Images** tabs; then, on desktop, two panes: the
**attribute list** on the left and the **evidence panel** on the right; a sticky **decision bar** at the bottom.
- **Attribute list:** values that still need a person come first ("To check", with the reason), then "Checked", then
  "Verified by a rule", collapsed. Rows are keyboard-selectable (↑ ↓, J K) and read-only; a search field filters them.
  Editorial texts sit below, read-only.
- **Evidence panel** (`EvidencePanel`): the value, its confidence, and a source ladder in rank order; each source shows
  the page crop with the matched value outlined (Crop / Full page), the tier, host, excerpt and links. Accept, Edit
  value, Clear value and Attach evidence live here; an edit always carries its own evidence, and the save button says
  what is missing. Below 1024px the same panel opens as a bottom sheet (85% high, swipe to close, ‹ › to walk the values).
- **Decision bar:** Approve is the one blue button and is disabled while blockers remain, each blocker a link to the
  item. Reject asks for one of five reasons (and may suggest a rule); Skip moves the product to the end of the person's queue. A decision shows its
  result in the same bar with **Next** and a 10 s **Undo**; focus lands on Next and nothing advances by itself. A
  reopened product shows a banner and a compare view against the published version.
- **Conflicts:** a 409 opens `ConflictDialog`, which keeps what was typed and says what changed.

### Evidence field
Reviewer evidence (`ManualEvidenceForm`) leads with a dashed drop area (drop, paste with Ctrl+V or choose; a preview
with name, size and Remove once attached), then "or prove it with the source page" and the URL and excerpt, then an
optional note. A status line under it says whether the evidence is enough to save. The native file input is never
shown.

### Images step
The Images tab of the workstation, and a photo grid in the Catalog (`?view=gallery`).
- **Set:** the agent's proposed set is preselected, in publishing order; the other candidates, and the
  rejected ones (by the agent or a person), sit on shelves below. **Exactly one cover, always position 1**: the star tile; making
  another image the cover moves it to the front, removing the cover promotes the next.
- **Order** by drag, by keyboard (Space or Enter lifts, arrows move, Space or Enter drops; Alt ← → moves a selected image) and by the visible
  buttons; every
  move is announced in a live region in the person's language. On a 409 the local order is kept.
- **Tile:** a fixed aspect ratio (no layout shift), lazy-loaded, the position, an upload mark, and the quality verdict
  tag over the photo (it wraps; it never covers the whole image).
- **Detail:** the composite quality badge and the individual checks, the consistency score (with the outlier's reason),
  Original / Normalized, a storefront preview (card and gallery, optionally against the category), the source evidence
  of the image, the rights tag, and Reject with one of six reasons. The agent's rejections are listed with an audited
  restore. Below 1024px the detail is a drawer that takes focus.
- **Confirm:** the set must be confirmed before approval; the unconfirmed set is an Approve blocker.

### Runs, rules, team and audit
- **Runs:** a tracker of four stages in words with a receipt (estimated and actual credits), and exceptions grouped by
  failure code with a retry through the confirmation dialog. **Enrichment confirmation** (`EnrichConfirmDialog`): what
  will run, what reopens (said plainly), what is skipped and why, the credit range, the limits and the rules applied;
  focus starts on the title so a stray Enter spends nothing, and the primary label carries the count.
- **Rules:** one screen per category with five sections; every rule shows its **origin** (`OriginChip`, from the
  server's explanation, never computed in the UI); a sticky **save bar** with the draft state, a leave guard and a live
  preview.
- **Team and audit:** a role matrix and limits (editable by administrators only, read-only with the reason otherwise), a
  budget card with the 80% note; an append-only audit stream with actor-type filter, diff rows, CSV export and cursor
  paging.

### Guarded batch (planned)
Batch approval is a guarded release, not an "approve all": a sample the server draws, a lock until the sample is
checked with defects within the limit, the exact count in the button, a confirmation that restates rule, sample and
person. The screen is `pages/review/BatchPage.tsx` (a stub until its pull request merges); no component may offer a
bulk approve outside it.

### Record editor page
A record with several sections and ordered lists (a category template) is edited on its own page, not in a modal:
- a ghost "back" button to the list, the record's name as the h1, then its status tag, identifier tag and last save;
- the sections as panels in a left column, and on desktop a sticky right column (22rem) with a live preview of the
  result (for a template, the title built from example values with its length against the profile limit, and the
  fact-sheet outline);
- ordered lists as bordered, divided rows: a tabular index, the item, its inputs, then ghost up / down / remove;
- a sticky bottom bar on the content column: the save state ("Unsaved changes" with an amber dot, what is missing to
  save, or "Saved · revision N"), the optional reason (from 640px up), Cancel and the one blue Save. Leaving with
  unsaved changes asks first in an alert dialog.

### Change history
Every editing screen shows its history the same way (`ChangeLog`): a panel whose rows are saves, not fields. The left
column names the record, the date and revision, the author and the quoted reason; the right one lists each changed
field with its new value. Lists show what was added (success tag, plus icon) and removed (danger tag, minus icon,
struck through); a replaced value shows the old one struck through above the new one. Ids are shown by name, and
events that changed nothing are left out.

### "How it works" dialog
A wide dialog with four numbered pipeline stages. The steps are selectable 8px outline tiles; the selected one takes
the ring. Firecrawl steps and the Firecrawl band carry the partner's own orange as credit, the one sanctioned
non-system hue.

## Do's and Don'ts

### Do:
- **Do** use the AppKit components and let the `data-slot` convention layer in `index.css` set their workspace look.
  Change the layer, not individual screens.
- **Do** keep Action Blue for the primary action, the current place, links, focus and selection, with one filled blue
  button per area.
- **Do** draw statuses as 4px tone tags with an icon and a label.
- **Do** put the page title, a one-line description and the page's actions (including the one RefreshButton) on the
  title row.
- **Do** right-align numeric columns, use tabular numerals, and show "—" for a value that was never measured.
- **Do** separate panels with a 1px Cool Border, give fields the 3:1 Field Outline, and keep shadows for floating
  layers.
- **Do** keep 32px controls for a mouse and 44px targets for touch, and turn action tables into labeled stacked
  blocks below 1024px.
- **Do** change `.dark` and the `prefers-color-scheme: dark` block together.
- **Do** let tags, buttons and tabs grow or wrap in a longer language (`min-height`, `overflow-wrap`); check with the
  `en-XA` pseudo-locale.
- **Do** keep the 4.5:1 / 3:1 contrast of every new color pair, and add it to `lib/contrast.ts`.

### Don't:
- **Don't** draw a status in Action Blue, or add a status hue outside the four tones.
- **Don't** use pills for status or identifier tags; tags are 4px rectangles.
- **Don't** add shadows to panels, buttons or fields, nest cards, or add colored side or top stripes.
- **Don't** use segmented-track tabs or wrap the tab row.
- **Don't** introduce warm surfaces or a warm accent; the brick of the mark stays the only warm brand note.
- **Don't** add an arrow or "open" column to a table whose row is already a link.
- **Don't** add glows, gradients or gradient text to sell the AI. Show the evidence instead.
- **Don't** put a long, multi-section editor in a modal; give the record its own page with a preview and a sticky
  save bar.
- **Don't** draw a lifecycle state (active, required) in Action Blue: active is a success tag, inactive quiet,
  required a quiet tag with an asterisk.
- **Don't** animate opacity on an interactive element (a half-faded button fails contrast in the frame a scanner
  reads); animate colors only, and zero every duration for reduced motion.
- **Don't** use the serif outside editorial content, or truncate a state tag, a button or a tab.
