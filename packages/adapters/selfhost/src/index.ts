export type { LlmConfig, SandboxLimits, SelfhostConfig } from './config.js';

export {
  createDatabaseRuntime,
  createPgliteDatabaseRuntime,
  DEFAULT_MIGRATIONS_DIR,
  loadMigrationFiles,
  type DatabaseRuntime,
  type DatabaseRuntimeKind,
  type DatabaseRuntimeOptions,
  type DatabaseRuntimeTarget,
  type MigrationFile,
  type MigrationResult,
  type PgliteRuntimeOptions,
  type SelfhostDatabase,
} from './db.js';

export {
  createLocalStorage,
  storageUriFor,
  workspaceObjectKey,
  WORKSPACE_KEY_PREFIX,
  type LocalStorage,
} from './storage.js';

export {
  createSelfhostRepository,
  type SelfhostRepository,
  type SelfhostRepositoryOptions,
} from './repository.js';

export { createSelfhostEventBus, type SelfhostEventBus } from './event-bus.js';

export {
  createSelfhostBuildJobStore,
  type SelfhostBuildJobStore,
  type SelfhostBuildJobStoreOptions,
} from './build-job-store.js';

export {
  createSelfhostBuildEventBus,
  phaseForEvent,
  type SelfhostBuildEventBus,
  type SelfhostBuildEventBusOptions,
} from './build-event-bus.js';

export {
  createSelfhostStepEditTaskStore,
  type SelfhostStepEditTaskStore,
  type SelfhostStepEditTaskStoreOptions,
} from './step-edit-store.js';

export {
  createSelfhostStepEditEventBus,
  type SelfhostStepEditEventBus,
  type SelfhostStepEditEventBusOptions,
} from './step-edit-event-bus.js';

export {
  createSelfhostLlmGateway,
  type SandboxProxyTokenClaims,
  type SelfhostLlmGateway,
  type SelfhostLlmGatewayOptions,
} from './llm-gateway.js';

export {
  ModelUnavailableAtRuntimeError,
  isModelUnavailableAtRuntimeError,
  modelUnavailableAtRuntimePayload,
  type ModelUnavailableAtRuntimeInfo,
} from './model-runtime-error.js';

export {
  CatalogError,
  ENV_IMAGE_MODEL_ID,
  ENV_LLM_MODEL_ID,
  ENV_PROVIDER_ID,
  capabilitiesOf,
  createEnvModelCatalog,
  createSelfhostModelCatalog,
  type CatalogEnv,
  type CatalogErrorCode,
  type SelfhostModelCatalog,
  type SelfhostModelCatalogOptions,
} from './catalog.js';

export {
  MODEL_LIST_TIMEOUT_MS,
  ModelTransportError,
  aspectRatioForSize,
  buildLanguageModel,
  clearModelTransportLatches,
  createModelTransport,
  isTransportParamLatched,
  modelCallSettings,
  toModelMessages,
  toPrompt,
  toToolSet,
  upstreamErrorInfo,
  type ModelCallSettings,
  type ModelTransport,
  type ModelTransportDeps,
  type ModelTransportErrorCode,
  type ProbeModelList,
  type StreamRequest,
  type TransportFrame,
  type TransportSecret,
} from './model-transport.js';

export {
  VISION_PROBE_TIMEOUT_MS,
  probeVision,
  visionStateForProbeError,
  type VisionProbeOutcome,
} from './vision-probe.js';

export { createSelfhostAuth, type OperatorCredential, type SelfhostAuthOptions } from './auth.js';

export { createPassthroughMetering } from './metering.js';

export {
  SANDBOX_SIGNATURE_HEADER,
  composeJobPrompt,
  collectWorkspaceArtifacts,
  prepareWorkspace,
  assertWorkspaceSubrootsSafe,
  scrubHostPaths,
  parseContainerOutput,
  type SandboxContainerOutput,
  type SandboxJobCallbackBody,
  type SelfhostSandbox,
  type WorkspaceMaterializeOptions,
} from './sandbox-shared.js';

export {
  isSafeSelfTestScriptPath,
  selftestEntrypointSource,
  parseSelfTestOutput,
  copyReplayInput,
  SELFTEST_ENTRYPOINT_SOURCE,
  type SkillSelfTestCheck,
  type SkillSelfTestRequest,
  type SkillSelfTestResult,
  type SkillSelfTestRunner,
} from './skill-selftest-shared.js';

export {
  createLocalProcessSandbox,
  type LocalProcessSandbox,
  type LocalProcessSandboxOptions,
} from './local-sandbox.js';

export {
  createLocalSkillSelfTest,
  type LocalSkillSelfTest,
  type LocalSkillSelfTestOptions,
} from './local-skill-selftest.js';

