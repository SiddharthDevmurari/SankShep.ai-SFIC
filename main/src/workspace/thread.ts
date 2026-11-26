/**
 * Splits an X (Twitter) thread draft into its tweets for the preview, and measures each one the
 * way X does. The prompt asks for "1/", "2/" at the start of each tweet, but models drift, so the
 * common variants are read too: "1/8", "(1/8)", "1.", "1)", "Tweet 1:", and bold versions of each.
 */

export const TWEET_LIMIT = 280

/** Dash characters a model may put after a tweet number. */
const DASH = '\\-\\u2013\\u2014'

const MARKERS = [
  // Tweet 1: / **Tweet 1/8** / Tweet #1 -
  new RegExp(`^[*_]{0,2}\\s*tweet\\s*#?\\s*(\\d{1,2})(?:\\s*\\/\\s*\\d{1,2})?\\s*[*_]{0,2}\\s*[:.)${DASH}]?\\s*[*_]{0,2}\\s*`, 'i'),
  // 1/ / 1/8 / (1/8) / **1/**
  new RegExp(`^[*_]{0,2}\\s*\\(?(\\d{1,2})\\s*\\/\\s*(?:\\d{1,2})?\\)?\\s*[*_]{0,2}\\s*[:.${DASH}]?\\s*`),
  // 1. / 1) but not "1.5 lakh"
  new RegExp(`^[*_]{0,2}\\s*(\\d{1,2})[.)](?!\\d)\\s*[*_]{0,2}\\s*[:${DASH}]?\\s*`),
]

/** `style` is which marker matched: a thread numbered "1/" keeps "2." inside a tweet as a list item. */
interface Marker {
  n: number
  rest: string
  style: number
}

function readMarker(line: string, style: number | null): Marker | null {
  for (let i = 0; i < MARKERS.length; i++) {
    if (style !== null && i !== style) continue
    const m = MARKERS[i].exec(line)
    if (m) return { n: Number(m[1]), rest: line.slice(m[0].length).trim(), style: i }
  }
  return null
}

/** A title or lead-in a model puts before the first tweet: "# Thread", "**Twitter thread**", "Here's a thread:". */
const isLeadIn = (line: string) => /^#{1,6}\s/.test(line) || /^\*\*[^*]+\*\*:?$/.test(line) || /:$/.test(line)

const isDivider = (line: string) => /^([-*_])(\s*\1){2,}$/.test(line)

const tidy = (lines: string[]) => lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()

/**
 * The tweets in a thread draft, numbering removed. A tweet starts at a line whose number is the
 * next one in sequence, so a numbered list inside a tweet isn't mistaken for new tweets. With no
 * numbering at all, paragraphs that each fit in a tweet are read as tweets; otherwise the draft
 * is one tweet.
 */
export function splitThread(content: string): string[] {
  const lines = content.replace(/\r/g, '').split('\n')
  const tweets: string[][] = []
  const before: string[] = []
  let expected = 1
  let style: number | null = null

  for (const raw of lines) {
    const line = raw.trim()
    if (isDivider(line)) continue
    const mark: Marker | null = line ? readMarker(line, style) : null
    if (mark && (mark.n === expected || tweets.length === 0)) {
      tweets.push(mark.rest ? [mark.rest] : [])
      expected = mark.n + 1
      style = mark.style
      continue
    }
    ;(tweets.length ? tweets[tweets.length - 1] : before).push(line)
  }

  if (tweets.length) {
    // Text before the first number is the hook only when it isn't a title or a lead-in.
    const hook = tidy(before.filter((l) => !isLeadIn(l)))
    return [...(hook ? [hook] : []), ...tweets.map(tidy)].filter(Boolean)
  }

  const whole = tidy(before)
  if (!whole) return []
  const paragraphs = whole.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
  return paragraphs.length > 1 && paragraphs.every((p) => tweetLength(p) <= TWEET_LIMIT) ? paragraphs : [whole]
}

/**
 * Characters as X counts them: every link is 23, characters up to U+10FF (Latin, Indic scripts and
 * more) count 1, and emoji, CJK and most other characters count 2. Markdown marks don't post, so
 * they don't count.
 */
export function tweetLength(text: string): number {
  const plain = text.replace(/\*\*|__|`/g, '')
  let length = 0
  const urls = plain.match(/https?:\/\/\S+/g) ?? []
  length += urls.length * 23
  for (const ch of plain.replace(/https?:\/\/\S+/g, '')) {
    const cp = ch.codePointAt(0) ?? 0
    const light = cp <= 0x10ff || (cp >= 0x2000 && cp <= 0x200d) || (cp >= 0x2010 && cp <= 0x201f) || (cp >= 0x2032 && cp <= 0x2037)
    length += light ? 1 : 2
  }
  return length
}
