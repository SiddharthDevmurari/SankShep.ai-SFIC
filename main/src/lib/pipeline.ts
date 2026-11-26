/**
 * Content transformation pipeline, LangGraph-inspired parallel node execution.
 *
 * Architecture mirrors a LangGraph StateGraph:
 *   ingest_node (images to text) → parse_node → [format_node × model]… → collect_node
 *
 * In comparison mode every selected model gets its own full set of format
 * nodes, all running concurrently (Promise.allSettled). Each node calls the
 * provider directly with the user's own key (lib/providers.ts).
 *
 * On the on-device engine (Private mode) the format nodes run one at a time, since
 * they share one GPU, and each draft streams to the canvas through `onDraft`.
 */

import {
  abortError, chat, isAbortError, isLocal, OwnKeyError, requestSignal,
  type ApiKeys, type CloudProviderId, type ImageInput, type ModelRef, type ProviderId,
} from './providers'
import { describeReader, pickImageReader, readImages } from './ingest'
import { LOCAL_SOURCE_CHARS } from './local'

export type OutputFormat =
  | 'Video'
  | 'News Article'
  | 'Twitter/X Post'
  | 'Advisory'
  | 'Infographic'
  | 'Executive Summary'
  | 'PPT Presentation'
  | 'Blog Post'
  | 'Simplified Explanation'
  | 'Language Translation'
  | 'WhatsApp Message'
  | 'SMS'
  | 'Public Announcement'
  | 'Custom Format'

export type ToneOption = 'Professional' | 'Technical' | 'Casual-friendly' | 'Academic'

/**
 * The people who will read, watch or receive the finished content: the end consumer,
 * never the person using Sankshep to produce it. Choosing "HR/Sales" means the drafts
 * are written to be handed to HR and sales staff.
 */
export interface Audience {
  name: string
  /** Who these readers are and what they need, written about them, not about the author. */
  description: string
}

export const AUDIENCE_PRESETS: Audience[] = [
  { name: 'Manager/Executive', description: 'Senior managers and executives who will decide or act on this. They are short on time: lead with the conclusion, the business impact and the decision they need to make, and keep detail to what supports that decision.' },
  { name: 'HR/Sales', description: 'HR and sales staff who will use this in their work with employees and customers. Show what changes for those people, give talking points they can repeat, and use plain language over jargon.' },
  { name: 'Technical Team', description: 'Engineers and specialists who will build, run or evaluate this. Keep precise terminology, include mechanisms, constraints and trade-offs, and do not oversimplify.' },
  { name: 'General Public', description: 'Members of the public with no background in the topic. Explain terms, use everyday examples, and say why it matters to them.' },
]

export type EngineMode = 'single' | 'compare'

export interface EngineConfig {
  mode: EngineMode
  /** One model in single mode; two or three in compare mode. */
  models: ModelRef[]
  keys: ApiKeys
}

/** Private mode: the run's model is the user's own Ollama, and nothing is sent off the device. */
export const isLocalEngine = (engine: EngineConfig) => engine.models.some(isLocal)

export interface PipelineInput {
  content: string          // source text or file-extracted text (may be empty when images or a link carry the source)
  images?: ImageInput[]
  /** The language the images are written in (a name from lib/languages.ts), so OCR loads that script. */
  scanLanguage?: string
  url?: string             // a web page to read as the source
  formats: OutputFormat[]
  tone: ToneOption
  customSchema?: string
  targetLanguage?: string  // for Language Translation
  /** The language every other draft is written in (a name from lib/languages.ts); English when unset. */
  outputLanguage?: string
  audience?: Audience | null
  engine: EngineConfig
  /** Aborting it stops the run: drafts already written come back, the rest come back `stopped`. */
  signal?: AbortSignal
  /**
   * Streaming engines only: called with a `live` result as each draft is written, then once more with
   * its final result. Drafts that never started streaming only come back in the run's output.
   */
  onDraft?: (ref: ModelRef, result: FormatResult) => void
}

export interface FormatResult {
  format: OutputFormat
  output: string
  status: 'success' | 'error'
  error?: string
  model?: string           // the model id the provider reports for this draft
  provider?: ProviderId
  /**
   * The run was stopped before this draft was finished. `output` is empty, or on a streaming engine
   * the text written up to the stop.
   */
  stopped?: boolean
  /** Still streaming: `output` is the text so far. */
  live?: boolean
}

/** One model's full set of drafts. */
export interface ModelRun {
  ref: ModelRef
  results: Record<OutputFormat, FormatResult>
}

export interface PipelineOutput {
  parsedSource: string
  runs: ModelRun[]
  durationMs: number
  /** Which reader turned the uploaded image into text, when there was one. */
  imageReadBy: string | null
  /** Set when the source was longer than a model takes in one request and only passages of it were sent. */
  sourceNote: string | null
}

// ─── Node: Ingest ────────────────────────────────────────────────────────────

