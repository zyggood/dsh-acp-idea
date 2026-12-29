/**
 * Barrel module re-exporting DSH runtime dependency resolution, Desktop/CLI
 * discovery, and standalone Agent Presets overlay helpers.
 *
 * @module dsh-acp-idea/lib/dsh-runtime
 */

export {
  MIN_NODE_MAJOR,
  findDesktopDshRuntime,
  findDshBinPath,
  findDshPackageJson,
  importDshModule,
  loadDshDeps,
  loadDshDepsSync,
  requireDshModuleSync,
  resolveCoInstalledDshPackageJson,
} from './runtime-deps.js'

export {
  DEFAULT_SHUTDOWN_GRACE_MS,
  DEFAULT_UPDATE_WAIT_MS,
  collectNodeCandidates,
  detectDesktopUpdateInProgress,
  evaluateStandaloneFallbackPolicy,
  parseInstallerVersion,
  parseNodeMajor,
  probeNodeMajor,
  readDesktopDefaultModel,
  readInstalledDesktopVersion,
  resolveNodeBinary,
  selectStandaloneRuntime,
} from './runtime-discovery.js'

export {
  HOST_TOOL_IDS_FOR_PRESETS,
  buildPresetOverlayYaml,
  findDshWebAppPresetPatches,
  resolvePresetsEnvOptions,
  shouldApplyPresetOverlay,
} from './runtime-presets.js'
