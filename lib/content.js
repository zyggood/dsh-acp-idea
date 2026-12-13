/**
 * ACP wire-content admission and projection with full JetBrains IDEA support:
 * - `text` blocks
 * - `resource` (embeddedContext: file selections, open buffers, text or raster image blobs)
 * - `resource_link` (file/symbol references with metadata)
 * - `image` (canonical base64 raster attachments verified against model modalities)
 * - Bidirectional conversion for both live streaming and `session/load` history replay.
 *
 * @module dsh-acp-idea/lib/content
 */

import { Buffer } from 'node:buffer'

export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/**
 * Error with stable ACP failure category (`invalid` vs `internal`).
 */
export class AcpContentError extends Error {
  /** @type {'invalid' | 'internal'} */
  kind

  /**
   * @param {string} message
   * @param {'invalid' | 'internal'} kind
   * @param {ErrorOptions} [options]
   */
  constructor(message, kind, options) {
    super(message, options)
    this.name = 'AcpContentError'
    this.kind = kind
  }
}

/**
 * Narrow a wire MIME string to the supported raster vocabulary.
 * @param {string | null | undefined} value
 * @returns {string | undefined}
 */
export function imageMediaType(value) {
  return typeof value === 'string' && IMAGE_MEDIA_TYPES.includes(value) ? value : undefined
}

/**
 * Decode an inline base64 image block strictly.
 * @param {{ mimeType?: string | null, data: string }} block
 * @returns {{ data: Buffer, mediaType: string }}
 */
export function decodeImage(block) {
  const mediaType = imageMediaType(block.mimeType)
  if (mediaType === undefined) {
    throw new AcpContentError('image mimeType must be image/png, image/jpeg, image/webp, or image/gif', 'invalid')
  }
  const normalized = typeof block.data === 'string' ? block.data.replace(/\s+/g, '') : ''
  if (normalized.length === 0 || !CANONICAL_BASE64.test(normalized)) {
    throw new AcpContentError('image data must be valid base64', 'invalid')
  }
  const data = Buffer.from(normalized, 'base64')
  if (data.toString('base64') !== normalized) {
    throw new AcpContentError('image data must be canonical base64', 'invalid')
  }
  return { data, mediaType }
}

/**
 * Render an ACP `resource_link` block into model-visible text.
 * @param {{ name: string, uri: string, title?: string | null, description?: string | null, mimeType?: string | null }} block
 * @returns {string}
 */
export function formatResourceLink(block) {
  const attrs = [`name=${JSON.stringify(block.name)}`, `uri=${JSON.stringify(block.uri)}`]
  if (block.title) attrs.push(`title=${JSON.stringify(block.title)}`)
  if (block.mimeType) attrs.push(`mimeType=${JSON.stringify(block.mimeType)}`)
  if (block.description) attrs.push(`description=${JSON.stringify(block.description)}`)
  return `\n[resource_link ${attrs.join(' ')}]\n`
}

/**
 * Render an ACP text `EmbeddedResource` block (e.g. IDEA open file / code selection)
 * into structured, lossless model-visible text.
 * @param {{ uri: string, text: string, mimeType?: string | null }} resource
 * @returns {string}
 */
export function formatEmbeddedTextResource(resource) {
  const attrs = [`uri=${JSON.stringify(resource.uri)}`]
  if (resource.mimeType) attrs.push(`mimeType=${JSON.stringify(resource.mimeType)}`)
  const body = resource.text.endsWith('\n') ? resource.text : `${resource.text}\n`
  return `\n<embedded_resource ${attrs.join(' ')}>\n${body}</embedded_resource>\n`
}

/**
 * Render an ACP non-image binary `EmbeddedResource` block as a safe textual placeholder.
 * @param {{ uri: string, mimeType?: string | null }} resource
 * @returns {string}
 */