/**
 * Reads a web page as Markdown through Jina Reader, which fetches server-side and allows CORS.
 * Models can't open links themselves; without this they would invent the page.
 */
async function readUrl(raw: string, signal?: AbortSignal): Promise<string> {
  const url = /^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`
  let res: Response
  try {
    res = await fetch(`https://r.jina.ai/${url}`, { headers: { Accept: 'text/plain' }, signal: requestSignal(60_000, signal) })
  } catch {
    if (signal?.aborted) throw abortError()
    throw new Error(`Couldn't open ${url}. Check the link, or paste the page's text instead.`)
  }
  const text = res.ok ? (await res.text()).trim() : ''
  // The reader prefixes Title / URL Source / Markdown Content headers; the body is what matters.
  const marker = 'Markdown Content:'
  const body = text.includes(marker) ? text.slice(text.indexOf(marker) + marker.length).trim() : text
  if (!body) throw new Error(`Couldn't read ${url} (${res.status}). The page may need a login. Paste its text instead.`)
  // Keep link text but drop images and URLs: they use up the model's source budget and say nothing.
  return body
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
}

async function ingestNode(input: PipelineInput): Promise<{ text: string; readBy: string | null }> {
  const parts = [input.content.trim()]
  if (input.url?.trim()) {
    // Links are fetched through Jina Reader, a cloud service; the workspace blocks them in Private mode too.
    if (isLocalEngine(input.engine)) throw new Error('Links are read through a cloud service, so Private mode can’t use them. Paste the page’s text instead.')
    parts.push(await readUrl(input.url, input.signal))
  }
  let readBy: string | null = null
  if (input.images?.length) {
    const read = await readImages(input.images, pickImageReader(input.engine.models, input.engine.keys), input.engine.keys, input.signal, input.scanLanguage)
    parts.push(read.text)
    readBy = describeReader(read.reader)
  }
  return { text: parts.filter(Boolean).join('\n\n'), readBy }
}

// ─── Node: Parse ─────────────────────────────────────────────────────────────

/**
 * Normalises extracted text locally. An earlier version had a model rewrite the
 * source, which cut it at 12,000 characters and spent the rate limit before any draft.
 */
function parseNode(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Characters of source each provider gets per draft. Groq's free tier allows 8,000 tokens a
 * minute across prompt and draft, so one request must stay well under that; OpenRouter and
 * Gemini take far more. The on-device engine is held to a 4,096-token window (lib/local.ts).
 */
const SOURCE_BUDGET: Record<ProviderId, number> = { groq: 12_000, openrouter: 60_000, gemini: 200_000, ollama: LOCAL_SOURCE_CHARS }

/**
 * Parallel drafts per provider. More than this only trips per-minute limits sooner. The on-device
 * engine writes one at a time: parallel requests on one GPU each need their own context memory.
 */
const CONCURRENCY: Record<ProviderId, number> = { groq: 2, openrouter: 2, gemini: 3, ollama: 1 }

const SAMPLE_WINDOWS = 6

/** Fits a long source into `budget` by taking the opening of evenly spaced sections, so the whole document is represented. */
function fitSource(text: string, budget: number): string {
  if (text.length <= budget) return text
  const window = text.length / SAMPLE_WINDOWS
  const take = Math.floor(budget / SAMPLE_WINDOWS) - 10
  const pieces: string[] = []
  for (let i = 0; i < SAMPLE_WINDOWS; i++) {
    const from = Math.floor(i * window)
    let piece = text.slice(from, from + take)
    // End on a sentence or line break so no piece stops mid-word.
    const cut = Math.max(piece.lastIndexOf('\n'), piece.lastIndexOf('. '))
    if (cut > take * 0.6) piece = piece.slice(0, cut + 1)
    pieces.push(piece.trim())
  }
  return pieces.join('\n\n[…]\n\n')
}

/** Runs `tasks` with at most `limit` in flight, keeping results in order. */
async function withLimit<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length)
  let next = 0
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++
      results[i] = await tasks[i]()
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker))
  return results
}

const WORDS = new Intl.NumberFormat('en-US')
const wordCount = (text: string) => text.match(/\S+/g)?.length ?? 0

// ─── Node: Format Generator ──────────────────────────────────────────────────

/**
 * Shared by every drafting prompt (not translation, which is held to the source line by line).
 * Format templates ask for sections such as statistics, risk ratings, timelines or owners; without
 * this, a model fills the ones the source doesn't support with plausible inventions.
 */
const GROUNDING = `Use only facts stated in the source: every figure, date, amount, name, place, deadline, eligibility rule, phone number and link must appear in it exactly as written. Never invent statistics, quotes, references, people, owners or dates. If the source does not support a section the format asks for, leave that section out rather than guessing; where a reader would expect the detail, write "Not stated in the source".`

