/**
 * Local image links for JetBrains IntelliJ IDEA.
 *
 * DSH Desktop turns a Markdown image whose destination is a local path into a
 * workspace file URL before rendering (`markdown/path-images.ts`), so
 * `![alt](<C:\shots\a.png>)` shows the picture in the Desktop transcript.
 * IDEA has no such projection: its chat renders Markdown with Swing
 * `JEditorPane`, and a bare Windows path never becomes a loadable image URL,
 * so the very same answer shows a broken-image placeholder with the alt text.
 *
 * IDEA's `FileReferenceLinkDetector` does recognise `file:` URIs (including
 * Windows drive restoration and percent unescaping), so projecting local
 * destinations onto `file:` URLs keeps the Markdown shape while giving the
 * IDE a URL its renderer can resolve. Only the ACP-bound projection is
 * rewritten: the persisted session and DSH Desktop keep the original text.
 *
 * @module dsh-acp-idea/lib/local-image-links
 */

/** A held-back tail larger than this is released instead of stalling the stream. */
const MAX_PENDING = 8192

/** Split an optional quoted Markdown title suffix off a bare destination. */
const BARE_DEST_WITH_TITLE = /^(.*?)\s+("(?:\\.|[^"\\\n\r])*"|'(?:\\.|[^'\\\n\r])*')$/

/**
 * Whether a Markdown destination names a local file IDEA can turn into a URL.
 * Relative destinations are left alone: their meaning depends on the IDE's
 * base URI, which only the client can resolve.
 * @param {string} value
 * @returns {boolean}
 */
export function isLocalImageDestination(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  const path = value.trim()
  if (path.length === 0) return false
  if (/^[a-zA-Z]:[\\/]/.test(path)) return true
  if (/^\\\\[^\\/]+[\\/]/.test(path)) return true
  if (/^\/(?!\/)/.test(path)) return true
  return false
}

/**
 * Project one local filesystem path onto a `file:` URL IDEA can load.
 * Percent-encodes parentheses as well so destinations originally protected by
 * `<...>` remain valid unbracketed Markdown link destinations.
 * @param {string} value
 * @returns {string}
 */
export function localPathToFileUrl(value) {
  const slash = value.trim().replace(/\\/g, '/')
  const unc = slash.startsWith('//')
  const rooted = unc || slash.startsWith('/') ? slash : `/${slash}`
  const encoded = rooted
    .split('/')
    .map((segment, index) => {
      if (!unc && index === 1 && /^[a-zA-Z]:$/.test(segment)) {
        return `${segment[0]}:`
      }
      return encodeURIComponent(segment)
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29')
    })
    .join('/')
  return unc ? `file:${encoded}` : `file://${encoded}`
}

/**
 * Parse a Markdown image link candidate starting at `![` (`start`).
 * Handles parentheses inside alt text, angle-bracketed destinations (`<...>`),
 * bare paths with spaces/balanced parentheses, and optional quoted titles.
 *
 * @param {string} text
 * @param {number} start
 * @param {boolean} isFlush
 * @param {boolean} [allowTitleQuote=true]
 * @returns {{ status: 'incomplete' | 'no-match' } | { status: 'match', end: number, alt: string, destination: string, titleSuffix: string }}
 */