export function formatEmbeddedBlobReference(resource) {
  const attrs = [`uri=${JSON.stringify(resource.uri)}`]
  if (resource.mimeType) attrs.push(`mimeType=${JSON.stringify(resource.mimeType)}`)
  return `\n[embedded_blob ${attrs.join(' ')}]\n`
}

/**
 * Check whether the current deployment route and attachment store can admit inline images.
 * Uses a short bounded timeout so a slow/offline model catalog fetch never stalls `initialize`.
 * @param {any} ctx
 * @param {string | undefined} provider
 * @param {string | undefined} model
 * @param {number} [timeoutMs=3000]
 * @returns {Promise<boolean>}
 */
export async function supportsAcpImagePrompts(ctx, provider, model, timeoutMs = 3000) {
  const attachments = ctx.get?.('attachments')
  const llm = ctx.get?.('llm')
  if (attachments === undefined || llm === undefined || provider === undefined || model === undefined) {
    return false
  }
  if (!attachments.imageLimits?.mediaTypes?.some((mt) => IMAGE_MEDIA_TYPES.includes(mt))) {
    return false
  }
  try {
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
    const info = await Promise.race([
      llm.resolveModelInfo(provider, model, signal),
      new Promise((_, reject) => setTimeout(() => reject(new Error('image capability check timed out')), timeoutMs)),
    ])
    return info?.inputModalities?.includes('image') === true
  } catch {
    return false
  }
}

/**
 * Verify that the exact pinned route supports image input.
 * @param {any} ctx
 * @param {{ provider?: string, model?: string } | undefined} route
 * @param {AbortSignal} [signal]
 */
async function assertImageRoute(ctx, route, signal) {
  const provider = route?.provider
  const model = route?.model
  const llm = ctx.get?.('llm')
  if (provider === undefined || model === undefined || llm === undefined) {
    throw new AcpContentError('the current model route could not be resolved for image input', 'invalid')
  }
  let info
  try {
    info = await llm.resolveModelInfo(provider, model, signal)
  } catch (error) {
    throw new AcpContentError('the current model route could not be verified for image input', 'internal', { cause: error })
  }
  if (!info.inputModalities?.includes('image')) {
    throw new AcpContentError(`model "${model}" does not declare image input`, 'invalid')
  }
}

/**
 * Admit one ACP `session/prompt` content block array into durable DSH user content.
 * Supports `text`, `resource_link`, `resource` (embeddedContext), and `image`.
 *
 * @param {any} ctx
 * @param {{ provider?: string, model?: string } | undefined} route
 * @param {Array<any>} prompt
 * @param {boolean} imageEnabled
 * @param {AbortSignal} signal
 * @param {{ isImageAdmissionError?: (err: unknown) => boolean }} [helpers]
 * @returns {Promise<Array<any>>}
 */
