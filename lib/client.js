/* global window */
/**
 * Browser-side settings card for `dsh-acp-idea` rendered inside DSH Desktop's
 * Plugin Manager page (`Plugins -> IDEA ACP Bridge`) via the `plugins.bundle.config` slot.
 *
 * Reads and mutates the live `.volatile()` Config fields (`maskDshTools`, `extraDenyTools`, `autoCreateWorkspace`)
 * through DSH's official `configForms` client service — changes persist to the active
 * profile's `cordis.patch.yml` and apply hot without restarting Desktop.
 *
 * Zero build step required: uses DSH's `window.__ModuleLoader__` + `react` directly.
 *
 * @module dsh-acp-idea/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-acp-idea',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const { useState, useEffect, useCallback } = React
    const h = React.createElement

    const BUNDLE_NAME = 'dsh-acp-idea'
    const DEFAULT_ROW_ID = 'acp-idea'
    const LOCALE_NS = 'acp-idea'

    const DICT = {
      zh: {
        sectionTitle: 'IDEA MCP 工具策略',
        sectionDesc:
          '控制 IDEA 会话中是否屏蔽与 IntelliJ IDEA 内置 MCP（jetbrains_air_ide）功能重叠的 DSH 本地工具。仅在 IDEA MCP 确认就绪时生效，未连接时自动回退保留 DSH 工具；不影响 DSH Desktop 自身会话。',
        modeLabel: '屏蔽与 IDEA 重叠的 DSH 工具（maskDshTools）',
        'mode.off.title': '关闭（默认）',
        'mode.off.desc': '保留全部 DSH 内置工具，同时自动注入 IDEA MCP 提示词。',
        'mode.file-io.title': '屏蔽文件读写（推荐加密环境）',
        'mode.file-io.desc':
          'IDEA MCP 就绪时屏蔽 read / edit / write / apply_patch，让文件读写直走白名单内的 IDEA VFS；保留 glob、grep 与 pwsh/bash。',
        'mode.file-and-search.title': '屏蔽文件读写与搜索',
        'mode.file-and-search.desc':
          '在「屏蔽文件读写」基础上额外屏蔽 glob / grep，让文件检索也走 IDEA 索引；保留 pwsh/bash。',
        extraLabel: '额外屏蔽工具（可选，英文逗号分隔）',
        extraPlaceholder: '例如：read_image（自动忽略保留项 run_code）',
        extraHint: '仅在上面选择「屏蔽文件读写」或「屏蔽文件读写与搜索」时生效。',
        save: '保存',
        saving: '保存中…',
        saved: '已保存，下一轮 IDEA 对话立即生效',
        readOnly: '当前配置为只读，无法保存修改。',
        unavailable: '插件配置表单尚未就绪，请确认插件已启用（首次升级后需重启一次 DSH Desktop）。',
        saveFailed: '保存失败，请重试或检查 cordis.patch.yml。',
        ideaTip:
          '提示（IDEA 2026.3+）：在 IDEA 的 Settings → Tools → MCP Server → Exposed Tools 中将 read_file、apply_patch、create_new_file 设为 Enabled 可直接暴露结构化 Schema；保持默认 Router-only 模式时，本插件也会自动注入 execute_tool 子命令速查表。',
        workspaceTitle: '自动创建工作区',
        workspaceDesc:
          '当 IDEA 项目目录尚未对应 DSH 工作区时，自动根据项目目录创建工作区并将新会话归入其中；关闭时未匹配工作区的会话会显示在「未分组」中。',
      },
      en: {
        sectionTitle: 'IDEA MCP Tool Policy',
        sectionDesc:
          'Choose whether to mask DSH local tools that overlap with IntelliJ IDEA built-in MCP (`jetbrains_air_ide`) inside IDEA sessions. Automatically fails open when IDEA MCP is unavailable, and never affects DSH Desktop sessions.',
        modeLabel: 'Mask overlapping DSH tools (maskDshTools)',
        'mode.off.title': 'Off (Default)',
        'mode.off.desc': 'Keep all DSH built-in tools while injecting adaptive IDEA MCP hints.',
        'mode.file-io.title': 'File I/O (Recommended for encrypted workspaces)',
        'mode.file-io.desc':
          'When IDEA MCP is active, mask read / edit / write / apply_patch so file operations run via IntelliJ IDEA VFS; keeps glob, grep, and pwsh/bash.',
        'mode.file-and-search.title': 'File I/O & Search',
        'mode.file-and-search.desc':
          'Also mask glob / grep so file discovery and search run through IDEA indexes; keeps pwsh/bash.',
        extraLabel: 'Extra denied DSH tools (optional, comma-separated)',
        extraPlaceholder: 'e.g. read_image (reserved run_code is ignored)',
        extraHint: 'Only applied when maskDshTools is set to File I/O or File I/O & Search.',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved — takes effect on the next IDEA turn',
        readOnly: 'Configuration is read-only in this deployment.',
        unavailable:
          'Settings form is not ready yet. Ensure the plugin is enabled (restart DSH Desktop once after upgrading).',
        saveFailed: 'Failed to save changes. Please retry or check cordis.patch.yml.',
        ideaTip:
          'Tip (IDEA 2026.3+): Setting read_file, apply_patch, and create_new_file to Enabled in IDEA Settings -> Tools -> MCP Server -> Exposed Tools exposes structured JSON schemas directly; default Router-only mode is also handled automatically via execute_tool.',
        workspaceTitle: 'Auto-create Workspace',
        workspaceDesc:
          'Automatically create a DSH Workspace for the IDEA project directory when none exists yet so sessions group under the project instead of Ungrouped.',
      },
    }

    const COLORS = Object.freeze({
      surface: 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-3, rgba(128,128,128,0.06)))',
      surfaceSelected: 'var(--dsw-alias-bg-layer-3, rgba(77,107,254,0.10))',
      field: 'var(--dsw-alias-bg-layer-1, transparent)',
      border: 'var(--dsw-alias-border-l2, rgba(128,128,128,0.24))',
      accent: 'var(--dsw-alias-brand-primary, #4d6bfe)',
      accentText: 'var(--dsw-alias-label-inverse, #ffffff)',
      text: 'var(--dsw-alias-label-primary, inherit)',
      dim: 'var(--dsw-alias-label-secondary, rgba(128,128,128,0.85))',
      dimmer: 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.65))',
      danger: 'var(--dsw-alias-state-error, #e5484d)',
      success: 'var(--dsw-alias-state-success, #30a46c)',
    })

    const MODE_OPTIONS = ['off', 'file-io', 'file-and-search']

    let clientCtx = null
    let localeSvc = null

    function normalizeMode(value) {
      if (value === 'file-io' || value === 'file-and-search' || value === 'off') return value
      return 'off'
    }

    function normalizeExtraList(value) {
      if (Array.isArray(value)) {
        return value.filter((x) => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
      }
      return []
    }

    function parseExtraInput(text) {
      if (typeof text !== 'string' || text.trim().length === 0) return []
      const seen = new Set()
      const list = []
      for (const part of text.split(',')) {
        const trimmed = part.trim()
        if (!trimmed || trimmed === 'run_code' || seen.has(trimmed)) continue
        seen.add(trimmed)
        list.push(trimmed)
      }
      return list
    }

    function resolveConfigForm() {
      try {
        const forms = clientCtx && typeof clientCtx.get === 'function' ? clientCtx.get('configForms') : null
        if (!forms || typeof forms.get !== 'function') return null

        const candidates = [DEFAULT_ROW_ID, BUNDLE_NAME]
        let chosen = DEFAULT_ROW_ID
        try {
          const mirror = typeof forms.describe === 'function' ? forms.describe() : null
          const snap = mirror && typeof mirror.getSnapshot === 'function' ? mirror.getSnapshot() : null
          const namespaces = snap && snap.view && Array.isArray(snap.view.namespaces) ? snap.view.namespaces : null
          if (namespaces) {
            const match = candidates.find((c) => namespaces.some((entry) => entry && entry.ns === c))
            if (match) chosen = match
          }
        } catch (_) {
          // fall back to DEFAULT_ROW_ID
        }

        const form = forms.get(chosen)
        return form && typeof form.getSnapshot === 'function' ? form : null
      } catch (_) {
        return null
      }
    }

    function useTranslator() {
      const [, setTick] = useState(0)
      useEffect(() => {
        if (!localeSvc || typeof localeSvc.subscribe !== 'function') return undefined
        try {
          return localeSvc.subscribe(() => setTick((n) => n + 1))
        } catch (_) {
          return undefined
        }
      }, [])

      return useCallback((key) => {
        try {
          if (localeSvc && typeof localeSvc.bind === 'function') {
            const bound = localeSvc.bind(LOCALE_NS)
            const text = bound(key)
            if (typeof text === 'string' && text.length > 0 && text !== key) return text
          }
        } catch (_) {
          // fallback below
        }
        const lang = (() => {
          try {
            const snap = localeSvc && typeof localeSvc.getSnapshot === 'function' ? localeSvc.getSnapshot() : null
            return snap && typeof snap.language === 'string' ? snap.language : 'zh'
          } catch (_) {
            return 'zh'
          }
        })()
        const table = lang.toLowerCase().startsWith('zh') ? DICT.zh : DICT.en
        return table[key] || DICT.en[key] || key
      }, [])
    }

    function AcpIdeaSettingsSection() {
      const t = useTranslator()
      const [status, setStatus] = useState('loading')
      const [writable, setWritable] = useState(true)
      const [mode, setMode] = useState('off')
      const [extraText, setExtraText] = useState('')
      const [savedExtraText, setSavedExtraText] = useState('')
      const [autoCreateWorkspace, setAutoCreateWorkspace] = useState(false)
      const [saving, setSaving] = useState(false)
      const [notice, setNotice] = useState(null)
      const [error, setError] = useState(null)

      const syncFromSnapshot = useCallback((snap) => {
        if (!snap) {
          setStatus('unavailable')
          return
        }
        setStatus(snap.status || 'unavailable')
        setWritable(snap.writable !== false)
        if (snap.status === 'ready' && snap.value && typeof snap.value === 'object') {
          setMode(normalizeMode(snap.value.maskDshTools))
          const joined = normalizeExtraList(snap.value.extraDenyTools).join(', ')
          setExtraText(joined)
          setSavedExtraText(joined)
          setAutoCreateWorkspace(snap.value.autoCreateWorkspace === true)
        }
      }, [])

      useEffect(() => {
        const form = resolveConfigForm()
        if (!form) {
          setStatus('unavailable')
          return undefined
        }
        syncFromSnapshot(form.getSnapshot())
        if (typeof form.subscribe === 'function') {
          try {
            return form.subscribe(() => syncFromSnapshot(form.getSnapshot()))
          } catch (_) {
            return undefined
          }
        }
        return undefined
      }, [syncFromSnapshot])

      const writeField = useCallback(
        (key, value) => {
          const form = resolveConfigForm()
          if (!form || typeof form.set !== 'function') {
            setError(t('unavailable'))
            return
          }
          setSaving(true)
          setError(null)
          setNotice(null)
          Promise.resolve()
            .then(() => form.set(key, value))
            .then((ok) => {
              setSaving(false)
              if (ok === false) {
                setError(t('saveFailed'))
                syncFromSnapshot(form.getSnapshot())
              } else {
                setNotice(t('saved'))
                syncFromSnapshot(form.getSnapshot())
              }
            })
            .catch(() => {
              setSaving(false)
              setError(t('saveFailed'))
              syncFromSnapshot(form.getSnapshot())
            })
        },
        [syncFromSnapshot, t],
      )

      const onSelectMode = useCallback(
        (nextMode) => {
          if (saving || !writable || nextMode === mode) return
          setMode(nextMode)
          writeField('maskDshTools', nextMode)
        },
        [mode, saving, writable, writeField],
      )

      const onSaveExtra = useCallback(() => {
        if (saving || !writable) return
        const parsed = parseExtraInput(extraText)
        setExtraText(parsed.join(', '))
        writeField('extraDenyTools', parsed)
      }, [extraText, saving, writable, writeField])

      const onToggleAutoCreateWorkspace = useCallback(() => {
        if (saving || !writable) return
        const next = !autoCreateWorkspace
        setAutoCreateWorkspace(next)
        writeField('autoCreateWorkspace', next)
      }, [autoCreateWorkspace, saving, writable, writeField])

      const extraDirty = extraText.trim() !== savedExtraText.trim()
      const controlsDisabled = saving || !writable || status !== 'ready'

      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '14px',
            padding: '16px',
            borderRadius: '10px',
            border: `1px solid ${COLORS.border}`,
            background: COLORS.surface,
            color: COLORS.text,
          },
        },
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('div', { style: { fontSize: '14px', fontWeight: 600 } }, t('sectionTitle')),
          h('div', { style: { fontSize: '12px', lineHeight: 1.5, color: COLORS.dim } }, t('sectionDesc')),
        ),
        status === 'unavailable'
          ? h('div', { style: { fontSize: '12px', color: COLORS.dim } }, t('unavailable'))
          : null,
        status === 'ready' && !writable
          ? h('div', { style: { fontSize: '12px', color: COLORS.dim } }, t('readOnly'))
          : null,
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          h('div', { style: { fontSize: '12px', fontWeight: 600, color: COLORS.text } }, t('modeLabel')),
          h(
            'div',
            {
              role: 'radiogroup',
              'aria-label': t('modeLabel'),
              style: { display: 'flex', flexDirection: 'column', gap: '8px' },
            },
            ...MODE_OPTIONS.map((opt) => {
              const selected = mode === opt
              return h(
                'button',
                {
                  key: opt,
                  type: 'button',
                  role: 'radio',
                  'aria-checked': selected,
                  disabled: controlsDisabled,
                  onClick: () => onSelectMode(opt),
                  style: {
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '10px',
                    width: '100%',
                    textAlign: 'left',
                    padding: '10px 12px',
                    borderRadius: '8px',
                    cursor: controlsDisabled ? 'not-allowed' : 'pointer',
                    border: `1px solid ${selected ? COLORS.accent : COLORS.border}`,
                    background: selected ? COLORS.surfaceSelected : COLORS.field,
                    color: COLORS.text,
                    opacity: controlsDisabled ? 0.6 : 1,
                    transition: 'border-color 120ms ease, background 120ms ease',
                  },
                },
                h('span', {
                  style: {
                    width: '14px',
                    height: '14px',
                    marginTop: '2px',
                    borderRadius: '50%',
                    flexShrink: 0,
                    boxSizing: 'border-box',
                    border: selected ? `4px solid ${COLORS.accent}` : `1.5px solid ${COLORS.dim}`,
                    background: 'transparent',
                  },
                }),
                h(
                  'span',
                  { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                  h(
                    'span',
                    { style: { fontSize: '13px', fontWeight: 600, color: COLORS.text } },
                    t(`mode.${opt}.title`),
                  ),
                  h(
                    'span',
                    { style: { fontSize: '12px', lineHeight: 1.45, color: COLORS.dim } },
                    t(`mode.${opt}.desc`),
                  ),
                ),
              )
            }),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h(
            'label',
            {
              htmlFor: 'acp-idea-extra-deny-tools',
              style: { fontSize: '12px', fontWeight: 600, color: COLORS.text },
            },
            t('extraLabel'),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            h('input', {
              id: 'acp-idea-extra-deny-tools',
              type: 'text',
              value: extraText,
              placeholder: t('extraPlaceholder'),
              disabled: controlsDisabled || mode === 'off',
              onChange: (e) => {
                setExtraText(e.target.value)
                setNotice(null)
              },
              style: {
                flex: 1,
                padding: '7px 10px',
                fontSize: '12px',
                borderRadius: '6px',
                border: `1px solid ${COLORS.border}`,
                background: COLORS.field,
                color: COLORS.text,
                outline: 'none',
              },
            }),
            h(
              'button',
              {
                type: 'button',
                disabled: controlsDisabled || mode === 'off' || !extraDirty,
                onClick: onSaveExtra,
                style: {
                  padding: '7px 12px',
                  fontSize: '12px',
                  fontWeight: 500,
                  borderRadius: '6px',
                  border: `1px solid ${COLORS.border}`,
                  background: extraDirty && !controlsDisabled && mode !== 'off' ? COLORS.accent : COLORS.field,
                  color: extraDirty && !controlsDisabled && mode !== 'off' ? COLORS.accentText : COLORS.dim,
                  cursor: controlsDisabled || mode === 'off' || !extraDirty ? 'not-allowed' : 'pointer',
                  opacity: controlsDisabled || mode === 'off' || !extraDirty ? 0.6 : 1,
                },
              },
              saving ? t('saving') : t('save'),
            ),
          ),
          h('div', { style: { fontSize: '11px', color: COLORS.dimmer } }, t('extraHint')),
        ),
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              paddingTop: '12px',
              borderTop: `1px solid ${COLORS.border}`,
            },
          },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
            h(
              'div',
              { style: { fontSize: '13px', fontWeight: 600, color: COLORS.text } },
              t('workspaceTitle'),
            ),
            h(
              'div',
              { style: { fontSize: '12px', lineHeight: 1.45, color: COLORS.dim } },
              t('workspaceDesc'),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              role: 'switch',
              'aria-checked': autoCreateWorkspace,
              'aria-label': t('workspaceTitle'),
              disabled: controlsDisabled,
              onClick: onToggleAutoCreateWorkspace,
              style: {
                position: 'relative',
                width: '36px',
                height: '20px',
                padding: 0,
                borderRadius: '999px',
                border: `1px solid ${autoCreateWorkspace ? COLORS.accent : COLORS.border}`,
                background: autoCreateWorkspace ? COLORS.accent : COLORS.field,
                cursor: controlsDisabled ? 'not-allowed' : 'pointer',
                opacity: controlsDisabled ? 0.6 : 1,
                flexShrink: 0,
                transition: 'background 120ms ease, border-color 120ms ease',
              },
            },
            h('span', {
              style: {
                position: 'absolute',
                top: '2px',
                left: autoCreateWorkspace ? '18px' : '2px',
                width: '14px',
                height: '14px',
                borderRadius: '50%',
                background: autoCreateWorkspace ? COLORS.accentText : COLORS.dim,
                transition: 'left 120ms ease, background 120ms ease',
              },
            }),
          ),
        ),
        error
          ? h('div', { role: 'alert', style: { fontSize: '12px', color: COLORS.danger } }, error)
          : notice
            ? h('div', { role: 'status', style: { fontSize: '12px', color: COLORS.success } }, notice)
            : null,
        h(
          'div',
          {
            style: {
              fontSize: '11px',
              lineHeight: 1.5,
              color: COLORS.dimmer,
              paddingTop: '6px',
              borderTop: `1px solid ${COLORS.border}`,
            },
          },
          t('ideaTip'),
        ),
      )
    }

    const name = 'acp-idea-client'
    const inject = ['slots', 'locale']

    function apply(ctx) {
      clientCtx = ctx
      const locale = ctx.get('locale')
      if (locale && typeof locale.register === 'function') {
        localeSvc = locale
        ctx.effect(() => locale.register(LOCALE_NS, { zh: DICT.zh, en: DICT.en }), 'acp-idea: locale dictionaries')
      }

      ctx.slots.inject('plugins.bundle.config', () =>
        ctx.slots.register(
          {
            name: 'plugins.bundle.config',
            key: BUNDLE_NAME,
            locale: LOCALE_NS,
          },
          AcpIdeaSettingsSection,
        ),
      )
    }

    module.exports = { name, inject, apply }
    return module.exports
  },
})
