import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { Share2 } from 'lucide-react'

/*
 * Previews for the citizen channels (WhatsApp, SMS, read-aloud announcements) and the Share menu that
 * sends a draft to them. Previews use Sankshep's own palette, not the apps' branding: they show how the
 * text will read, not a copy of WhatsApp.
 */

const countWords = (text: string) => text.trim().match(/\S+/g)?.length ?? 0

/* ─── WhatsApp ─────────────────────────────────────────────────────────────── */

/** WhatsApp's own marks: *bold*, _italic_, ~strike~. Links first, so an underscore inside one isn't read as italics. */
const WA_INLINE = /(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"*_~])|(\*\*[^*\n]+\*\*)|(\*[^*\s][^*\n]*\*)|(_[^_\s][^_\n]*_)|(~[^~\s][^~\n]*~)/g

function renderWhatsApp(line: string): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0
  for (const m of line.matchAll(WA_INLINE)) {
    const at = m.index ?? 0
    if (at > last) out.push(<Fragment key={out.length}>{line.slice(last, at)}</Fragment>)
    const [token, url, doubleBold, bold, italic, strike] = m
    if (url) out.push(<a key={out.length} href={url} target="_blank" rel="noopener noreferrer" className="font-medium text-ink underline decoration-ink/30 underline-offset-4 hover:decoration-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink/30">{url}</a>)
    else if (doubleBold) out.push(<strong key={out.length} className="font-semibold">{doubleBold.slice(2, -2)}</strong>)
    else if (bold) out.push(<strong key={out.length} className="font-semibold">{bold.slice(1, -1)}</strong>)
    else if (italic) out.push(<em key={out.length}>{italic.slice(1, -1)}</em>)
    else if (strike) out.push(<s key={out.length}>{strike.slice(1, -1)}</s>)
    last = at + token.length
  }
  if (last < line.length) out.push(<Fragment key={out.length}>{line.slice(last)}</Fragment>)
  return out
}

/** The message as a sent chat bubble, with WhatsApp's formatting applied. */
export function WhatsAppPreview({ content }: { content: string }) {
  const lines = content.trim().split('\n')
  return (
    <div className="mx-auto max-w-[540px]">
      <p className="mb-3 text-[12.5px] font-semibold text-ink-mute">How the message reads in a chat</p>
      <div className="rounded-2xl bg-paper-deep p-3 ring-1 ring-hair sm:p-5">
        <div className="sk-sheet ml-auto max-w-[94%] rounded-2xl rounded-tr-md bg-white px-4 py-3">
          <p dir="auto" className="text-[14.5px] leading-[1.6] text-ink [overflow-wrap:anywhere]">
            {lines.map((line, i) => <Fragment key={i}>{i > 0 && <br />}{renderWhatsApp(line)}</Fragment>)}
          </p>
        </div>
      </div>
      <p className="mt-2 text-right font-mono text-[11px] tabular-nums text-ink-mute">{countWords(content)} words</p>
    </div>
  )
}

/* ─── SMS ──────────────────────────────────────────────────────────────────── */

/** The GSM 7-bit alphabet that plain SMS uses; anything outside it sends the whole message as Unicode. */
const GSM_BASIC = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà'
/** Characters that take two slots in GSM (an escape plus the character). */
const GSM_EXTENDED = '^{}\\[~]|€'

export interface SmsInfo {
  /** Plain GSM text; false means Unicode (any Indian script, or emoji). */
  gsm: boolean
  /** Characters as the network counts them. */
  length: number
  parts: number
}

/**
 * How a carrier splits the text: GSM fits 160 characters in one SMS and 153 per part after that;
 * Unicode fits 70, then 67 per part.
 */
export function smsInfo(text: string): SmsInfo {
  let gsm = true
  let length = 0
  for (const ch of text) {
    if (GSM_BASIC.includes(ch)) length += 1
    else if (GSM_EXTENDED.includes(ch)) length += 2
    else { gsm = false; break }
  }
  if (!gsm) length = text.length // UTF-16 units, which is what Unicode SMS counts
  const single = gsm ? 160 : 70
  const perPart = gsm ? 153 : 67
  return { gsm, length, parts: length <= single ? 1 : Math.ceil(length / perPart) }
}