function buildPrompt(
  format: OutputFormat,
  source: string,
  tone: ToneOption,
  customSchema: string,
  targetLanguage?: string,
): { system: string; user: string } {
  const toneMap: Record<ToneOption, string> = {
    Professional: 'professional and polished',
    Technical: 'technical and precise with domain terminology',
    'Casual-friendly': 'casual, friendly, and conversational',
    // No "formal citations": with only one source to cite, models invent references to fill the ask.
    Academic: 'academic and scholarly, with a formal register',
  }
  // Every rule below comes after the format's own structure, so a section the source can't fill is dropped, not invented.
  const toneInstr = `Write in a ${toneMap[tone]} tone. ${GROUNDING}`
  const schemaInstr = customSchema
    ? `\n\nCustom format instructions (highest priority): ${customSchema}`
    : ''

  const prompts: Record<OutputFormat, { system: string; user: string }> = {
    'Video': {
      system: `You are a professional video scriptwriter. ${toneInstr} Produce a complete video package.${schemaInstr}`,
      user: `Based on the following content, create a comprehensive video package including:
1. **Video Script** (with narration text and timing cues)
2. **Storyboard** (scene-by-scene visual descriptions)
3. **Narration Text** (standalone read-aloud script)
4. **Subtitle Text** (formatted SRT-style captions)
5. **Visual Recommendations** (b-roll, graphics, transitions)

Source content:
${source}`,
    },
    'News Article': {
      system: `You are a senior news reporter who writes for newspapers and government press bureaus. ${toneInstr} Write factual, neutral news articles in the inverted-pyramid style, so the most important facts come first.${schemaInstr}`,
      user: `Write a news article based on this content, ready to send to newspapers and news portals.

Rules:
- Headline: up to 12 words, clear and factual, no clickbait
- Sub-headline: one sentence that adds the key detail
- Dateline: the place and date from the source; if the source has none, write [Place], [Date]
- Lead paragraph: up to 50 words, answering who, what, when, where and why
- Body: 4-6 short paragraphs, most important facts first
- Keep every figure, date, amount, eligibility rule and deadline exactly as in the source
- Use a quote only if the source contains one, attributed to the person or office named there; never invent quotes or facts
- Use only what the source says: no background facts, advice or details that are not in it, even if they sound right. A shorter article is better than an invented one
- Add the "What citizens should do" section only if citizens need to act (who is eligible, how to apply, last date)
- End with where readers can find more information (helpline, website or office), only if the source gives it
- 350-600 words, neutral and plain, with no opinion

Use exactly this layout. Never write labels such as "Headline:", "Dateline:" or "Lead paragraph:".
# <headline>
**<sub-headline>**

<Place>, <Date>: <lead paragraph>

<body paragraphs>

## What citizens should do
- <action>

Source content:
${source}`,
    },
    'Twitter/X Post': {
      system: `You are a Twitter/X content strategist. ${toneInstr} Write punchy, viral-optimised content.${schemaInstr}`,
      user: `Write a Twitter/X thread based on this content. Requirements:
- First tweet: ≤280 characters (the hook)
- If a thread is warranted, write up to 8 tweets
- Each tweet ≤280 characters, counting its number and hashtags
- Add 2-3 hashtags to the final tweet only

Use exactly this layout, so the preview can show each tweet on its own: start every tweet with its number and a slash on a new line, and leave a blank line between tweets. No title, no labels such as "Tweet 1:", and nothing before the first tweet or after the last.
1/ <hook>

2/ <tweet>

Source content:
${source}`,
    },
    'Advisory': {
      system: `You are a senior policy analyst. ${toneInstr} Write structured advisories.${schemaInstr}`,
      user: `Generate a structured advisory document from this content. Include:
1. **ADVISORY NOTICE** header with the date from the source ([Date] if it has none)
2. **Executive Overview** (2-3 sentences)
3. **Key Findings** (numbered list)
4. **Risk Assessment** (Low/Medium/High for each finding, judged only from what the source says)
5. **Recommended Actions** (numbered, prioritised; only actions the source states or directly implies)
6. **Implementation Timeline** (only the steps and dates the source gives; leave this section out if it gives none)
7. **Conclusion**

Source content:
${source}`,
    },
    'Infographic': {
      system: `You are an infographic designer and content strategist. ${toneInstr}${schemaInstr}`,
      user: `Create infographic content from this material. Provide:
1. **Infographic Title** (punchy, ≤8 words)
2. **Subtitle** (one clarifying sentence)
3. **Key Statistics** (up to 7 figures taken from the source, in "number + label" format; fewer if the source has fewer, never estimated)
4. **Main Sections** (3-5 sections, each with a headline and 2-3 bullet points)
5. **Call-to-Action** (bottom banner text)
6. **Layout Recommendation** (describe the visual flow)
7. **Color Palette Suggestion** (3-4 hex colors with usage labels)

Source content:
${source}`,
    },
    'Executive Summary': {
      system: `You are a C-suite communications expert. ${toneInstr} Write crisp executive summaries.${schemaInstr}`,
      user: `Create a concise executive summary from this content. Structure:
- **EXECUTIVE SUMMARY** (bold title)
- **Context** (1 paragraph — why this matters)
- **Key Points** (5-7 bullets, each ≤25 words)
- **Financial / Strategic Impact** (only if the source states it)
- **Decision Required** (the clear ask or recommendation, if the source calls for one)
- **Next Steps** (up to 3 actions from the source; name an owner only where the source names one)

Maximum 400 words total.

Source content:
${source}`,
    },
    'PPT Presentation': {
      system: `You are a presentation designer. ${toneInstr} Create compelling slide decks.${schemaInstr}`,
      user: `Generate a complete presentation structure from this content. For each slide provide:
- Slide number and title
- 3-5 bullet points (≤12 words each)
- Speaker notes (2-4 sentences for presenter)
- Suggested visual (chart type, image description, or diagram)

Include: Title slide, Agenda, 5-8 content slides, and Conclusion slide.

Use exactly this layout for every slide, so the deck can be exported to PowerPoint:
## Slide 1: <title>
- <bullet>
- <bullet>
**Speaker notes:** <notes>
**Visual:** <suggestion>

Source content:
${source}`,
    },
    'Blog Post': {
      system: `You are a professional blogger and SEO writer. ${toneInstr} Write long-form, engaging blog posts.${schemaInstr}`,
      user: `Write a full blog post from this content. Requirements:
- SEO-optimised H1 title
- Meta description (155 characters)
- Introduction (hook + thesis, 100-150 words)
- 3-5 main sections with H2 headings
- Each section: 150-250 words, with examples drawn from the source
- Conclusion with takeaway and CTA
- Suggested tags: 5 keywords

Source content:
${source}`,
    },
    'Simplified Explanation': {
      system: `You are an expert science communicator. ${toneInstr} Make complex topics accessible.${schemaInstr}`,
      user: `Explain this content in simple, accessible language. Requirements:
- Write for someone with no domain expertise
- Use analogies and everyday examples
- Replace jargon with plain English (define if unavoidable)
- Use short sentences (≤20 words)
- Structure: Brief intro → core concept → real-world example → key takeaway

Source content:
${source}`,
    },
    // Sent once per chunk by translateNode, so a long document is translated in full.
    'Language Translation': {
      system: `You are a professional translator. Translate the ENTIRE provided text strictly line-by-line. Do not summarize, truncate, or omit any sections. The text may be one part of a longer document: translate exactly this part, with no introduction or closing remarks.${schemaInstr}`,
      user: `Translate the following text into ${targetLanguage ?? 'Hindi'}. Requirements:
- Translate every line, heading, list item and table cell, in the original order
- Keep the line breaks, Markdown and numbering exactly as in the source
- Keep every number, date, amount and phone number in the same digits as the source (0-9), so helplines and deadlines stay easy to read
- Use natural, idiomatic ${targetLanguage ?? 'Hindi'}, keeping the original meaning and tone
- Keep technical terms, adding the English in brackets when there is no ${targetLanguage ?? 'Hindi'} equivalent
${targetLanguage === 'English' ? '' : `- Write in the ${targetLanguage ?? 'Hindi'} script, never in Latin letters (Urdu in Nastaliq/Arabic script, Punjabi in Gurmukhi, Odia in Odia script)\n`}- Output only the translation

Text to translate:
${source}`,
    },
    'WhatsApp Message': {
      system: `You write public-service messages that government offices, health workers and NGOs forward to citizens on WhatsApp. ${toneInstr} The message must be clear on a small phone screen and safe to forward.${schemaInstr}`,
      user: `Write one WhatsApp message based on this content, ready to forward to citizens and community groups.

Rules:
- 60-180 words in short lines, readable on a phone
- First line: a short bold title in WhatsApp style, e.g. *Heatwave alert: Ahmedabad*
- Then what is happening, when and where, in one or two short lines
- Then what people should do, as a short list, each line starting with "• "
- Then the helpline numbers, websites or offices to contact, only those the source gives
- Last line: who issued it, only if the source names the office or department
- WhatsApp formatting only: *bold* with single asterisks, _italic_ with underscores. No "#" headings, no **double asterisks**, no tables
- At most 3 emoji, only where they help a reader scan (for example ⚠️ before a warning); none is fine
- No chain-message lines such as "forward to everyone", and no links the source doesn't give

Source content:
${source}`,
    },
    'SMS': {
      system: `You write bulk SMS alerts that government departments send to citizens' phones, including basic feature phones. ${toneInstr}${schemaInstr}`,
      user: `Write one SMS alert based on this content.

Rules:
- In English: at most 160 characters, so it is delivered as a single SMS
- In an Indian-language script: at most 134 characters (such SMS travel in parts of 67 characters, so this keeps it to two parts)
- Lead with the alert or the action, then the key date or time, then one helpline number or website from the source; when it gives several, an emergency number comes before an advice line
- Plain text only: no emoji, no Markdown, no line breaks, no hashtags
- Short forms are fine (e.g. "Govt", "Apr"), but keep every number exactly as in the source
- End with a short sender name only if the source names the office, e.g. "-AMC"
- Output only the SMS text, nothing before or after it

Source content:
${source}`,
    },
    'Public Announcement': {
      system: `You write public announcements that are read aloud: by a village crier (munadi), from a loudspeaker van, at a gram sabha, on a PA system or on community radio. ${toneInstr} Listeners can't read it again, so it must be simple, spoken and repeated.${schemaInstr}`,
      user: `Write a public announcement script based on this content, to be read aloud.

Rules:
- 45-90 seconds at a calm reading pace (about 110-220 words)
- Open with an attention call, such as "Attention please, attention please.", then say who is making the announcement if the source names the office
- Short spoken sentences, one idea each; no abbreviations, symbols or brackets a reader would stumble over
- Say each phone number digit by digit as it is spoken, with the digits in brackets the first time, e.g. "one-zero-eight (108)"
- Give the key facts (what, when, where, who is affected), then what people must do
- At the end, repeat the most important action and the helpline number once more
- Mark natural pauses with [pause]
- Plain lines only: no headings, bullets or Markdown

Source content:
${source}`,
    },
    'Custom Format': {
      system: `You are a content generation expert. ${toneInstr} Follow the user's custom format instructions exactly and completely.`,
      user: `Generate content from the source below, following these custom instructions precisely:

${customSchema}

Source content:
${source}`,
    },
  }

  return prompts[format]
}

