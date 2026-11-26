import { Fragment, type ReactNode } from 'react'

/**
 * Minimal, safe Markdown renderer for generated drafts: headings, paragraphs, bullet and numbered
 * lists, tables, quotes, divider lines, and inline bold, italics, code and links. Renders React
 * nodes only, never HTML, so a draft can't inject markup.
 */
export function RichText({ text }: { text: string }) {
  const blocks: ReactNode[] = []
  let list: { ordered: boolean; start: number; items: string[] } | null = null
  let para: string[] = []
  let quote: string[] = []

  const flushPara = () => {
    if (para.length) {
      blocks.push(<p key={blocks.length} dir="auto" className="my-4 text-[15.5px] leading-[1.8] text-ink/90">{renderInline(para.join(' '))}</p>)
      para = []
    }
  }
  const flushList = () => {
    if (list) {
      const Tag = list.ordered ? 'ol' : 'ul'
      blocks.push(
        <Tag
          key={blocks.length}
          dir="auto"
          // A numbered list broken up by a paragraph carries on from its number instead of restarting at 1.
          start={list.ordered && list.start !== 1 ? list.start : undefined}
          className={`my-4 space-y-2 pl-6 text-[15.5px] leading-[1.75] text-ink/90 ${list.ordered ? 'list-decimal' : 'list-disc'} marker:text-ink-soft/50`}
        >
          {list.items.map((it, i) => <li key={i} className="pl-1">{renderInline(it)}</li>)}
        </Tag>,
      )
      list = null
    }
  }
  const flushQuote = () => {
    if (quote.length) {
      // The rule on the left is the reading convention for quoted text, so it carries meaning, not decoration.
      blocks.push(
        <blockquote key={blocks.length} dir="auto" className="my-5 border-l-2 border-edge pl-4 text-[15.5px] leading-[1.75] text-ink-soft">
          {renderInline(quote.join(' '))}
        </blockquote>,
      )
      quote = []
    }
  }
  const flushAll = () => { flushPara(); flushList(); flushQuote() }

  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) { flushAll(); continue }

    // A table: a row of cells, a divider row (|---|:---:|), then body rows until the first line without a pipe.
    if (line.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1].trim())) {
      flushAll()
      const header = splitRow(line)
      const align = splitRow(lines[i + 1].trim()).map(cellAlign)
      const rows: string[][] = []
      i += 2
      while (i < lines.length && lines[i].trim().includes('|')) {
        const cells = splitRow(lines[i].trim())
        rows.push(header.map((_, c) => cells[c] ?? ''))
        i++
      }
      i-- // The loop's own i++ moves to the line that ended the table.
      blocks.push(<Table key={blocks.length} header={header} align={align} rows={rows} />)
      continue
    }

    if (/^([-*_])(\s*\1){2,}$/.test(line)) {
      flushAll()
      blocks.push(<hr key={blocks.length} className="my-8 border-0 border-t border-hair" />)
      continue
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/) ?? line.match(/^\*\*([^*]+)\*\*:?$/)
    if (heading) {
      flushAll()
      const content = heading.length === 3 ? heading[2] : heading[1]
      const level = heading.length === 3 ? heading[1].length : 3
      blocks.push(
        level <= 2
          ? <h2 key={blocks.length} dir="auto" className="mb-3 mt-9 font-display text-[26px] text-ink first:mt-0">{renderInline(content.replace(/#+$/, '').trim())}</h2>
          : <h3 key={blocks.length} dir="auto" className="mb-2 mt-7 text-[16px] font-semibold tracking-[-0.01em] text-ink first:mt-0">{renderInline(content.replace(/#+$/, '').replace(/:$/, '').trim())}</h3>,
      )
      continue
    }

    const quoted = line.match(/^>\s?(.*)$/)
    if (quoted) {
      flushPara(); flushList()
      if (quoted[1].trim()) quote.push(quoted[1].trim())
      continue
    }
    flushQuote()

    const bullet = line.match(/^[-*+•]\s+(.*)$/)
    const numbered = line.match(/^(\d+)[.)]\s+(.*)$/)
    if (bullet || numbered) {
      flushPara()
      const ordered = !!numbered
      if (!list || list.ordered !== ordered) {
        flushList()
        list = { ordered, start: numbered ? Number(numbered[1]) : 1, items: [] }
      }
      list.items.push(bullet ? bullet[1] : numbered![2])
      continue
    }

    flushList()
    para.push(line)
  }
  flushAll()

  return <>{blocks}</>
}

/* ─── Tables ──────────────────────────────────────────────────────────────── */

type Align = 'left' | 'center' | 'right'

/** "| --- | :---: |" or "---|---": every cell is dashes, with optional colons for alignment. */
function isTableDivider(line: string) {
  // A real divider always has a pipe; a bare "---" under a line is a divider line, not a table.
  if (!line.includes('-') || !line.includes('|')) return false
  const cells = splitRow(line)
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c.replace(/\s+/g, '')))
}

/** The cells of a table row, without the outer pipes. "\|" stays a literal pipe inside a cell. */
function splitRow(line: string): string[] {
  const inner = line.replace(/^\|/, '').replace(/\|$/, '')
  return inner.replace(/\\\|/g, '\u0000').split('|').map((c) => c.replace(/\u0000/g, '|').trim())
}

function cellAlign(divider: string): Align {
  const d = divider.replace(/\s+/g, '')
  if (d.startsWith(':') && d.endsWith(':')) return 'center'
  if (d.endsWith(':')) return 'right'
  return 'left'
}

const ALIGN_CLASS: Record<Align, string> = { left: 'text-left', center: 'text-center', right: 'text-right' }

function Table({ header, align, rows }: { header: string[]; align: Align[]; rows: string[][] }) {
  return (
    // A wide table scrolls inside its own frame, so the page never scrolls sideways on a phone.
    // It is focusable so keyboard users can scroll it too.
    <div
      role="region"
      aria-label="Table"
      tabIndex={0}
      className="my-6 overflow-x-auto rounded-xl border border-line focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink/30"
    >
      <table dir="auto" className="w-full border-collapse text-[14.5px] leading-[1.6]">
        <thead>
          <tr className="bg-paper-deep">
            {header.map((cell, c) => (
              <th key={c} scope="col" className={`border-b border-line px-3.5 py-2.5 font-semibold text-ink ${ALIGN_CLASS[align[c] ?? 'left']}`}>
                {renderInline(cell)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, r) => (
            <tr key={r} className="border-t border-hair first:border-t-0">
              {row.map((cell, c) => (
                <td key={c} className={`px-3.5 py-2.5 align-top text-ink/90 ${ALIGN_CLASS[align[c] ?? 'left']}`}>{renderInline(cell)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/* ─── Inline ──────────────────────────────────────────────────────────────── */

/**
 * Inline code, bold-italic, bold, links, bare web addresses and italics. No lookbehind in the
 * pattern: Safari before 16.4 can't parse it, and the whole module would fail to load there.
 */
const INLINE = /(`[^`\n]+`)|(\*\*\*[^*\n]+\*\*\*)|(\*\*[^*\n]+\*\*|__[^_\n]+__)|(\[[^\]\n]+\]\([^)\s]+\))|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"*])|(\*[^*\s][^*\n]*\*)|(<br\s*\/?>)/gi

/** Only addresses a reader can safely open: never javascript: or data: links from a draft. */
const SAFE_HREF = /^(https?:\/\/|mailto:|tel:)/i

const LINK_CLASS = 'font-medium text-ink underline decoration-ink/30 underline-offset-4 hover:decoration-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink/30 [overflow-wrap:anywhere]'

/** Renders one line's inline Markdown. Exported for previews that lay text out themselves (the X thread). */
export function renderInline(text: string): ReactNode {
  const out: ReactNode[] = []
  let last = 0
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0
    if (at > last) out.push(<Fragment key={out.length}>{text.slice(last, at)}</Fragment>)
    const [token, code, boldItalic, bold, link, url, italic, lineBreak] = m
    if (lineBreak) {
      // Models put "<br>" inside table cells, where Markdown has no other way to break a line.
      out.push(<br key={out.length} />)
    } else if (code) {
      out.push(<code key={out.length} className="rounded bg-paper-deep px-1.5 py-0.5 font-mono text-[0.88em] text-ink">{code.slice(1, -1)}</code>)
    } else if (boldItalic) {
      out.push(<strong key={out.length} className="font-semibold text-ink"><em>{renderInline(boldItalic.slice(3, -3))}</em></strong>)
    } else if (bold) {
      out.push(<strong key={out.length} className="font-semibold text-ink">{renderInline(bold.slice(2, -2))}</strong>)
    } else if (link) {
      const split = link.indexOf('](')
      const label = link.slice(1, split)
      const href = link.slice(split + 2, -1)
      out.push(
        SAFE_HREF.test(href)
          ? <a key={out.length} href={href} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>{renderInline(label)}</a>
          : <Fragment key={out.length}>{label}</Fragment>,
      )
    } else if (url) {
      out.push(<a key={out.length} href={url} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>{url}</a>)
    } else if (italic) {
      out.push(<em key={out.length}>{renderInline(italic.slice(1, -1))}</em>)
    } else {
      out.push(<Fragment key={out.length}>{token}</Fragment>)
    }
    last = at + token.length
  }
  if (last < text.length) out.push(<Fragment key={out.length}>{text.slice(last)}</Fragment>)
  return out
}