export function SmsPreview({ content }: { content: string }) {
  const text = content.trim()
  const info = smsInfo(text)
  // The prompt aims for one SMS in English and two parts in an Indian script; past that, say so.
  const target = info.gsm ? 1 : 2
  const over = info.parts > target
  return (
    <div className="mx-auto max-w-[460px]">
      <p className="mb-3 text-[12.5px] font-semibold text-ink-mute">How the alert reads on a phone</p>
      <div className="rounded-2xl bg-paper-deep p-3 ring-1 ring-hair sm:p-5">
        <div className="sk-sheet max-w-[94%] rounded-2xl rounded-tl-md bg-white px-4 py-3">
          <p dir="auto" className="whitespace-pre-line text-[14.5px] leading-[1.6] text-ink [overflow-wrap:anywhere]">{text}</p>
        </div>
      </div>
      <p className={`mt-2 text-right font-mono text-[11.5px] tabular-nums ${over ? 'font-semibold text-red-700' : 'text-ink-mute'}`}>
        {info.length} characters · {info.parts} SMS {info.parts === 1 ? 'message' : 'parts'}{info.gsm ? '' : ' · Unicode'}
      </p>
      {over && (
        <p className="mt-1 text-right text-[12.5px] text-red-700">
          {info.gsm ? 'Longer than one SMS.' : 'More than two SMS parts.'} Refine it with “shorter”.
        </p>
      )}
      {!info.gsm && !over && (
        <p className="mt-1 text-right text-[12px] text-ink-mute">Indian scripts send as Unicode SMS: 70 characters in one message, 67 per part after that.</p>
      )}
    </div>
  )
}

/* ─── Read-aloud announcement ──────────────────────────────────────────────── */

/** A calm public-address pace, in words per minute. */
const SPOKEN_WPM = 130

export function AnnouncementPreview({ content }: { content: string }) {
  const seconds = Math.max(5, Math.round((countWords(content.replace(/\[pause\]/gi, '')) / SPOKEN_WPM) * 60 / 5) * 5)
  return (
    <article className="sk-sheet mx-auto max-w-[760px] rounded-2xl bg-white px-7 py-9 sm:px-12 sm:py-12">
      <div className="mb-7 flex flex-wrap items-baseline justify-between gap-2 border-b-2 border-ink pb-4">
        <p className="text-[12.5px] font-semibold text-ink">Public announcement · read aloud</p>
        <p className="font-mono text-[12px] tabular-nums text-ink-mute">about {seconds} seconds at a calm pace</p>
      </div>
      <div className="space-y-3">
        {content.trim().split('\n').filter((l) => l.trim()).map((line, i) => (
          <p key={i} dir="auto" className="text-[17px] leading-[1.75] text-ink">
            {line.split(/(\[pause\])/i).map((part, j) =>
              /^\[pause\]$/i.test(part)
                // A cue for the reader, not words to say: set apart in the muted label style.
                ? <span key={j} className="mx-1 inline-block rounded border border-hair px-1.5 align-middle font-mono text-[11px] leading-5 text-ink-mute">pause</span>
                : <Fragment key={j}>{part.replace(/\*\*/g, '')}</Fragment>,
            )}
          </p>
        ))}
      </div>
    </article>
  )
}

/* ─── Share ────────────────────────────────────────────────────────────────── */

export interface ShareTarget {
  id: string
  label: string
  hint: string
  run: () => void | Promise<void>
}

/** A phone or tablet, where sms: links open the messaging app. On a computer they often do nothing. */
export function isPhone() {
  if (typeof navigator === 'undefined') return false
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
}

/** Opens a web address in a new tab, or hands mailto:/sms: links to the app that owns them. */
export function openLink(url: string) {
  if (/^https?:/i.test(url)) window.open(url, '_blank', 'noopener,noreferrer')
  else window.location.href = url
}

/** The Share button: a small menu of places to send the open draft. Closes on pick, outside click or Escape. */
export function ShareMenu({ targets, disabled }: { targets: ShareTarget[]; disabled?: boolean }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={disabled || targets.length === 0}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Share"
        aria-label="Share"
        className={`flex h-11 w-11 items-center justify-center rounded-full ring-1 lg:h-10 lg:w-10 transition-all duration-200 hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink/30 disabled:pointer-events-none disabled:opacity-40 ${
          open ? 'bg-ink text-paper ring-ink' : 'bg-white text-ink-soft ring-hair hover:text-ink hover:ring-ink/20'
        }`}
      >
        <Share2 className="h-4 w-4" />
      </button>

      {open && (
        <div role="menu" aria-label="Share to" className="sk-float sk-pop absolute right-0 top-full z-30 mt-2 w-64 overflow-hidden rounded-xl bg-white p-1.5">
          <p className="px-2.5 pb-1.5 pt-1 text-[11.5px] font-medium text-ink-mute">Send this draft to</p>
          {targets.map((t) => (
            <button
              key={t.id}
              role="menuitem"
              type="button"
              onClick={() => { setOpen(false); void t.run() }}
              className="flex min-h-11 w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-[13.5px] font-medium text-ink transition-colors hover:bg-paper-deep focus-visible:bg-paper-deep focus-visible:outline-none"
            >
              {t.label}
              <span className="shrink-0 text-[11.5px] text-ink-mute">{t.hint}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