/**
 * Tells the model who will consume the content. The audience is the end reader, not the
 * person asking for the draft: without saying so, models write *to the requester about*
 * the audience ("share these points with HR") instead of writing *for* the audience.
 */
function audienceInstruction(audience?: Audience | null, opts: { translation?: boolean } = {}) {
  if (!audience?.name.trim()) return ''
  const name = audience.name.trim()
  const traits = audience.description.trim()
  const rules = opts.translation
    // A translation must stay faithful; the audience only steers register and word choice.
    ? `- Keep the full meaning and every line of the source; use only the register and word choices that suit ${name}.`
    : `- Write the content itself, ready to be given to ${name}: choose vocabulary, depth, examples and emphasis for them.
- Do not address the person who requested it, and do not give them advice on how to present this to ${name}.
- Do not treat ${name} as the author or as the subject: they are the ones receiving it.`
  return `

AUDIENCE (end readers): the finished content will be read, watched or received by ${name}. They are the end consumers of this content, not the person asking you to write it.${traits ? `
About these readers: ${traits}` : ''}
${rules}`
}

/** Layout markers each format's preview or export reads, which must stay as written in any language. */
const KEEP_MARKERS: Partial<Record<OutputFormat, string>> = {
  'PPT Presentation': 'Keep the slide markers "## Slide N:", "**Speaker notes:**" and "**Visual:**" in English exactly as shown, so the deck can still be exported; write everything after them in the chosen language.',
  'Twitter/X Post': 'Keep the tweet numbers ("1/", "2/") as they are. Hashtags may stay in English.',
  'Public Announcement': 'Keep the "[pause]" marker as it is.',
}

