/**
 * Validate `dsh-acp-idea`'s bundle display resources the way DSH Plugin Manager reads them:
 * - `icon.svg` must be a safe, self-contained 36x36 SVG under 256 KiB
 * - `locale/en.json` and `locale/zh.json` must declare valid `meta.title`, `meta.description`, and `meta.detail`
 * - Localized detail docs and READMEs must exist and cross-link cleanly
 * - `package.json` `files` must declare every shipped runtime/display asset
 */

import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')

const iconPath = join(root, 'icon.svg')
const iconBytes = statSync(iconPath).size
const iconText = readFileSync(iconPath, 'utf8')
if (!iconText.trimStart().startsWith('<svg')) throw new Error('icon.svg is not an SVG document')
if (!iconText.includes('viewBox="0 0 36 36"')) throw new Error('icon.svg is not on the 36x36 grid')
if (iconBytes > 256 * 1024) throw new Error(`icon.svg exceeds 256 KiB (${iconBytes})`)
if (/<script|<style|<image|<foreignObject|on\w+=/.test(iconText)) {
  throw new Error('icon.svg carries a script, style, image, foreignObject, or event handler')
}
console.log(`ok - icon.svg decodes as self-contained 36x36 geometry (${iconBytes} bytes)`)

const localizedDetail = new Map([
  ['en', 'docs/DETAIL.md'],
  ['zh', 'docs/DETAIL.zh-CN.md'],
])
for (const [lang, expectedDetail] of localizedDetail) {
  const path = join(root, 'locale', `${lang}.json`)
  const locale = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof locale.meta?.title !== 'string' || locale.meta.title.length === 0) {
    throw new Error(`locale/${lang}.json has no meta.title`)
  }
  if (typeof locale.meta?.description !== 'string' || locale.meta.description.length === 0) {
    throw new Error(`locale/${lang}.json has no meta.description`)
  }
  if (locale.meta.detail !== expectedDetail) {
    throw new Error(`locale/${lang}.json points at ${locale.meta.detail}, expected ${expectedDetail}`)
  }
  const detailBytes = statSync(join(root, locale.meta.detail)).size
  if (detailBytes > 1024 * 1024) throw new Error(`${locale.meta.detail} exceeds 1 MiB`)
  console.log(`ok - locale/${lang}.json: "${locale.meta.title}" -> ${locale.meta.detail} (${detailBytes} bytes)`)
}

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
for (const required of ['index.js', 'lib', 'bin', 'cordis.patch.yml', 'locale/*.json', 'docs', 'icon.svg', 'README.md', 'README.zh-CN.md', 'LICENSE']) {
  if (!manifest.files.includes(required)) throw new Error(`package.json files is missing ${required}`)
}

for (const declared of [
  'index.js',
  'lib/client.js',
  'cordis.patch.yml',
  'locale/en.json',
  'locale/zh.json',
  'docs/DETAIL.md',
  'docs/DETAIL.zh-CN.md',
  'icon.svg',
  'README.md',
  'README.zh-CN.md',
  'LICENSE',
]) {
  statSync(join(root, declared))
}

const crossLinks = {
  'docs/DETAIL.md': 'DETAIL.zh-CN.md',
  'docs/DETAIL.zh-CN.md': 'DETAIL.md',
  'README.md': 'README.zh-CN.md',
  'README.zh-CN.md': 'README.md',
}
for (const [page, target] of Object.entries(crossLinks)) {
  const text = readFileSync(join(root, page), 'utf8')
  if (!text.includes(`](${target})`)) {
    throw new Error(`${page} does not cross-link to ${target}`)
  }
}

console.log('ok - manifest files, LICENSE, and zh/en docs cross-links verified')
