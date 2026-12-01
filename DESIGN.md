---
name: Agent Workflows status board
description: A calm, read-only board of the agent loop's work, served by the service's status door.
colors:
  signal-blue: "#0969da"
  signal-blue-dark: "#4493f8"
  done-green: "#1a7431"
  done-green-dark: "#3fb950"
  needs-you-amber: "#8a5c00"
  needs-you-amber-dark: "#d29922"
  fault-red: "#cf222e"
  fault-red-dark: "#f85149"
  canvas: "#f6f8fa"
  canvas-dark: "#0d1117"
  surface: "#ffffff"
  surface-dark: "#151b23"
  hairline: "#d0d7de"
  hairline-dark: "#3d444d"
  ink: "#1f2328"
  ink-dark: "#e6edf3"
  quiet-slate: "#59636e"
  quiet-slate-dark: "#9198a1"
  row-tint: "#eff2f5"
  row-tint-dark: "#1d232b"
  label-fill: "#d8dee4"
  label-fill-dark: "#343b44"
  blue-wash: "#eef4fb"
  blue-wash-dark: "#132339"
  selection: "#b6e3ff"
  selection-dark: "#1f4a7a"
typography:
  headline:
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 600
    lineHeight: 1.3
  title:
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
  card-title:
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 600
  body:
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.45
  detail:
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 400
  label:
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 700
    letterSpacing: "0.06em"
  mono:
    fontFamily: "ui-monospace, SF Mono, Menlo, Consolas, monospace"
    fontSize: "0.75rem"
rounded:
  focus: "3px"
  code: "4px"
  row: "6px"
  card: "8px"
  pill: "999px"
spacing:
  space-1: "4px"
  space-2: "8px"
  space-3: "12px"
  space-4: "16px"
  space-5: "24px"
  space-6: "32px"
  space-7: "48px"
  gutter: "20px"
  column: "1000px"
components:
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.card}"
    padding: "12px 16px"
  job-row:
    backgroundColor: "{colors.row-tint}"
    textColor: "{colors.ink}"
    rounded: "{rounded.row}"
    padding: "12px 16px"
  job-row-linked:
    backgroundColor: "{colors.blue-wash}"
  github-label:
    backgroundColor: "{colors.label-fill}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "0 8px"
  connection-pill-online:
    textColor: "{colors.done-green}"
    rounded: "{rounded.pill}"
    padding: "2px 10px"
  connection-pill-disconnected:
    textColor: "{colors.fault-red}"
    rounded: "{rounded.pill}"
    padding: "2px 10px"
  banner:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.card}"
    padding: "12px 16px"
  empty-state:
    textColor: "{colors.quiet-slate}"
    rounded: "{rounded.card}"
    padding: "12px 16px"
  theme-switch-selected:
    backgroundColor: "{colors.label-fill}"
    textColor: "{colors.ink}"
    rounded: "5px"
    padding: "3px 10px"
  repo-select:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.row}"
    padding: "2px 6px"
  text-button:
    textColor: "{colors.signal-blue}"
---

# Design System: Agent Workflows status board

## Overview

**Creative North Star: "The Quiet Control Room"**

The board is a room of instruments that stays dim until something needs a person. Most of the time it shows work moving on its own: jobs running, others queued, a history of what finished. That state reads as calm, with neutral surfaces, grey text and a single blue for what is active. Colour shows up only where state lives, in a word, an icon or a thin outline. It is never a filled panel, and it never decorates. Amber means the loop stopped for you, and red is kept for real faults. A usage-limit pause is expected and ends by itself, so it stays grey.

It is a working instrument, not a showpiece. The density is close to GitHub's own lists. The board borrows GitHub's palette, label pills and link conventions so it reads as part of the maintainer's GitHub day rather than a product with its own voice. It is read-only: it observes, and changes happen on GitHub. Nothing on it should look like a control that acts on the loop.

The page is one centred column in priority order: **Needs you**, **Working now**, **Up next**, **Recently finished**. Every section stays on the page, even when empty, with its count beside its heading. Each item is a card holding a timeline of its jobs, newest on top.

**Key Characteristics:**
- Neutral surfaces in both themes; colour only in text, icons and thin full outlines.
- Five roles for colour: blue active, green done, amber needs you, red wrong, grey for queued, paused and chrome.
- One system font, sized in rem so the reader's own text size holds.
- Flat: no shadows, depth from a tinted row inside a white card.
- One set of 16×16 outline status icons, one ring geometry for every state.
- Light, Dark and System themes, with identical structure.

## Colors

A GitHub-derived palette, held neutral, with four signal colours that each mean one thing. Every colour has a light value and a dark value. The two themes share roles, not hex values.