/**
 * Writes a draft straight into the chosen language, so an Advisory or a WhatsApp message comes out in
 * Gujarati without a separate translation step. Translation itself has its own target language.
 */
function languageInstruction(format: OutputFormat, language?: string) {
  if (!language || language === 'English' || format === 'Language Translation') return ''
  const script = language === 'Urdu' ? ' (Nastaliq/Arabic script)' : language === 'Punjabi' ? ' (Gurmukhi)' : ''
  return `

OUTPUT LANGUAGE: write the entire draft in ${language}, in the ${language} script${script}, never in Latin letters. Translate headings and labels too. Use the simple, everyday ${language} people speak, not formal or literary words; where people know an English term better (a scheme name, "ORS", "helpline"), keep it in brackets after the ${language} word. Keep every number, date, amount and phone number in 0-9 digits exactly as in the source, and keep names of people, offices, schemes and websites as the source writes them.${KEEP_MARKERS[format] ? ` ${KEEP_MARKERS[format]}` : ''}`
}

/**
 * Output tokens per draft. Indian scripts take two to four times the tokens of English for the same
 * text, so a draft in one of them gets more room before it is cut off.
 */
const draftTokens = (language?: string) => (language && language !== 'English' ? 4096 : 2048)

async function formatNode(
  format: OutputFormat,
  parsedSource: string,
  input: PipelineInput,
  ref: ModelRef,
): Promise<FormatResult> {
  // A streaming engine shows the draft as it's written; `partial` is what a stop leaves on the canvas.
  let partial = ''
  const onText = input.onDraft && isLocal(ref)
    ? (text: string) => {
        partial = text
        input.onDraft!(ref, { format, output: text, status: 'success', model: ref.model, provider: ref.provider, live: true })
      }
    : undefined

  const write = async (): Promise<FormatResult> => {
    try {
      if (format === 'Language Translation') {
        const { text, model } = await translateNode(parsedSource, input, ref, onText)
        return { format, output: text, status: 'success', model, provider: ref.provider }
      }
      const { system, user } = buildPrompt(format, parsedSource, input.tone, input.customSchema ?? '', input.targetLanguage)
      const result = await chat(
        ref,
        [
          { role: 'system', content: system + audienceInstruction(input.audience) + languageInstruction(format, input.outputLanguage) },
          { role: 'user', content: user },
        ],
        input.engine.keys,
        { maxTokens: draftTokens(input.outputLanguage), temperature: 0.72, signal: input.signal, onText },
      )
      return { format, output: result.content, status: 'success', model: result.model, provider: ref.provider }
    } catch (err) {
      // A failing own key stops the whole run so the user can choose; it is not one draft's error.
      if (err instanceof OwnKeyError) throw err
      if (isAbortError(err)) {
        // Stopped mid-stream: the text so far stays, frozen where it stopped.
        if (partial.trim()) return { format, output: partial, status: 'success', stopped: true, model: ref.model, provider: ref.provider }
        return { format, output: '', status: 'error', error: 'Stopped before this draft was written.', stopped: true }
      }
      return {
        format,
        output: '',
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  const result = await write()
  // Replaces the live copy on the canvas. Drafts that never streamed arrive with the run's output instead.
  if (partial) input.onDraft?.(ref, result)
  return result
}

// ─── Node: Translate ─────────────────────────────────────────────────────────

/**
 * Source characters per translation request. The translation comes out longer than the source
 * (Indic scripts take 2–4× the tokens of English), so a chunk must leave its translation room
 * inside TRANSLATION_MAX_TOKENS.
 */
const TRANSLATION_CHUNK: Record<ProviderId, number> = { groq: 2_500, openrouter: 4_000, gemini: 8_000, ollama: 1_200 }
const TRANSLATION_MAX_TOKENS = 6_000
/** Below this a chunk that still overflows is sent as it is, rather than split again. */
const MIN_SPLIT_CHARS = 300

/** Splits text into chunks of at most `size` characters, at paragraph, line or sentence breaks. */
function chunkText(text: string, size: number): string[] {
  if (text.length <= size) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > size) {
    const window = rest.slice(0, size)
    const cut = [window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf('. ')].find((i) => i > size * 0.4)
    const end = cut !== undefined ? cut + 1 : size
    chunks.push(rest.slice(0, end).trim())
    rest = rest.slice(end)
  }
  if (rest.trim()) chunks.push(rest.trim())
  return chunks
}

/**
 * Translates the whole source, not a sample: chunk by chunk in order, joined back together.
 * A chunk whose translation hits the output limit is halved and retried, so nothing is cut off.
 */
async function translateNode(source: string, input: PipelineInput, ref: ModelRef, onText?: (text: string) => void): Promise<{ text: string; model: string }> {
  let model = ref.model
  // The translation finished so far, in order; a streaming chunk shows after it.
  let written = ''
  const stream = onText && ((text: string) => onText(written ? `${written}\n\n${text}` : text))
  const translate = async (chunk: string): Promise<string> => {
    const { system, user } = buildPrompt('Language Translation', chunk, input.tone, input.customSchema ?? '', input.targetLanguage)
    const result = await chat(
      ref,
      [
        { role: 'system', content: system + audienceInstruction(input.audience, { translation: true }) },
        { role: 'user', content: user },
      ],
      input.engine.keys,
      { maxTokens: TRANSLATION_MAX_TOKENS, temperature: 0.2, signal: input.signal, onText: stream },
    )
    model = result.model
    if (!result.truncated || chunk.length < MIN_SPLIT_CHARS) {
      written = written ? `${written}\n\n${result.content}` : result.content
      return result.content
    }
    const halves = chunkText(chunk, Math.ceil(chunk.length / 2))
    const parts: string[] = []
    for (const half of halves) parts.push(await translate(half))
    return parts.join('\n\n')
  }

  const parts: string[] = []
  // In order, one at a time: the parts must line up, and the provider's rate limit is shared.
  for (const chunk of chunkText(source, TRANSLATION_CHUNK[ref.provider])) parts.push(await translate(chunk))
  return { text: parts.join('\n\n'), model }
}

// ─── Node: Refine router ─────────────────────────────────────────────────────

/**
 * What a refinement needs to see. `draft`: the change is about the draft itself (length, tone,
 * grammar, formatting), so the source would only cost tokens and time. `full`: it asks for facts,
 * missing detail or something in the original, so the source goes in too.
 */
export type RefineContext = 'draft' | 'full'

/** The small, fast model each provider routes with; the draft itself is still refined by the model that wrote it. */
const ROUTER_MODEL: Record<CloudProviderId, string> = {
  groq: 'openai/gpt-oss-20b',
  openrouter: 'nvidia/nemotron-3.5-lightning:free',
  gemini: 'gemini-3.5-flash-lite',
}

/** The router must never hold a refinement up: past this it is skipped and the source is sent. */
const ROUTER_TIMEOUT_MS = 8_000

const ROUTER_SYSTEM = `You route edit requests for a writing tool. A user has a generated draft and types an instruction to change it. Decide whether rewriting the draft needs the ORIGINAL SOURCE DOCUMENT the draft was made from.

Answer DRAFT when the instruction can be carried out using only the draft's own text: changing length (shorter, longer, trim, expand wording), tone or voice, grammar, spelling, clarity, word choice, structure or formatting (bullets, headings, tables, order), audience register, or rewording what is already there.

Answer SOURCE when the instruction needs information that may not be in the draft: adding facts, figures, quotes, names, dates, sections or examples; filling in missing detail; checking accuracy against the original; or when it refers to the source, the original, the report, the document, a page, a section number, a chapter or an appendix.

If unsure, answer SOURCE. Reply with exactly one word: DRAFT or SOURCE.`

/**
 * Routing node: one short call to a fast model that classifies the refinement instruction.
 * Anything other than a clear DRAFT (an error, a timeout, an unexpected reply) routes to `full`,
 * since sending the source costs tokens but leaving it out can cost accuracy. OwnKeyError and a
 * stop are thrown, as in regenerateFormat.
 */
export async function routeRefinement(refinement: string, format: OutputFormat, provider: CloudProviderId, keys: ApiKeys, signal?: AbortSignal): Promise<RefineContext> {
  // The router's own signal: the user's stop cancels it, and so does the router finishing or timing out,
  // so a slow classification never keeps retrying in the background.
  const own = new AbortController()
  const onStop = () => own.abort()
  if (signal?.aborted) own.abort()
  else signal?.addEventListener('abort', onStop, { once: true })

  const classify = chat(
    { provider, model: ROUTER_MODEL[provider] },
    [
      { role: 'system', content: ROUTER_SYSTEM },
      { role: 'user', content: `Draft type: ${format}\nInstruction: ${refinement.trim()}` },
    ],
    keys,
    // gpt-oss reasons inside max_tokens even at low effort, so leave it room for a one-word answer.
    { maxTokens: 256, temperature: 0, signal: own.signal },
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ROUTER_TIMEOUT_MS) })
  try {
    const result = await Promise.race([classify, timeout])
    const answer = result?.content.trim().toUpperCase() ?? ''
    return /^\W*DRAFT\b/.test(answer) ? 'draft' : 'full'
  } catch (err) {
    // The user's key failing, or a stop, ends the refinement too; the refine call would only hit it again.
    if (err instanceof OwnKeyError || (isAbortError(err) && signal?.aborted)) throw err
    return 'full'
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onStop)
    own.abort()
    // A late or failed classification has nothing left to decide; keep it from surfacing as an unhandled rejection.
    classify.catch(() => {})
  }
}