export async function admitAcpPrompt(ctx, route, prompt, imageEnabled, signal, helpers = {}) {
  if (!Array.isArray(prompt) || prompt.length === 0) {
    throw new AcpContentError('empty prompt', 'invalid')
  }

  /** @type {Array<{ data: Buffer, mediaType: string }>} */
  const images = []
  /** @type {Array<{ kind: 'text', text: string } | { kind: 'image', index: number }>} */
  const staged = []

  for (const block of prompt) {
    switch (block?.type) {
      case 'text':
        staged.push({ kind: 'text', text: String(block.text ?? '') })
        break

      case 'resource_link':
        staged.push({ kind: 'text', text: formatResourceLink(block) })
        break

      case 'resource': {
        const res = block.resource
        if (!res || typeof res !== 'object') {
          throw new AcpContentError('invalid embedded resource block', 'invalid')
        }
        if (typeof res.text === 'string') {
          staged.push({ kind: 'text', text: formatEmbeddedTextResource(res) })
        } else if (typeof res.blob === 'string') {
          const rasterType = imageMediaType(res.mimeType)
          if (rasterType !== undefined && imageEnabled) {
            const idx = images.length
            images.push(decodeImage({ mimeType: rasterType, data: res.blob }))
            staged.push({ kind: 'image', index: idx })
          } else {
            staged.push({ kind: 'text', text: formatEmbeddedBlobReference(res) })
          }
        } else {
          throw new AcpContentError('embedded resource must contain text or blob', 'invalid')
        }
        break
      }

      case 'image': {
        if (!imageEnabled) {
          throw new AcpContentError('inline image prompts were not advertised by this connection', 'invalid')
        }
        const idx = images.length
        images.push(decodeImage(block))
        staged.push({ kind: 'image', index: idx })
        break
      }

      case 'audio':
        throw new AcpContentError('audio prompt content is not supported', 'invalid')

      default:
        throw new AcpContentError(`unsupported ACP prompt content: ${String(block?.type)}`, 'invalid')
    }
  }

  /** @type {Array<any>} */
  let refs = []
  if (images.length > 0) {
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) {
      throw new AcpContentError('no attachment store is mounted', 'invalid')
    }
    await assertImageRoute(ctx, route, signal)
    signal?.throwIfAborted?.()
    try {
      refs = await attachments.saveImages(images)
    } catch (error) {
      if (helpers.isImageAdmissionError?.(error)) {
        throw new AcpContentError(error.message, 'invalid', { cause: error })
      }
      throw new AcpContentError('unable to persist the prompt image batch', 'internal', { cause: error })
    }
    signal?.throwIfAborted?.()
  }

  const content = []
  let pendingText = ''
  const flushText = () => {
    if (pendingText.length === 0) return
    content.push({ type: 'text', text: pendingText })
    pendingText = ''
  }

  for (const item of staged) {
    if (item.kind === 'text') {
      pendingText += item.text
    } else {
      flushText()
      content.push({ type: 'image', attachment: refs[item.index] })
    }
  }
  flushText()

  const hasVisibleContent = content.some(
    (block) => block.type === 'image' || (block.type === 'text' && block.text.trim().length > 0),
  )
  if (!hasVisibleContent) {
    throw new AcpContentError('empty prompt', 'invalid')
  }
  return content
}

/**
 * Check if an ACP prompt is a plain single-line slash command candidate (no images/resources).
 * @param {Array<any>} prompt
 * @returns {string | undefined} trimmed slash-command line, or undefined.
 */
export function extractPlainSlashCommandLine(prompt) {
  if (!Array.isArray(prompt) || prompt.length === 0) return undefined
  if (!prompt.every((block) => block?.type === 'text')) return undefined
  const combined = prompt.map((block) => block.text ?? '').join('').trim()
  if (!combined.startsWith('/') || combined.includes('\n')) return undefined
  return combined
}

/**
 * Translate one durable DSH content block (text or image attachment) into an ACP ContentBlock.
 * @param {any} ctx
 * @param {any} block
 * @param {{ strictImages?: boolean }} [options]
 * @returns {Promise<any | undefined>}
 */
export async function dshBlockToAcp(ctx, block, options = {}) {
  const { strictImages = true } = options
  if (!block || typeof block !== 'object') return undefined
  if (block.type === 'text') {
    return block.text && block.text.length > 0 ? { type: 'text', text: block.text } : undefined
  }
  if (block.type !== 'image') return undefined

  const attachments = ctx.get?.('attachments')
  if (attachments === undefined) {
    if (!strictImages) return undefined
    throw new AcpContentError('cannot deliver image: no attachment store is mounted', 'internal')
  }
  try {
    const stored = await attachments.readImage(block.attachment)
    return {
      type: 'image',
      data: Buffer.from(stored.data).toString('base64'),
      mimeType: stored.ref.mediaType,
    }
  } catch (error) {
    if (!strictImages) return undefined
    throw new AcpContentError('cannot deliver image: the attachment is unavailable or corrupt', 'internal', {
      cause: error,
    })
  }
}