function parseImageCandidate(text, start, isFlush, allowTitleQuote = true) {
  // 1. Scan alt text until `]` (no newlines allowed).
  let p = start + 2
  while (p < text.length && text[p] !== ']' && text[p] !== '\n' && text[p] !== '\r') {
    p += 1
  }
  if (p === text.length) return { status: 'incomplete' }
  if (text[p] !== ']') return { status: 'no-match' }

  const alt = text.slice(start + 2, p)
  p += 1 // past `]`
  if (p === text.length) return { status: 'incomplete' }
  if (text[p] !== '(') return { status: 'no-match' }

  p += 1 // past `(`
  while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p += 1
  if (p === text.length) return { status: 'incomplete' }
  if (text[p] === '\n' || text[p] === '\r') return { status: 'no-match' }

  // 2A. Angle-bracketed destination: `![alt](<dest> ["title"])`
  if (text[p] === '<') {
    p += 1
    const destStart = p
    while (p < text.length && text[p] !== '>' && text[p] !== '<' && text[p] !== '\n' && text[p] !== '\r') {
      p += 1
    }
    if (p === text.length) return { status: 'incomplete' }
    if (text[p] !== '>') return { status: 'no-match' }

    const destination = text.slice(destStart, p).trim()
    p += 1 // past `>`

    const wsStart = p
    while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p += 1
    if (p === text.length) return { status: 'incomplete' }

    let titleSuffix = ''
    if (p > wsStart && (text[p] === '"' || text[p] === "'")) {
      const quote = text[p]
      const titleStart = p
      p += 1
      while (p < text.length && text[p] !== quote && text[p] !== '\n' && text[p] !== '\r') {
        if (text[p] === '\\' && p + 1 < text.length) {
          p += 2
          continue
        }
        p += 1
      }
      if (p === text.length) return { status: 'incomplete' }
      if (text[p] !== quote) return { status: 'no-match' }
      p += 1 // past closing quote
      titleSuffix = ` ${text.slice(titleStart, p)}`
      while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p += 1
      if (p === text.length) return { status: 'incomplete' }
    }

    if (text[p] !== ')') return { status: 'no-match' }
    return { status: 'match', end: p + 1, alt, destination, titleSuffix }
  }

  // 2B. Bare destination: `![alt](dest ["title"])`
  const destStart = p
  let parenDepth = 0
  let inQuote = ''
  while (p < text.length) {
    const ch = text[p]
    if (ch === '\n' || ch === '\r') {
      if (inQuote && allowTitleQuote) {
        return parseImageCandidate(text, start, isFlush, false)
      }
      return { status: 'no-match' }
    }
    if (inQuote) {
      if (ch === '\\' && p + 1 < text.length) {
        p += 2
        continue
      }
      if (ch === inQuote) inQuote = ''
      p += 1
      continue
    }
    if (
      allowTitleQuote &&
      (ch === '"' || ch === "'") &&
      p > destStart &&
      (text[p - 1] === ' ' || text[p - 1] === '\t')
    ) {
      inQuote = ch
      p += 1
      continue
    }
    if (ch === '(') {
      parenDepth += 1
      p += 1
      continue
    }
    if (ch === ')') {
      if (parenDepth === 0) {
        const inner = text.slice(destStart, p).trim()
        const titleMatch = allowTitleQuote ? BARE_DEST_WITH_TITLE.exec(inner) : null
        const destination = (titleMatch ? titleMatch[1] : inner).trim()
        const titleSuffix = titleMatch ? ` ${titleMatch[2]}` : ''
        return { status: 'match', end: p + 1, alt, destination, titleSuffix }
      }
      parenDepth -= 1
      p += 1
      continue
    }
    p += 1
  }

  if (isFlush && inQuote && allowTitleQuote) {
    return parseImageCandidate(text, start, isFlush, false)
  }
  return { status: 'incomplete' }
}

/**
 * Incremental rewriter for `agent/assistant-stream` text deltas: emits only
 * text whose image links are complete, buffers a possibly partial `![alt](path)`
 * tail until the next chunk or `flush()`, and leaves fenced code blocks and
 * inline code spans untouched.
 *
 * @returns {{ push: (chunk: string) => string, flush: () => string, pendingLength: number }}
 */