// ─── Regenerate a single format (independent, no side-effects) ───────────────


/**
 * Rewrites one draft with the user's instruction. Other failures come back as an error result
 * holding the unchanged draft; OwnKeyError (the user decides whether the shared keys take over)
 * and a stop through `signal` are thrown instead. On the on-device engine the new draft streams
 * through `onText`.
 */
export async function regenerateFormat(
  format: OutputFormat,
  currentOutput: string,
  refinement: string,
  originalSource: string,
  ref: ModelRef,
  keys: ApiKeys,
  audience?: Audience | null,
  signal?: AbortSignal,
  onText?: (text: string) => void,
): Promise<FormatResult> {
  try {
    let context: RefineContext
    let sourceRoom: number
    if (ref.provider === 'ollama') {
      // No router: it is a cloud call. The draft and its rewrite already fill most of the 4,096-token
      // window, so the source goes in only when a useful share of it still fits.
      sourceRoom = LOCAL_SOURCE_CHARS - currentOutput.length
      context = originalSource.trim() && sourceRoom >= 1_500 ? 'full' : 'draft'
    } else {
      // Route first: draft-only refinements skip the source entirely. With no source there is nothing to route.
      context = originalSource.trim() ? await routeRefinement(refinement, format, ref.provider, keys, signal) : 'draft'
      sourceRoom = Math.max(4_000, SOURCE_BUDGET[ref.provider] - currentOutput.length)
    }
    // The source shares the provider's per-request budget with the draft being refined.
    const sourceBlock = context === 'full'
      ? `Original source:\n${fitSource(originalSource, sourceRoom)}\n\n`
      : ''
    const result = await chat(
      ref,
      [
        {
          role: 'system',
          content: `You are refining existing ${format} content. Apply the user's change instructions precisely.${
            context === 'full'
              ? ' Use the original source for any facts, figures or sections the instructions ask for, and do not invent details that are not in it.'
              : ' Work only from the current content: keep its facts as they are and do not add new ones.'
          } Keep the content in the language and script it is written in, unless the instructions ask for another. Output only the updated content, no meta-commentary.${audienceInstruction(audience, { translation: format === 'Language Translation' })}`,
        },
        {
          role: 'user',
          content: `${sourceBlock}Current ${format} output:\n${currentOutput}\n\nRefinement instructions: ${refinement}\n\nOutput the fully revised ${format}:`,
        },
      ],
      keys,
      // A refined translation is rewritten whole, so it needs the translation's room, not a draft's; so does a
      // draft written in an Indian script or Urdu, which takes more tokens than English.
      { maxTokens: format === 'Language Translation' || /[ऀ-෿؀-ۿ]/.test(currentOutput) ? TRANSLATION_MAX_TOKENS : 2048, temperature: 0.65, signal, onText },
    )
    return { format, output: result.content, status: 'success', model: result.model, provider: ref.provider }
  } catch (err) {
    if (err instanceof OwnKeyError || isAbortError(err)) throw err
    return {
      format,
      output: currentOutput,
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

// ─── Pipeline Runner ─────────────────────────────────────────────────────────

/**
 * Runs the whole graph. Stopping through `input.signal` returns what was written so far, with
 * every unfinished draft marked `stopped` (a stop while reading the source throws the AbortError).
 * A failing own key halts every node and throws OwnKeyError, so the user decides what happens next.
 */
export async function runPipeline(input: PipelineInput): Promise<PipelineOutput> {
  const t0 = Date.now()

  // One signal for every node: it fires on the user's stop, or when a node hits a failing own key.
  const halt = new AbortController()
  const onStop = () => halt.abort()
  if (input.signal?.aborted) halt.abort()
  else input.signal?.addEventListener('abort', onStop, { once: true })
  const run: PipelineInput = { ...input, signal: halt.signal }

  try {
    // Node 1: Ingest. A source that can't be read stops the run: there is nothing to draft from.
    const ingested = await ingestNode(run)

    // Node 2: Parse locally; every model drafts from the same cleaned source.
    const parsedSource = parseNode(ingested.text)
    if (!parsedSource) throw new Error('The source has no readable text. Try another file, or paste the text.')

    // When no standard formats are selected but a custom schema is provided,
    // treat it as a standalone Custom Format generation.
    const formatsToRun: OutputFormat[] =
      input.formats.length === 0 && input.customSchema?.trim()
        ? ['Custom Format']
        : input.formats

    // Node 3+: every (model, format) pair, a few at a time per provider so rate limits hold.
    // Models from the same provider share its limit, so they queue behind each other.
    const queues = new Map<ProviderId, Promise<unknown>>()
    const runs = await Promise.all(
      input.engine.models.map(async (ref): Promise<ModelRun> => {
        const source = fitSource(parsedSource, SOURCE_BUDGET[ref.provider])
        // Translation works through the full source in chunks; every other format drafts from the fitted sample.
        const tasks = formatsToRun.map((fmt) => () =>
          formatNode(fmt, fmt === 'Language Translation' ? parsedSource : source, run, ref).catch((err) => {
            // The same key would fail every remaining draft: stop them now instead of letting each find out.
            if (err instanceof OwnKeyError) halt.abort()
            throw err
          }),
        )
        const drafts = (queues.get(ref.provider) ?? Promise.resolve()).then(() => withLimit(tasks, CONCURRENCY[ref.provider]))
        queues.set(ref.provider, drafts)
        const results: Record<string, FormatResult> = {}
        for (const r of await drafts) results[r.format] = r
        return { ref, results: results as Record<OutputFormat, FormatResult> }
      }),
    )

    const smallest = Math.min(...input.engine.models.map((r) => SOURCE_BUDGET[r.provider]))
    const sampled = formatsToRun.some((f) => f !== 'Language Translation')
    const local = isLocalEngine(input.engine)
    const sourceNote = sampled && parsedSource.length > smallest
      ? `The source is ${WORDS.format(wordCount(parsedSource))} words, more than ${local ? 'the on-device engine' : input.engine.models.length > 1 ? 'some of these models' : 'this model'} can take in one request, so the drafts were written from passages spread across the whole document (about ${WORDS.format(wordCount(fitSource(parsedSource, smallest)))} words)${formatsToRun.includes('Language Translation') ? '. The translation covers the full text' : ''}. ${local ? 'Private mode holds each request to a 4,096-token window so the model fits in 8 GB of GPU memory; Cloud mode reads much longer sources.' : 'Gemini models read much longer sources.'}`
      : null

    return { parsedSource, runs, durationMs: Date.now() - t0, imageReadBy: ingested.readBy, sourceNote }
  } finally {
    input.signal?.removeEventListener('abort', onStop)
  }
}