export {
  ProcessRegistry,
  getSharedProcessRegistry,
  killProcessTree,
  removeDirWithRetry,
  removeSecretsSafely,
  captureJobDirIdentity,
  verifyJobDirIdentity,
  parseEtimeToMs,
  writeAtomicFileNoFollow,
  readProcessStartMs,
  isContainedRelativePath,
  resolveNodeEnv,
  isProcessAlive,
  readProcessCommand,
  identityMatches,
  nonceArg,
  LOCAL_NONCE_ARG,
  type ActiveProcessRecord,
  type KillProcessTreeOptions,
  type RemoveDirOptions,
  type ResolveNodeEnvOptions,
  type ProcessRegistryOptions,
  type ReconcileSummary,
  type JobDirIdentity,
} from './local-process-tree.js';

export { deriveSecret, equalText, hmacSha256Base64Url, hmacSha256Hex } from './signing.js';

export { decryptSecret, encryptSecret } from './credential-crypto.js';

export {
  DEFAULT_SECRET_KEY_FILENAME,
  GENERATED_SECRET_KEY_BYTES,
  importSecretKey,
  loadOrCreateSecretKey,
  readSecretKey,
  resolveSecretKeyPath,
  validateRootSecret,
  type LoadRootSecretOptions,
  type RootSecretLocationOptions,
  type RootSecretResult,
} from './secret-key-store.js';

export { decryptWithOptions, encryptWithOptions, type SecretCryptoOptions } from './credential-crypto.js';

export {
  DEFAULT_BROWSER_PROFILE_TTL_DAYS,
  createSelfhostBrowserProfileStore,
  type SelfhostBrowserProfileStore,
  type SelfhostBrowserProfileStoreOptions,
} from './browser-profile-store.js';

export {
  SecretVersionConflictError,
  createSelfhostSecretVault,
  type SelfhostSecretVault,
  type SelfhostSecretVaultOptions,
} from './secret-vault.js';

export {
  clearRunSecrets,
  knownRunSecrets,
  registerRunSecret,
  registerRunSecrets,
  scrubAnyRunText,
  scrubRunText,
  scrubRunValue,
} from './secret-registry.js';

export {
  createSelfhostLocalAccessGrantStore,
  type SelfhostLocalAccessGrantStore,
  type SelfhostLocalAccessGrantStoreOptions,
} from './local-access-grant-store.js';

export {
  createSelfhostBrowserProvider,
  type SelfhostBrowserProvider,
  type SelfhostBrowserProviderOptions,
  type SelfhostEgressRelayOptions,
  type SessionEgress,
} from './browser-provider.js';

export {
  routingForSession,
  type EgressMode,
  type EgressPolicySnapshot,
  type EgressSessionPolicy,
} from './egress-protocol.js';

export {
  egressTierFor,
  egressWithinDomainScope,
  guardEgressTarget,
  isMetadataLinkLocal,
  localHostResolvesToMetadata,
  resolveAndCheckHost,
  type EgressAddressRecord,
  type EgressAllowed,
  type EgressDenied,
  type EgressGuardParams,
  type EgressGuardVerdict,
  type EgressHostCheck,
  type EgressResolver,
  type EgressTier,
} from './egress-guard.js';

export {
  createLiveViewBridge,
  createLiveViewTicketAuthority,
  liveViewHeaders,
  renderLiveViewHtml,
  renderLiveViewResponse,
  type LiveViewBridge,
  type LiveViewFrameSink,
  type LiveViewTicketAuthority,
  type LiveViewTicketClaims,
} from './browser-live-view.js';

export {
  createBrowserMcpGateway,
  DEFAULT_BROWSER_CRASH_FAIL_THRESHOLD,
  DEFAULT_CAPTURE_STEP_SHOT_TIMEOUT_MS,
  isBrowserCrashError,
  resolveBrowserCrashFailThreshold,
  type BrowserMcpGateway,
  type BrowserMcpGatewayOptions,
  type BrowserMcpTokenClaims,
  type IssueBrowserMcpTokenParams,
} from './browser-mcp-gateway.js';

export {
  createCredentialResolver,
  type CredentialEnvDefaults,
  type CredentialResolver,
  type ResolvedModel,
} from './credentials.js';

export {
  createSelfhostAuditStore,
  type SelfhostAuditStore,
  type SelfhostAuditStoreOptions,
} from './audit-store.js';

export {
  createSelfhostEnvironmentStore,
  EnvironmentVersionConflictError,
  EnvironmentNotFoundError,
  EnvironmentValidationError,
  collectEnvironmentReferenceKeys,
  collectAccountReferenceKeys,
  findWorkflowsReferencingEnvironment,
  findWorkflowsReferencingAccount,
  type SelfhostEnvironmentStore,
  type SelfhostEnvironmentStoreOptions,
} from './environment-store.js';

