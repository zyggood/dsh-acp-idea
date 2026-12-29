/**
 * Single source of truth for the `dsh-acp-idea` package version.
 *
 * @module dsh-acp-idea/lib/version
 */

import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/** Package version string read directly from `package.json`. */
export const PACKAGE_VERSION = pkg.version