### Primary
- **Signal Blue** (`signal-blue`, dark `signal-blue-dark`): what is active right now. It colours the **Working now** heading, the RUNNING state word and spinner, an in-progress step, text buttons, link hover and every keyboard focus ring.

### Secondary
- **Done Green** (`done-green`, dark `done-green-dark`): a job that passed, and the Online connection pill. It is a step darker than GitHub's green so it holds 5:1 contrast on a job row's grey.
- **Needs-You Amber** (`needs-you-amber`, dark `needs-you-amber-dark`): the loop stopped and waits for a person. It colours the **Needs you** heading (plain ink when the count is 0), the STOPPED word and its icon. It is also darkened for contrast.

### Tertiary
- **Fault Red** (`fault-red`, dark `fault-red-dark`): only what is wrong. That means a failed job, its failure line, a disconnected board, and an unreachable worker.

### Neutral
- **Canvas** (`canvas`, dark `canvas-dark`): the page behind the column.
- **Surface** (`surface`, dark `surface-dark`): cards, banners, the top bar, the select and the theme switch.
- **Hairline** (`hairline`, dark `hairline-dark`): every border and the timeline rail.
- **Ink** (`ink`, dark `ink-dark`): primary text.
- **Quiet Slate** (`quiet-slate`, dark `quiet-slate-dark`): secondary text such as repo names, counts, durations, lane tags and empty states; also the paused and skipped icons.
- **Row Tint** (`row-tint`, dark `row-tint-dark`): the fill of a job row inside a card.
- **Label Fill** (`label-fill`, dark `label-fill-dark`): GitHub label pills, inline code and the selected theme option.
- **Blue Wash** (`blue-wash`, dark `blue-wash-dark`): the one tinted surface. It marks a job reached by a `#job-<id>` link or revealed from a filter.
- **Selection** (`selection`, dark `selection-dark`): text selection.

### Named Rules
**The Lit-Only-For-State Rule.** Colour lives in text, icons and thin full outlines. Surfaces stay neutral, and no card or section is filled with a status colour. Blue Wash, for a linked job, is the one exception.

**The Red Is For Faults Rule.** Red appears only when something is wrong. A Claude usage-limit pause is grey everywhere: its banner, its card, its pill and its icons.

**The Two-Theme Rule.** Every colour token has a dark twin, and the dark block is written twice in the CSS (the system preference and the explicit choice). A test holds the two copies equal.

## Typography

**Body Font:** system-ui (with -apple-system, Segoe UI, sans-serif)
**Mono Font:** ui-monospace (with SF Mono, Menlo, Consolas, monospace)

**Character:** The reader's own system font, set the way GitHub sets its lists: compact, semibold where something is named, regular where it is described. No web fonts are loaded.

### Hierarchy
- **Headline** (600, 1.25rem, 1.3): section headings. The count beside each is regular weight in Quiet Slate.
- **Title** (600, 1rem): the board's name in the top bar.
- **Card title** (600, 0.9375rem): an item's title under its reference.
- **Body** (400, 0.875rem, 1.45): the base size; references (semibold), banners and the lane help.
- **Detail** (400, 0.8125rem): a job's second line, step lists, failure lines, section notes and hints.
- **Label** (700, 0.75rem, 0.06em, uppercase): state words only (RUNNING, PASSED, STOPPED). The same 0.75rem at regular or medium weight is used for pills, GitHub labels, lane tags and the timeline toggle.
- **Mono** (0.75rem): a GitHub label named in running text, and the raw error line in the unreachable banner.

### Named Rules
**The Rem Rule.** Every size is in rem, so a reader who raises their browser's text size gets a larger board. Nothing is set in px except borders and spacing.

**The Uppercase-Once Rule.** Uppercase and letter spacing belong to state words alone. Headings, labels and buttons stay in sentence case.

## Layout

One centred column, at most 1000px wide (`column`) with 20px gutters, used by the top bar's contents, the banners and the board alike. Sections stack in priority order and are never hidden or reordered. Spacing runs on a 4px scale and widens with distance: tight inside a card (4–12px), 12px between cards, 48px between sections.

Inside a card, an item's reference line and title come first, then its timeline. Each job is a tinted row with its status icon on a vertical rail. The state word, GitHub label and lane name sit on the first line, with the lane at the right edge. What it is doing and for how long sits on the second.

**Responsive.**
- At 640px and below: the top bar wraps, and the repo filter flexes to fill its row.
- At 400px and below: the dispatcher's version label is hidden, so the top bar keeps two rows.
- On a touch screen (`pointer: coarse`): every control is at least 44px tall.

### Named Rules
**The Priority Column Rule.** The order of sections is the order of urgency: Needs you, Working now, Up next, Recently finished. Every section stays visible with its count, even at zero, so an empty board still shows where things would be.