export {
  createSelfhostBrowserAccountStore,
  BrowserAccountNotFoundError,
  BrowserAccountValidationError,
  type SelfhostBrowserAccountStore,
  type SelfhostBrowserAccountStoreOptions,
} from './browser-account-store.js';

export {
  createSelfhostProxyStore,
  ProxyNotFoundError,
  ProxyValidationError,
  ProxyNodeNameConflictError,
  type SelfhostProxyStore,
  type SelfhostProxyStoreOptions,
  type ProxyProbeDialer,
  type ProxyProbeRequest,
  type ProxyProbeResult,
  type ProxyProbeStage,
  type ProxyNodeTestOutcome,
  type ProxyPoolTestOutcome,
  type ProxyTrustState,
  type CreateNodeParams,
  type UpdateNodeParams,
  type CreatePoolParams,
  type UpdatePoolParams,
  type NodeUpdateResult,
  type NodeDeleteResult,
  type PoolDeleteResult,
} from './proxy-store.js';

export {
  createProxySticky,
  type ProxySticky,
  type ProxyStickyOptions,
} from './proxy-sticky.js';

export {
  createProxyCredentialVault,
  credentialHasContent,
  sanitizeCredential,
  type ProxyCredentialVault,
  type ProxyCredentialVaultOptions,
} from './proxy-credential-store.js';

export {
  APPROVAL_SUBMITTED_EVENT,
  RUN_REQUESTED_EVENT,
  RUN_ABORTED_EVENT,
  SANDBOX_RESULT_EVENT,
  toApprovalEventData,
  type ApprovalSubmittedData,
  type RunRequestedData,
  type SandboxResultData,
} from './durable/inngest.js';

export {
  createSelfhostDurableRunner,
  type DurableRunnerProbe,
  type SelfhostDurableRunner,
  type SelfhostDurableRunnerOptions,
  type WorkflowEventSink,
} from './durable/runner.js';

export {
  createLocalWorkflowRuntime,
  evaluateConditionExpression,
  evaluateKeyExpression,
  parseDurationMs,
  parseCronExpression,
  nextCronSlotMs,
  computeRetryBackoffMs,
  encodeStepOutput,
  decodeStepOutput,
  WORKFLOW_TRACK_WORK,
  trackWorkflowWork,
  type WorkflowTrackableStepTools,
  type LocalWorkflowLogger,
  type LocalWorkflowCancelContext,
  type LocalWorkflowTerminalContext,
  type LocalWorkflowRuntimeOptions,
  type ParsedCronExpression,
  type EncodedStepOutput,
} from './durable/local-runtime.js';

export {
  awaitApproval,
  toPayload,
  type ApprovalEventData,
  type AwaitApprovalParams,
  type CheckpointHost,
} from './durable/checkpoint.js';

export {
  createSelfhostEgressDialer,
  POOL_NO_HEALTHY_NODE_MESSAGE,
  SIDECAR_NOT_READY_PREFIX,
  SIDECAR_PROTOCOL_MESSAGE,
  type DialerDeps,
  type DialerNodeConfig,
  type DialerPoolResolution,
  type EgressDialer,
  type EgressDialRequest,
  type EgressDialResult,
  type EgressProbeRequest,
  type EgressProbeResult,
  type EgressProbeStage,
  type SelfhostEgressDialer,
  type SelfhostEgressDialerOptions,
} from './egress-dialer.js';

export {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_FAILURE_THRESHOLD,
  DEFAULT_STICKY_WINDOW_SEC,
  computeStickyWindowId,
  createEgressPoolResolver,
  createPoolHealthTracker,
  resolveStickySubject,
  stickyWindowExpiresAt,
  type EgressBindingRow,
  type EgressPoolMemberRow,
  type EgressPoolNodeRow,
  type EgressPoolResolution,
  type EgressPoolResolver,
  type EgressPoolResolverDeps,
  type EgressPoolSnapshot,
  type PoolHealthSnapshot,
  type PoolHealthTracker,
  type ProxyIdentityChangedEvent,
  type ProxyIdentityChangeReason,
  type ResolveStickySubjectParams,
  type UpsertEgressBindingParams,
} from './egress-pool.js';

export {
  EGRESS_TUNNEL_CORES,
  EGRESS_TUNNEL_NOT_READY_PREFIX,
  EgressTunnelUnavailableError,
  buildHysteriaConfig,
  buildXrayConfig,
  coreForProtocol,
  createEgressTunnelManager,
  createTunnelDownloader,
  defaultExtractTunnelArchive,
  resolveTunnelArch,
  tunnelBinaryEnvVar,
  tunnelDownloadUrl,
  type EgressSidecarTunnelManager,
  type EgressTunnelArch,
  type EgressTunnelCoreName,
  type EgressTunnelCoreRelease,
  type EgressTunnelManager,
  type EgressTunnelManagerOptions,
  type EgressTunnelRequest,
  type TunnelArchiveExtractor,
} from './egress-tunnel-manager.js';