export function createLocalImageLinkRewriter() {
  let pending = ''
  let atLineStart = true
  /** @type {{ char: '`' | '~', length: number } | null} */
  let fence = null
  let inlineTicks = 0
  let blankLinePending = false

  /**
   * @param {boolean} isFlush
   * @returns {string}
   */
  function drain(isFlush) {
    let i = 0
    let out = ''

    while (i < pending.length) {
      // 1. Check line start for opening or closing a Markdown fenced code block.
      if (atLineStart && inlineTicks === 0) {
        let p = i
        let spaces = 0
        while (p < pending.length && pending[p] === ' ' && spaces < 3) {
          p += 1
          spaces += 1
        }
        if (p === pending.length) {
          if (!isFlush) break
          out += pending.slice(i)
          i = pending.length
          break
        }
        const ch = pending[p]
        if (fence === null && (ch === '`' || ch === '~')) {
          let q = p
          while (q < pending.length && pending[q] === ch) q += 1
          if (q === pending.length && !isFlush) break
          const runLen = q - p
          if (runLen >= 3) {
            const nl = pending.indexOf('\n', q)
            if (nl === -1) {
              if (!isFlush && pending.length - i <= MAX_PENDING) break
              const info = pending.slice(q)
              if (ch === '~' || !info.includes('`')) {
                fence = { char: ch, length: runLen }
                out += pending.slice(i)
                i = pending.length
                atLineStart = false
                blankLinePending = false
                break
              }
            } else {
              const info = pending.slice(q, nl)
              if (ch === '~' || !info.includes('`')) {
                fence = { char: ch, length: runLen }
                out += pending.slice(i, nl + 1)
                i = nl + 1
                atLineStart = true
                blankLinePending = true
                continue
              }
            }
          }
        } else if (fence !== null) {
          if (ch === fence.char) {
            let q = p
            while (q < pending.length && pending[q] === fence.char) q += 1
            if (q === pending.length && !isFlush) break
            const runLen = q - p
            if (runLen >= fence.length) {
              let r = q
              while (r < pending.length && (pending[r] === ' ' || pending[r] === '\t')) r += 1
              if (r === pending.length && !isFlush) break
              if (pending[r] === '\r' && r + 1 === pending.length && !isFlush) break
              const isClosingEnd =
                r === pending.length ||
                pending[r] === '\n' ||
                (pending[r] === '\r' && (r + 1 === pending.length || pending[r + 1] === '\n'))
              if (isClosingEnd) {
                const end = pending[r] === '\r' ? Math.min(r + 2, pending.length) : pending[r] === '\n' ? r + 1 : r
                fence = null
                out += pending.slice(i, end)
                i = end
                atLineStart = end > 0 && pending[end - 1] === '\n'
                blankLinePending = atLineStart
                continue
              }
            }
          }
          const nl = pending.indexOf('\n', i)
          if (nl === -1) {
            out += pending.slice(i)
            i = pending.length
            atLineStart = false
          } else {
            out += pending.slice(i, nl + 1)
            i = nl + 1
            atLineStart = true
          }
          blankLinePending = atLineStart
          continue
        }
      }

      // 2. Inside a fenced code block (after line start): copy verbatim to next newline.
      if (fence !== null) {
        const nl = pending.indexOf('\n', i)
        if (nl === -1) {
          out += pending.slice(i)
          i = pending.length
          atLineStart = false
        } else {
          out += pending.slice(i, nl + 1)
          i = nl + 1
          atLineStart = true
        }
        blankLinePending = atLineStart
        continue
      }

      // 3. Normal text & inline code spans.
      const ch = pending[i]

      if (ch === '\n') {
        out += '\n'
        i += 1
        if (blankLinePending) inlineTicks = 0
        atLineStart = true
        blankLinePending = true
        continue
      }

      if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
        blankLinePending = false
      }

      // Backslash escapes outside inline code (so `` \` `` or `\![` stay literal).
      if (inlineTicks === 0 && ch === '\\') {
        if (i + 1 === pending.length && !isFlush) break
        if (i + 1 < pending.length && (pending[i + 1] === '`' || pending[i + 1] === '!' || pending[i + 1] === '\\')) {
          out += pending.slice(i, i + 2)
          i += 2
          atLineStart = false
          continue
        }
        out += ch
        i += 1
        atLineStart = false
        continue
      }

      // Inline code backtick delimiter run.
      if (ch === '`') {
        let q = i
        while (q < pending.length && pending[q] === '`') q += 1
        if (q === pending.length && !isFlush) break
        const runLen = q - i
        if (inlineTicks === 0) inlineTicks = runLen
        else if (runLen === inlineTicks) inlineTicks = 0
        out += pending.slice(i, q)
        i = q
        atLineStart = false
        continue
      }

      // Inside inline code: copy verbatim until next backtick or newline.
      if (inlineTicks > 0) {
        let q = i
        while (q < pending.length && pending[q] !== '`' && pending[q] !== '\n') {
          const c = pending[q]
          if (c !== ' ' && c !== '\t' && c !== '\r') blankLinePending = false
          q += 1
        }
        out += pending.slice(i, q)
        i = q
        atLineStart = false
        continue
      }

      // Potential Markdown image link starting at `!`.
      if (ch === '!') {
        if (i + 1 === pending.length) {
          if (!isFlush) break
          out += '!'
          i += 1
          atLineStart = false
          break
        }
        if (pending[i + 1] === '[') {
          const parsed = parseImageCandidate(pending, i, isFlush)
          if (parsed.status === 'incomplete') {
            if (!isFlush && pending.length - i <= MAX_PENDING) break
            out += '!'
            i += 1
            atLineStart = false
            continue
          }
          if (parsed.status === 'match') {
            if (isLocalImageDestination(parsed.destination)) {
              out += `![${parsed.alt}](${localPathToFileUrl(parsed.destination)}${parsed.titleSuffix})`
            } else {
              out += pending.slice(i, parsed.end)
            }
            i = parsed.end
            atLineStart = false
            continue
          }
          out += '!'
          i += 1
          atLineStart = false
          continue
        }
        out += '!'
        i += 1
        atLineStart = false
        continue
      }

      // Fast-forward plain prose until the next delimiter character.
      let q = i + 1
      while (
        q < pending.length &&
        pending[q] !== '!' &&
        pending[q] !== '`' &&
        pending[q] !== '\\' &&
        pending[q] !== '\n'
      ) {
        const c = pending[q]
        if (c !== ' ' && c !== '\t' && c !== '\r') blankLinePending = false
        q += 1
      }
      out += pending.slice(i, q)
      i = q
      atLineStart = false
    }

    pending = pending.slice(i)
    return out
  }

  return {
    push(chunk) {
      if (typeof chunk !== 'string' || chunk.length === 0) return ''
      pending += chunk
      return drain(false)
    },
    flush() {
      if (pending.length === 0) return ''
      return drain(true)
    },
    get pendingLength() {
      return pending.length
    },
  }
}

/**
 * Rewrite every completed Markdown image whose destination is a local path,
 * skipping fenced code blocks and inline code spans. Everything else (remote
 * URLs, data URIs, relative links, prose) is returned unchanged.
 * @param {string} text
 * @returns {string}
 */
export function rewriteLocalImageLinks(text) {
  if (typeof text !== 'string' || !text.includes('![')) return text
  const rewriter = createLocalImageLinkRewriter()
  return rewriter.push(text) + rewriter.flush()
}
