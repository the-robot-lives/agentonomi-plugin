---
name: agentonomi-semtext
description: >
  Author SemText documents: well-formed .html files carrying the sem-* element
  vocabulary (sem-section, sem-list, sem-table, sem-note, sem-guard-rails,
  agent block) whose source still reads like Markdown. Use when writing or
  converting docs, runbooks, cookbooks, or agent-facing prompts to SemText, or
  when validating and rendering .sem.html/.html SemText files.
---

# agentonomi-semtext

SemText is a document format that is both human-readable HTML and an
agent-facing prompt: one `<sem-enhanced-document>` root in `<body>`, a bare
`<agent><name/><bio/><instructions/></agent>` block, and a small `sem-*`
vocabulary that renders rich while the raw source reads like Markdown. No
install is required to author; nothing here assumes a CLI on PATH.

## Files and skeleton

- Files are **`.html`** (the `.xhtml` name is retired). Spec v0.6 tag form;
  older class-form still parses — read it, write tag form.
- Exactly one root per document; `<sem-reader>` (optional) first, then the
  `<agent>` block, then content.

```html
<!DOCTYPE html>
<html lang="en" data-sem-theme="minimal-tech-light">
<head>
  <link rel="stylesheet" href="semtext/latest/semtext.css">
  <script src="semtext/latest/semtext.js"></script>
</head>
<body>
  <sem-enhanced-document>
    <sem-reader controls="outline,progress,focus,type,color,print,audience"></sem-reader>
    <agent><name>…</name><bio>…</bio><instructions>…</instructions></agent>
    <!-- sem-* content -->
  </sem-enhanced-document>
</body>
</html>
```

Exactly two asset tags. `semtext/latest/…` is the in-site form; standalone
documents link the runtime bundles published to **cdn.derobot.is** (the
current bundle map lives in the semtext.dev repo's `data/bundles.json`).

## Write Markdown-shaped source

Every tag must be a `sem-*` tag or earn its place. Allowed raw HTML and
nothing else: the skeleton, `h1`-`h3`, inline `<code>`, `<a href>` in prose,
and `<p>` only between 2+ adjacent paragraphs.

| Content | Write |
|---|---|
| Chapter | `<sem-section id="slug">` + bare `<h2>` |
| Paragraph | bare text straight after the heading |
| Emphasis / key term | `*text*` / `<sem-highlight>term</sem-highlight>` |
| Inline code | `<code>x</code>` |
| List | `<sem-list>` + `- item` lines (2 spaces per nest; `ordered` for `1.`) |
| Table | `<sem-table label="…">` + pipe table |
| List/table needing links or a literal `\|` | `<sem-md controls="copy">` + the Markdown |
| Callout | `<sem-note variant="info|tip|warning|danger">` |
| Hard rule | `<sem-guard-rails>` › `<sem-guard-rail severity="block|warn|info" scope="…">` |
| Top summary | `<sem-tldr>` |
| Code block | `<sem-code lang="bash">` lines `</sem-code>` |

Inside `sem-list`/`sem-table` text, three sugars render: `` `code` ``,
`**bold**`, `*em*` — everything else is literal; no nesting, no `[t](url)`
(use `sem-md` for links). In prose, `sem-note`, and headings the sugar stays
literal — use `<code>` and `<sem-highlight>` there. Keep source flush-left,
one blank line between blocks, and escape `<` as `&lt;` and `&` as `&amp;`.

**Never author:** `div`, `span`, `section`, `ul/ol/li`, `table/tr/td`,
`b/strong/i/em`, `br`, `hr`, `class=`, `style=`, wrappers that carry no
meaning. Runtime chrome (`sem-*-chrome`, `sem-popover`, outline/progress
nodes) and runtime state (`data-active`, `data-sem-upgraded`) are generated —
never written.

Typed containers beat prose-plus-heading: `sem-tldr`, `sem-note`,
`sem-guard-rails` (children are `sem-guard-rail` only), `sem-runbook`,
`sem-howto`, `sem-plan`, `sem-faqs`/`sem-faq`, `sem-philosophy`.
`<sem-reference cite="path">label</sem-reference>` is block-level — cite
paths with `<code>` in prose and collect formal citations in a trailing
`<sem-references>`.

## Converting Markdown

`#` → `<h1 data-kind="title">` (first only; later `#` become sections).
`##` → `<sem-section id="slug">` + `<h2>`; `###` → `<h3>`. `---` → section
boundary. `> quote` → `<sem-note>`. MUST/NEVER bullets → `sem-guard-rail`
(one statement per rail; prose lead-ins sit beside `sem-guard-rails`, never
inside). Fenced code → `<sem-code lang>`. Keep every fact and its wording;
change only the carrier. Add an `<agent>` block so the file also works as a
prompt.

## Validate

The validator is `semtext-validate` — repo-local, **not published to any
registry**, so never assume it is installed. With a semtext.dev checkout:

```
node bin/semtext-validate.mjs <file-or-glob>... [--format text|json]
# exit 0 clean · 1 errors · 2 usage
```

Without one, authoring needs nothing — write to the vocabulary above (the
normative contracts live in the semtext.dev repo: `spec/conventions.md` and
`spec/schema/sem-*.md`; the schema `semtext.schema.json` is what the
validator runs). The npm `semtext` package (0.1.0) in that repo ships the
`semtext-validate` / `semtext-view` bins for local use. NPL tags: pull the
canonical spec via the agentonomi `NPLSpec` tool — never write NPL from memory.

## Hard rules

- Extraction invariant: content must mean the same with JS off and CSS off —
  never author meaning that depends on scripts or styles.
- Portable docs: no ES-module scripts, no runtime fetch; exactly two asset
  tags.
- Publish = validate clean, then build a distribution form (folder,
  single-file via the repo's `npm run build`, or MHTML). There is no
  document-upload endpoint — hosting is site-level.