## Elevation & Depth

Flat. Depth comes from tone alone: a white (or dark) Surface card on the grey Canvas, and a tinted Row Tint job row inside the card. The only box-shadow is a 3px ring in the Surface colour around a status icon or timeline marker. It cuts the rail behind the icon and is not a shadow.

### Named Rules
**The Flat Board Rule.** No drop shadows, glows or gradients. A surface is distinguished by its tone and a 1px Hairline border, never by lift.

## Shapes

Gently rounded rectangles hold content, and circles mean state.
- **Containers:** cards, banners, empty states, the lane help and the theme switch are rounded at 8px (`card`). Job rows and the select are rounded at 6px (`row`).
- **Inline:** inline code is rounded at 4px (`code`), and focus outlines at 3px (`focus`).
- **Pills:** the connection pill, GitHub labels and the Linked tag are fully round (`pill`).
- **Status icons:** every status icon is the same 16×16 outline: a ring (r 6.1, 1.65px stroke) with one mark inside. The marks are a check, a cross, a clock, a pause, an exclamation, a dash, and a quarter arc turning round a solid centre for running.
- **Empty sections:** an empty section is a dashed outline.

## Components

### Cards / Containers
Quiet frames that hold one item's whole history.
- **Corner Style:** 8px.
- **Background:** Surface, with a 1px Hairline border.
- **Shadow Strategy:** none (see Elevation & Depth).
- **Internal Padding:** 12px 16px.
- **Job rows** inside are Row Tint, 6px corners, 12px 16px padding. A linked row is Blue Wash.

### Status icons and state words
The board's main signal. The icon and the uppercase state word take the state's colour. The GitHub label beside them stays neutral, and the lane tag stays Quiet Slate text. When the board is disconnected, every icon, state word and heading turns Quiet Slate, and the spinner stops.

### Chips
- **GitHub label** (`agent:fix`): a Label Fill pill, 0.75rem medium, as GitHub draws one. Text only: it never takes a status colour.
- **Connection pill:** an outline pill, coloured by the connection's state (green online, red disconnected, grey connecting or paused), with no fill.
- **Linked tag:** a blue outline pill on a row reached by a link.

### Banners
A full outline in the banner's colour around a Surface panel, with a status icon at the start. The message is semibold and the detail regular. The hint names a command in inline code. Red for a disconnected board or unreachable worker, grey for a usage-limit pause. Never filled.

### Inputs / Fields
- **Repo filter:** the browser's native `<select>`, Surface with a Hairline border and 6px corners, 0.8125rem. Focus is the shared 2px Signal Blue outline.
- **Theme switch:** a segmented control of three radio options in an 8px Surface frame. The selected option is a 5px-rounded Label Fill segment in semibold Ink.

### Buttons
There are no filled buttons, because the board takes no actions. Controls are quiet text: the timeline toggle and lanes button in Quiet Slate, and text buttons such as "Show all repositories" in Signal Blue. Hover darkens to Ink, and focus is the shared blue outline.

### Navigation
None beyond the top bar: the board's name, the connection pill, the version, the repo filter and the theme switch, on Surface with a bottom Hairline. Issue and PR numbers are underlined links to GitHub, opening in a new tab, with no external-link icon. An issue and the PR it led to are joined by a drawn arrow at the status icons' stroke.

### Timeline (signature component)
Each card's history runs down a 1px rail, newest on top. "Earliest job started" is a hollow marker at the bottom, and "Last job ended" is a solid one. A closed card shows the current job only, with one "Show full timeline" toggle. Opening it adds the other jobs and each job's steps. The running step heads the step list as "in progress" in blue.

## Do's and Don'ts

### Do:
- **Do** keep every surface neutral and put status colour in text, icons and 1px full outlines only.
- **Do** keep a usage-limit pause grey: banner, card, pill and icons.
- **Do** draw every status as the same 16×16 outline ring with one inner mark, in the state's colour.
- **Do** give every new colour a dark twin, and add it to both dark blocks.
- **Do** size type in rem and keep touch targets at least 44px on coarse pointers.
- **Do** hold text at 4.5:1 contrast or better in both themes. Green and amber are darkened for this.

### Don't:
- **Don't** use coloured side-stripe borders on cards, rows or banners.
- **Don't** fill a card, row or banner with a status colour, or tint a section.
- **Don't** add progress bars to running jobs. The board shows a step name and elapsed time, not a percentage it does not know.
- **Don't** colour lane tags or GitHub labels by status. Lane tags are plain text.
- **Don't** use drop shadows, gradients or glows.
- **Don't** load web fonts, icon fonts or anything from a CDN. Icons are inline SVG.
- **Don't** replace the native `<select>` with a custom dropdown.