export {
  describeMcpFailureForOperator,
  McpClientError,
  McpError,
  McpNotFoundError,
  McpOAuthError,
  McpServerNameConflictError,
  McpServerReferencedError,
  McpValidationError,
  McpVersionConflictError,
} from './mcp-errors.js';

export {
  MCP_DEFAULT_BLOCKED_PORTS,
  assertMcpUrlAllowed,
  assertMcpUrlShape,
  isLoopbackHost,
  type McpUrlOptions,
} from './mcp-url.js';

export {
  createSelfhostMcpServerStore,
  type SelfhostMcpServerStore,
  type SelfhostMcpServerStoreOptions,
} from './mcp-server-store.js';

export {
  createSelfhostMcpClient,
  killAllMcpStdioProcessGroups,
  mapMcpClientError,
  stdioBaseEnvKeys,
  type McpEnvResolver,
  type McpToolDefinition,
  type SelfhostMcpClient,
  type SelfhostMcpClientOptions,
} from './mcp-client.js';

export {
  createSelfhostMcpExecutionAdapter,
  DEFAULT_MCP_STDIO_POOL_MAX,
  resolveMcpStdioPoolMax,
  type McpConnectOptions,
  type McpExecutionCallOptions,
  type SelfhostMcpExecutionAdapter,
  type SelfhostMcpExecutionAdapterOptions,
} from './mcp-runtime.js';

export {
  createSelfhostMcpGateway,
  createSelfhostMcpGatewayPort,
  isSkillForbiddenToolName,
  MCP_GATEWAY_FORBIDDEN_TOOL_NAMES,
  MCP_GATEWAY_PROTOCOL_VERSION,
  MCP_GATEWAY_TOKEN_PURPOSE,
  validateMcpToolArguments,
  type McpCallToolResult,
  type McpToolEvent,
  type SelfhostMcpGateway,
  type SelfhostMcpGatewayOptions,
  type SelfhostMcpGatewayPortOptions,
  type SelfhostMcpGatewaySearchTool,
} from './mcp-gateway.js';

export {
  createSelfhostMcpCatalog,
  type McpCatalogToolView,
  type SelfhostMcpCatalog,
  type SelfhostMcpCatalogOptions,
} from './mcp-catalog.js';

export {
  applyMcpServerImport,
  parseMcpImportPreview,
  type McpImportAppliedEntry,
  type McpImportApplyOptions,
  type McpImportApplyResult,
  type McpImportPreview,
  type McpImportPreviewServer,
  type McpImportServerRef,
} from './mcp-import.js';

export {
  createMcpOAuthClient,
  createSelfhostMcpOAuthStore,
  type McpOAuthClient,
  type McpOAuthClientOptions,
  type McpOAuthStartInput,
  type McpOAuthStartResult,
  type SelfhostMcpOAuthStore,
  type SelfhostMcpOAuthStoreOptions,
} from './mcp-oauth.js';

// ---------------------------------------------------------------------------
// Issue #183: local (no-Docker) browser runtime & desktop window control.
// Appended as an independent block so a parallel branch touching the barrel only
// produces adjacent-line conflicts, never a reordering of existing exports.
// ---------------------------------------------------------------------------
export {
  LocalBrowserRuntime,
  createLocalBrowserProvider,
} from './local-browser-runtime.js';

// ---------------------------------------------------------------------------
// Issue #204: blind secret import for the local migration channel.
// ---------------------------------------------------------------------------
export {
  SECRET_BLIND_IMPORT_MAX_FILE_BYTES,
  SECRET_BLIND_IMPORT_MAX_KEY_LENGTH,
  SECRET_BLIND_IMPORT_MAX_VALUE_BYTES,
  SecretBlindImportError,
  applySecretImportMapping,
  createSecretPlaceholders,
  importSecretFromClipboardText,
  importSecretValue,
  importSecretsFromFile,
  inferSecretImportFormat,
  isForbiddenSecretImportPath,
  isSecretKeyFileName,
  parseDotEnv,
  parseEnvContent,
  parseSecretImportContent,
  parseSecretJson,
  readSecretImportFile,
  type BlindImportWriteOptions,
  type BlindSecretImportResult,
  type BlindSecretPlaceholderResult,
  type CreateSecretPlaceholdersParams,
  type ImportSecretValueParams,
  type ImportSecretsFromFileParams,
  type ParsedBlindSecretEntry,
  type ParsedSecretImportFile,
  type ReadSecretImportFileOptions,
  type SecretBlindImportErrorCode,
  type SecretImportFormat,
  type SecretImportMapping,
  type SecretImportPathGuardOptions,
} from './secret-blind-import.js';
