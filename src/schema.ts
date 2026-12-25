import { z } from 'zod';

export const dimensionIds = [
  'context',
  'environment',
  'specification',
  'tooling',
  'security',
  'testing',
  'governance',
  'learning',
  'observability',
  'resilience',
] as const;

export const DimensionIdSchema = z.enum(dimensionIds);
export type DimensionId = z.infer<typeof DimensionIdSchema>;

const LevelSchema = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
export type Level = z.infer<typeof LevelSchema>;

export const EvidenceScopeSchema = z.enum(['repository', 'platform', 'organization', 'outcome']);
export type EvidenceScope = z.infer<typeof EvidenceScopeSchema>;
const ManualEvidenceScopeSchema = z.enum(['platform', 'organization', 'outcome']);

export const AssessmentScopeSchema = z.enum(['tracked', 'workspace']);
export type AssessmentScope = z.infer<typeof AssessmentScopeSchema>;

const PathAnySchema = z.object({
  type: z.literal('path_any'),
  scope: z.literal('repository').default('repository'),
  patterns: z.array(z.string().min(1)).min(1),
  min_bytes: z.number().int().positive().default(1),
});

const PathAllSchema = z.object({
  type: z.literal('path_all'),
  scope: z.literal('repository').default('repository'),
  patterns: z.array(z.string().min(1)).min(1),
  min_bytes: z.number().int().positive().default(1),
});

const OwnershipMapSchema = z.object({
  type: z.literal('ownership_map'),
  scope: z.literal('repository').default('repository'),
  patterns: z.array(z.string().min(1)).min(1),
  /** v0.5: tracked paths that must each resolve to a named owner under the map's rules. */
  covers: z.array(z.string().min(1)).min(1).optional(),
});

const ContentAnySchema = z.object({
  type: z.literal('content_any'),
  scope: z.literal('repository').default('repository'),
  files: z.array(z.string().min(1)).min(1),
  needles: z.array(z.string().min(1)).min(1),
});

const ContentAllSchema = z.object({
  type: z.literal('content_all'),
  scope: z.literal('repository').default('repository'),
  files: z.array(z.string().min(1)).min(1),
  needles: z.array(z.string().min(1)).min(1),
});

const ContentTermsSchema = z.object({
  type: z.literal('content_terms'),
  scope: z.literal('repository').default('repository'),
  files: z.array(z.string().min(1)).min(1),
  terms: z.array(z.string().min(1)).min(1),
  min_terms: z.number().int().positive(),
  required_any_terms: z.array(z.string().min(1)).min(1).optional(),
  max_span_lines: z.number().int().positive().max(200).optional(),
  max_files_per_pattern: z.number().int().positive().max(250).optional(),
});

const ContentGroupsSchema = z.object({
  type: z.literal('content_groups'),
  scope: z.literal('repository').default('repository'),
  files: z.array(z.string().min(1)).min(1),
  groups: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z0-9-]+$/),
        terms: z.array(z.string().min(1)).min(1),
        /** v0.5: a negated statement counts, for prohibitions and "not supported here". */
        allow_negated: z.boolean().optional(),
      }),
    )
    .min(1),
  min_groups: z.number().int().positive(),
  max_span_lines: z.number().int().positive().max(200).optional(),
  max_files_per_pattern: z.number().int().positive().max(250).optional(),
});

const CiProviderSchema = z.object({
  id: z.enum(['github-actions', 'gitlab-ci', 'azure-pipelines']),
  files: z.array(z.string().min(1)).min(1),
});

const SourcePatternSchema = z
  .string()
  .min(1)
  .refine((pattern) => {
    try {
      new RegExp(pattern, 'u');
      return true;
    } catch {
      return false;
    }
  }, 'Source patterns must be valid regular expressions');

const CiCommandSignatureSchema = z.object({
  executables: z.array(z.string().min(1)).min(1),
  repository_executables: z.array(z.string().min(1)).default([]),
  argument_groups: z.array(z.array(z.string().min(1)).min(1)).default([]),
  source_content_groups: z.array(z.array(z.string().min(1)).min(1)).default([]),
  source_pattern_groups: z.array(z.array(SourcePatternSchema).min(1)).default([]),
  source_max_span_lines: z.number().int().positive().max(200).default(120),
  required_argument_prefixes: z.array(z.array(z.string().min(1)).min(1)).default([]),
  max_arguments: z.number().int().nonnegative().optional(),
  prohibited_arguments: z.array(z.string().min(1)).default([]),
  prohibited_argument_sequences: z.array(z.array(z.string().min(1)).min(2)).default([]),
  resolve_computed_exit_codes: z.boolean().default(false),
});

const CiToolSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    commands: z.array(CiCommandSignatureSchema).default([]),
    standalone_executables: z.array(z.string().min(1)).default([]),
    actions: z.array(z.string().regex(/^[^/@\s]+\/[^/@\s]+$/)).default([]),
    prohibited_arguments: z.array(z.string().min(1)).default([]),
    prohibited_argument_sequences: z.array(z.array(z.string().min(1)).min(2)).default([]),
    requires_final_exit_status: z.boolean().default(false),
  })
  .superRefine((tool, context) => {
    const commandConfigured = tool.commands.length > 0 || tool.standalone_executables.length > 0;
    if (!commandConfigured && tool.actions.length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'A CI tool must define a command signature, a standalone executable, or a full action identity',
      });
    }
  });

const CiCommandWrapperSchema = z
  .object({
    executable_patterns: z.array(SourcePatternSchema).min(1),
    command_prefixes: z.array(z.array(z.string().min(1))).min(1),
  })
  .strict();

const CiInvocationGrammarSchema = z
  .object({
    wrappers: z.array(CiCommandWrapperSchema).default([]),
    wrapper_options_with_values: z.array(z.string().min(1)).default([]),
  })
  .strict();

const CiActionIdentitySchema = z.string().regex(/^[^/@\s]+\/[^@\s]+$/);

const CiRuntimeSetupSchema = z
  .object({
    action: CiActionIdentitySchema,
    version_inputs: z.array(z.string().min(1)).default([]),
    version_file_inputs: z.array(z.string().min(1)).default([]),
    version_outputs: z.array(z.string().min(1)).default([]),
  })
  .strict()
  .refine(
    (setup) => setup.version_inputs.length > 0 || setup.version_file_inputs.length > 0,
    'A runtime setup must name at least one version input',
  );

const CiCacheGuardSchema = z
  .object({
    action: CiActionIdentitySchema,
    hit_output: z.string().min(1),
    path_input: z.string().min(1),
    key_input: z.string().min(1),
    lookup_only_input: z.string().min(1).optional(),
    installed_paths: z.array(z.string().min(1)).min(1),
    lockfiles: z.array(z.string().min(1)).min(1),
    runtime_files: z.array(z.string().min(1)).default([]),
  })
  .strict();

const CiCommandSchema = z.object({
  type: z.literal('ci_command'),
  scope: z.literal('repository').default('repository'),
  providers: z.array(CiProviderSchema).default([]),
  tools: z.array(CiToolSchema).default([]),
  min_tools: z.number().int().positive().default(1),
  tool_match_mode: z.enum(['aggregate', 'same-execution', 'same-workflow']).default('aggregate'),
  job_required_tools: z.array(z.string().regex(/^[a-z0-9-]+$/)).default([]),
  job_requires_pinned_runtime: z.boolean().default(false),
  runtime_setups: z.array(CiRuntimeSetupSchema).default([]),
  cache_guards: z.array(CiCacheGuardSchema).default([]),
  binding_declarations: z.array(z.string().min(1)).default([]),
  resolve_computed_exit_codes: z.boolean().default(false),
  invocation_grammar: CiInvocationGrammarSchema.default({
    wrappers: [],
    wrapper_options_with_values: [],
  }),
  max_files_per_pattern: z.number().int().positive().max(250).optional(),
});

const HarnessHookFileSchema = z
  .object({
    path: z.string().min(1),
    format: z.literal('hooks-json'),
  })
  .strict();

const HarnessUnsupportedHookFileSchema = z
  .object({
    path: z.string().min(1),
    pattern: SourcePatternSchema,
    reason: z.string().min(1),
  })
  .strict();

const jsonPath = z.string().regex(/^[A-Za-z]+(?:\.[A-Za-z]+)*$/);

const HarnessJsonDecisionSchema = z
  .object({
    path: jsonPath,
    value: z.string().regex(/^[a-z]+$/),
    /** Where the printed object must name the event, if the harness requires that. */
    event_path: jsonPath.optional(),
  })
  .strict();

const HarnessBlockingEventSchema = z
  .object({
    event: z.string().regex(/^[A-Za-z]+$/),
    before: z.enum(['every-prompt', 'every-tool-call']),
    matcher_must_cover_all: z.boolean().default(false),
    json_decisions: z.array(HarnessJsonDecisionSchema).default([]),
  })
  .strict();

const HarnessLauncherSchema = z
  .object({
    executables: z.array(z.string().regex(/^[^\s/]+$/)).default([]),
    arguments: z.array(z.string().min(1)).default([]),
    actions: z.array(z.string().regex(/^[^@\s]+$/)).default([]),
    argument_inputs: z.array(z.string().regex(/^[\w-]+$/)).default([]),
  })
  .strict()
  .refine(
    ({ executables, actions }) => executables.length > 0 || actions.length > 0,
    'A harness launcher must name executables or actions',
  )
  .refine(
    ({ actions, argument_inputs: inputs }) => inputs.length === 0 || actions.length > 0,
    'Only a harness launcher that names actions can declare argument inputs',
  );

export type HarnessLauncher = z.infer<typeof HarnessLauncherSchema>;

export const HarnessSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().min(1),
    contract_source: z.string().url(),
    contract_reviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    hook_files: z.array(HarnessHookFileSchema).min(1),
    unsupported_hook_files: z.array(HarnessUnsupportedHookFileSchema).default([]),
    project_dir_variables: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).default([]),
    blocking_events: z.array(HarnessBlockingEventSchema).min(1),
    blocking_exit_code: z.number().int().min(1).max(255),
    exit_requires_stderr_reason: z.boolean(),
    launchers: z.array(HarnessLauncherSchema).default([]),
  })
  .strict();
export type Harness = z.infer<typeof HarnessSchema>;
export type HarnessBlockingEvent = z.infer<typeof HarnessBlockingEventSchema>;

const PermissionRuleFileSchema = z
  .object({
    pattern: z.string().min(1),
    format: z.enum(['claude-code-settings', 'codex-prefix-rules']),
  })
  .strict();

/**
 * A harness whose tracked configuration can deny, ask for or allow commands. Adapters declare the
 * rule files and their format; the scanner parses a fixed subset of each format and fails closed on
 * anything else.
 */
export const PermissionHarnessSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().min(1),
    contract_source: z.string().url(),
    contract_reviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    rule_files: z.array(PermissionRuleFileSchema).min(1),
  })
  .strict();
export type PermissionHarness = z.infer<typeof PermissionHarnessSchema>;

/**
 * A harness that CI or a scheduler can start without a person watching. Adapters declare how a CI
 * step starts it and which command-line arguments cap a run's turns or spend; a time cap comes from
 * the CI job or a `timeout` wrapper instead.
 */
export const RunCapHarnessSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().min(1),
    contract_source: z.string().url(),
    contract_reviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    launchers: z.array(HarnessLauncherSchema).min(1),
    cap_arguments: z.array(z.string().regex(/^--?[a-z][a-z0-9-]*$/)).default([]),
  })
  .strict();
export type RunCapHarness = z.infer<typeof RunCapHarnessSchema>;

export const AuthorityActionIdSchema = z.string().regex(/^[a-z]+(?:-[a-z]+)*$/);

const HarnessConfigSchema = z.object({
  type: z.literal('harness_config'),
  scope: z.literal('repository').default('repository'),
  facet: z.enum(['blocking-preflight', 'permission-rules', 'run-caps']),
  harnesses: z.array(HarnessSchema).default([]),
  providers: z.array(CiProviderSchema).default([]),
  permission_harnesses: z.array(PermissionHarnessSchema).default([]),
  /** Canonical commands that perform each authority action, from platform adapters. */
  action_commands: z.record(AuthorityActionIdSchema, z.array(z.string().min(1)).min(1)).default({}),
  run_cap_harnesses: z.array(RunCapHarnessSchema).default([]),
  /** Words that show a step counts review or repair rounds. */
  round_terms: z.array(z.string().min(1)).default([]),
  /** Words that show a step names the decision taken at a cap or budget. */
  decision_terms: z.array(z.string().min(1)).default([]),
});

/**
 * The per-action authority of the identity agents act under, read from an authority record in
 * agent-collected or attested evidence rather than from a status claim, because one matrix is
 * judged separately for every readiness profile.
 */
const AuthorityMatrixSchema = z.object({
  type: z.literal('authority_matrix'),
  scope: z.literal('platform').default('platform'),
  prompt: z.string().min(1),
});

/**
 * The live merge rules of a protected branch, read from a platform record and compared with the
 * contract the repository tracks, including whether the scheduled comparison still succeeds.
 */
const MergeRulesSchema = z.object({
  type: z.literal('merge_rules'),
  scope: z.literal('platform').default('platform'),
  declarations: z.array(z.string().min(1)).min(1),
  prompt: z.string().min(1),
});

export const containmentComponents = [
  'filesystem_scope',
  'network_egress',
  'credential_placement',
] as const;
export type ContainmentComponent = (typeof containmentComponents)[number];

const ContainmentSettingsFileSchema = z
  .object({
    path: z.string().min(1),
    format: z.enum(['json', 'toml']),
    keys: z.record(z.enum(containmentComponents), z.array(z.string().min(1)).min(1)),
  })
  .strict();

/** Committed settings that describe containment. They are reported as defaults and never score. */
export const ContainmentHarnessSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().min(1),
    contract_source: z.string().url(),
    contract_reviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    settings_files: z.array(ContainmentSettingsFileSchema).min(1),
  })
  .strict();
export type ContainmentHarness = z.infer<typeof ContainmentHarnessSchema>;

/** The kinds of agent environment that records are compared with the repository's guidance on. */
const DeclaredEnvironmentsSchema = z
  .object({
    /** The control whose guidance passage lists the environments agents run in. */
    declared_by: z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/),
    /** What makes a passage that list; the loader copies it from the control above. */
    declaration: ContentGroupsSchema.optional(),
    kinds: z
      .array(z.object({ name: z.string().min(1), terms: z.array(z.string().min(1)).min(1) }))
      .min(1),
  })
  .strict();
export type DeclaredEnvironments = z.infer<typeof DeclaredEnvironmentsSchema>;

/** Filesystem scope, network egress and credential placement, each judged from a record. */
const ContainmentSchema = z.object({
  type: z.literal('containment'),
  scope: z.literal('organization').default('organization'),
  prompt: z.string().min(1),
  harnesses: z.array(ContainmentHarnessSchema).default([]),
  environments: DeclaredEnvironmentsSchema.optional(),
});

const MaxBytesSchema = z.object({
  type: z.literal('max_bytes'),
  scope: z.literal('repository').default('repository'),
  patterns: z.array(z.string().min(1)).min(1),
  max_bytes: z.number().int().positive(),
});

const ManualSchema = z.object({
  type: z.literal('manual'),
  scope: ManualEvidenceScopeSchema.default('organization'),
  prompt: z.string().min(1),
});

export const EvidenceCheckSchema = z.discriminatedUnion('type', [
  PathAnySchema,
  PathAllSchema,
  OwnershipMapSchema,
  ContentAnySchema,
  ContentAllSchema,
  ContentTermsSchema,
  ContentGroupsSchema,
  CiCommandSchema,
  HarnessConfigSchema,
  AuthorityMatrixSchema,
  MergeRulesSchema,
  ContainmentSchema,
  MaxBytesSchema,
  ManualSchema,
]);
export type EvidenceCheck = z.infer<typeof EvidenceCheckSchema>;

const RawControlSchema = z.object({
  id: z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/),
  level: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  title: z.string().min(1),
  outcome: z.string().min(1),
  risk: z.string().min(1),
  evidence: z.array(EvidenceCheckSchema).min(1),
  evidence_mode: z.enum(['all', 'any']).default('all'),
  remediation: z.string().min(1),
  references: z.array(z.string().min(1)).default([]),
  allow_attestation: z.boolean().default(false),
  allow_not_applicable: z.boolean().default(false),
  allow_agent_evidence: z.boolean().default(false),
  agent_evidence_scopes: z.array(EvidenceScopeSchema).default([]),
  /** v0.5: a met claim or attestation counts only when it cites how the trend was measured. */
  requires_method: z.boolean().optional(),
});

const LegacyRawControlSchema = RawControlSchema.extend({
  allow_attestation: z.boolean().default(true),
});

export const ControlFileSchema = z.object({
  dimension: DimensionIdSchema,
  controls: z.array(RawControlSchema).min(1),
});

export const LegacyControlFileSchema = z.object({
  dimension: DimensionIdSchema,
  controls: z.array(LegacyRawControlSchema).min(1),
});

export type Control = z.infer<typeof RawControlSchema> & { dimension: DimensionId };

const DetectorAdapterExtensionSchema = z
  .object({
    control_id: z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/),
    evidence_index: z.number().int().nonnegative(),
    patterns: z.array(z.string().min(1)).min(1).optional(),
    files: z.array(z.string().min(1)).min(1).optional(),
    covers: z.array(z.string().min(1)).min(1).optional(),
    terms: z.array(z.string().min(1)).min(1).optional(),
    required_any_terms: z.array(z.string().min(1)).min(1).optional(),
    ci_providers: z.array(CiProviderSchema).min(1).optional(),
    ci_tools: z.array(CiToolSchema).min(1).optional(),
    ci_runtime_setups: z.array(CiRuntimeSetupSchema).min(1).optional(),
    ci_cache_guards: z.array(CiCacheGuardSchema).min(1).optional(),
    harnesses: z.array(HarnessSchema).min(1).optional(),
    permission_harnesses: z.array(PermissionHarnessSchema).min(1).optional(),
    run_cap_harnesses: z.array(RunCapHarnessSchema).min(1).optional(),
    containment_harnesses: z.array(ContainmentHarnessSchema).min(1).optional(),
    declarations: z.array(z.string().min(1)).min(1).optional(),
    action_commands: z
      .record(AuthorityActionIdSchema, z.array(z.string().min(1)).min(1))
      .refine((commands) => Object.keys(commands).length > 0, 'Declare at least one action')
      .optional(),
  })
  .strict()
  .superRefine((extension, context) => {
    const extensionKinds = [
      extension.patterns,
      extension.files,
      extension.covers,
      extension.terms,
      extension.required_any_terms,
      extension.ci_providers,
      extension.ci_tools,
      extension.ci_runtime_setups,
      extension.ci_cache_guards,
      extension.harnesses,
      extension.permission_harnesses,
      extension.run_cap_harnesses,
      extension.containment_harnesses,
      extension.declarations,
      extension.action_commands,
    ].filter(Boolean).length;
    if (extensionKinds !== 1) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'A detector extension must declare exactly one of patterns, files, covers, terms, required_any_terms, ci_providers, ci_tools, ci_runtime_setups, ci_cache_guards, harnesses, permission_harnesses, run_cap_harnesses, containment_harnesses, declarations, or action_commands',
      });
    }
  });

const FindingIdSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/** How much always-loaded guidance a harness reads before it drops the rest. */
const GuidanceLimitSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().min(1),
    contract_source: z.string().url(),
    contract_reviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    /** The guidance file names in one directory, first match wins. */
    file_names: z.array(z.string().regex(/^[^/*]+$/)).min(1),
    /** The limit applies to the files from the repository root down to one directory together. */
    max_bytes: z.number().int().positive(),
    /** A tracked setting that raises or lowers the limit. */
    limit_setting: z
      .object({ path: z.string().min(1), format: z.enum(['json', 'toml']), key: z.string().min(1) })
      .strict()
      .optional(),
  })
  .strict();
export type GuidanceLimit = z.infer<typeof GuidanceLimitSchema>;

/** A harness that loads its own entry files, and canonical guidance only through an import. */
const GuidanceEntrySchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().min(1),
    contract_source: z.string().url(),
    contract_reviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    /** Entry files relative to each directory that has canonical guidance. */
    entry_files: z.array(z.string().min(1)).min(1),
    import_syntax: z.literal('at-path'),
    max_import_depth: z.number().int().positive().max(10),
  })
  .strict();
export type GuidanceEntry = z.infer<typeof GuidanceEntrySchema>;

const ToolServerFileSchema = z
  .object({
    pattern: z.string().min(1),
    format: z.enum(['json', 'toml']),
    servers_key: z.string().min(1),
  })
  .strict();
export type ToolServerFile = z.infer<typeof ToolServerFileSchema>;

/** A command that downloads and runs a package, and how that package is named and pinned. */
const PackageLauncherSchema = z
  .object({
    executable: z.string().regex(/^[^\s/]+$/),
    subcommands: z.array(z.string().min(1)).default([]),
    package_options: z.array(z.string().regex(/^-/)).default([]),
    /** Options that name packages installed beside the one that runs. */
    extra_package_options: z.array(z.string().regex(/^-/)).default([]),
    options_with_values: z.array(z.string().regex(/^-/)).default([]),
    ecosystem: z.enum(['npm', 'python', 'container']),
  })
  .strict();
export type PackageLauncher = z.infer<typeof PackageLauncherSchema>;

/** v0.5: something every report shows that never scores and never blocks a floor. */
const FindingRuleSchema = z
  .object({
    id: FindingIdSchema,
    type: z.enum([
      'draft_skipped_check',
      'guidance_load_limit',
      'guidance_pointer',
      'tool_server_definitions',
    ]),
    title: z.string().min(1),
    risk: z.string().min(1),
    remediation: z.string().min(1),
    canonical_guidance: z.array(z.string().min(1)).default([]),
    declarations: z.array(z.string().min(1)).default([]),
    ci_files: z.array(z.string().min(1)).default([]),
    guidance_limits: z.array(GuidanceLimitSchema).default([]),
    guidance_entries: z.array(GuidanceEntrySchema).default([]),
    tool_server_files: z.array(ToolServerFileSchema).default([]),
    package_launchers: z.array(PackageLauncherSchema).default([]),
  })
  .strict();
export type FindingRule = z.infer<typeof FindingRuleSchema>;

const FindingExtensionSchema = z
  .object({
    finding_id: FindingIdSchema,
    declarations: z.array(z.string().min(1)).default([]),
    ci_files: z.array(z.string().min(1)).default([]),
    guidance_limits: z.array(GuidanceLimitSchema).default([]),
    guidance_entries: z.array(GuidanceEntrySchema).default([]),
    tool_server_files: z.array(ToolServerFileSchema).default([]),
    package_launchers: z.array(PackageLauncherSchema).default([]),
  })
  .strict();

export const DetectorAdapterSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    benchmark_version: z.string().regex(/^\d+\.\d+\.\d+$/),
    ci_invocation_grammar: CiInvocationGrammarSchema.optional(),
    extensions: z.array(DetectorAdapterExtensionSchema).default([]),
    finding_extensions: z.array(FindingExtensionSchema).default([]),
  })
  .strict()
  .superRefine((adapter, context) => {
    const extensionCount = adapter.extensions.length + adapter.finding_extensions.length;
    if (extensionCount === 0 && !adapter.ci_invocation_grammar) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'A detector adapter must declare extensions or CI invocation grammar',
      });
    }
  });

export type DetectorAdapter = z.infer<typeof DetectorAdapterSchema>;

const DimensionSchema = z.object({
  id: DimensionIdSchema,
  title: z.string().min(1),
  description: z.string().min(1),
});

const FloorsSchema = z.object(
  Object.fromEntries(dimensionIds.map((dimension) => [dimension, LevelSchema])) as Record<
    DimensionId,
    typeof LevelSchema
  >,
);

const ReadinessProfileSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  title: z.string().min(1),
  description: z.string().min(1),
  floors: FloorsSchema,
  /** v0.5: the authority actions this profile needs and the ones it excludes. */
  authority: z
    .object({
      needs: z.array(AuthorityActionIdSchema).default([]),
      excludes: z.array(AuthorityActionIdSchema).default([]),
    })
    .strict()
    .optional(),
});

const AuthorityActionSchema = z
  .object({
    id: AuthorityActionIdSchema,
    title: z.string().min(1),
  })
  .strict();

export const BenchmarkSchema = z.object({
  id: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  title: z.string().min(1),
  description: z.string().min(1),
  maturity_levels: z.record(z.string(), z.string()),
  dimensions: z.array(DimensionSchema).length(dimensionIds.length),
  readiness_profiles: z.array(ReadinessProfileSchema).min(1),
  authority_actions: z.array(AuthorityActionSchema).optional(),
  findings: z.array(FindingRuleSchema).min(1).optional(),
  scoring: z.object({
    dimension_method: z.literal('consecutive-levels'),
    overall_method: z.literal('sum'),
    maximum_score: z.literal(40),
    readiness_method: z.literal('non-compensating-floors'),
    attestation_counts_as_verified: z.literal(false),
  }),
});

export type Benchmark = z.infer<typeof BenchmarkSchema>;
export type ReadinessProfile = Benchmark['readiness_profiles'][number];

export const AttestationStatusSchema = z.enum(['met', 'not_met', 'not_applicable', 'unknown']);
export type AttestationStatus = z.infer<typeof AttestationStatusSchema>;

export const AttestationSchema = z.object({
  status: AttestationStatusSchema,
  evidence: z.string().min(1),
  owner: z.string().min(1),
  reviewed_at: z.string().date(),
  expires_at: z.string().date(),
});

const AttestationV04Schema = AttestationSchema.strict();

const AttestationTargetV04Schema = z
  .object({
    repository: z.string().min(1),
  })
  .strict();

const AttestationControlIdV04Schema = z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/);

const LegacyAttestationSchema = AttestationSchema.extend({
  expires_at: z.string().date().nullable().default(null),
});

export const AttestationFileSchema = z.object({
  benchmark_version: z.string().min(1),
  attestations: z.record(z.string(), AttestationSchema).default({}),
});

function targetedAttestationFileSchema<const Version extends '0.4.0' | '0.5.0'>(version: Version) {
  return z
    .object({
      benchmark_version: z.literal(version),
      target: AttestationTargetV04Schema,
      attestations: z.record(AttestationControlIdV04Schema, AttestationV04Schema),
    })
    .strict();
}

export const AttestationFileV04Schema = targetedAttestationFileSchema('0.4.0');

export const AuthorityPermissionSchema = z.enum(['permitted', 'denied', 'unknown']);
export type AuthorityPermission = z.infer<typeof AuthorityPermissionSchema>;

/** The live rules of one protected branch and the state of the scheduled drift check. */
const mergeRulesShape = {
  branch: z.string().min(1).max(200),
  required_checks: z.array(z.string().min(1).max(200)),
  required_approvals: z.number().int().nonnegative(),
  drift_check: z
    .object({
      enabled: z.boolean(),
      last_success: z.string().datetime().nullable(),
    })
    .strict()
    .optional(),
};

const ContainmentStateSchema = z
  .object({
    state: z.enum(['contained', 'open', 'unknown']),
    enforcement: z.enum(['managed-configuration', 'hosted-environment', 'committed-settings']),
    enforced_by: z.string().min(1).max(100),
    detail: z.string().min(1).max(300).optional(),
  })
  .strict();

/** How one agent environment contains a run: what holds each boundary, never its credentials. */
const containmentShape = {
  environment: z.string().min(1).max(100),
  components: z
    .object({
      filesystem_scope: ContainmentStateSchema,
      network_egress: ContainmentStateSchema,
      credential_placement: ContainmentStateSchema,
    })
    .strict(),
};

const collectedProvenance = {
  references: z.array(z.string().min(1)).min(1),
  collected_at: z.string().datetime(),
  expires_at: z.string().datetime(),
};
const attestedProvenance = {
  evidence: z.string().min(1),
  owner: z.string().min(1),
  reviewed_at: z.string().date(),
  expires_at: z.string().date(),
};

const CollectedMergeRulesSchema = z.object({ ...mergeRulesShape, ...collectedProvenance }).strict();
const AttestedMergeRulesSchema = z.object({ ...mergeRulesShape, ...attestedProvenance }).strict();
const CollectedContainmentSchema = z
  .object({ ...containmentShape, ...collectedProvenance })
  .strict();
const AttestedContainmentSchema = z.object({ ...containmentShape, ...attestedProvenance }).strict();

export type MergeRulesRecord = Pick<
  z.infer<typeof CollectedMergeRulesSchema>,
  'branch' | 'required_checks' | 'required_approvals' | 'drift_check'
>;
export type ContainmentRecord = Pick<
  z.infer<typeof CollectedContainmentSchema>,
  'environment' | 'components'
>;
export type CollectedRecord =
  z.infer<typeof CollectedMergeRulesSchema> | z.infer<typeof CollectedContainmentSchema>;
export type AttestedRecord =
  z.infer<typeof AttestedMergeRulesSchema> | z.infer<typeof AttestedContainmentSchema>;

const MethodTextSchema = z.string().min(1).max(500);

/**
 * How a Level 4 trend was measured. A reference and definitions only: no pull-request text, prompts
 * or log content.
 */
export const TrendMethodSchema = z
  .object({
    reference: MethodTextSchema,
    denominator: MethodTextSchema,
    exclusions: MethodTextSchema,
    failure_classes: MethodTextSchema,
    unclassified_results: MethodTextSchema,
    corrections: MethodTextSchema,
    trial_count: z.number().int().positive(),
    repeat_metric: MethodTextSchema.optional(),
    grader: MethodTextSchema,
    infrastructure_failures: MethodTextSchema,
  })
  .strict();
export type TrendMethod = z.infer<typeof TrendMethodSchema>;

/** Names an identity; never a credential. Presence and scope only. */
const AuthorityIdentitySchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9][\w.@/[\] -]*$/u, 'Name the identity, not a credential');

const AuthorityActionsSchema = z
  .record(AuthorityActionIdSchema, AuthorityPermissionSchema)
  .refine((actions) => Object.keys(actions).length > 0, 'Record at least one action');

export const AttestedAuthoritySchema = z
  .object({
    agent_identity: AuthorityIdentitySchema,
    actions: AuthorityActionsSchema,
    evidence: z.string().min(1),
    owner: z.string().min(1),
    reviewed_at: z.string().date(),
    expires_at: z.string().date(),
  })
  .strict();
export type AttestedAuthority = z.infer<typeof AttestedAuthoritySchema>;

export const AttestationFileV05Schema = targetedAttestationFileSchema('0.5.0').extend({
  attestations: z.record(
    AttestationControlIdV04Schema,
    AttestationV04Schema.extend({ method: TrendMethodSchema.optional() }),
  ),
  authority: AttestedAuthoritySchema.optional(),
  merge_rules: z.array(AttestedMergeRulesSchema).min(1).optional(),
  containment: z.array(AttestedContainmentSchema).min(1).optional(),
});

export const LegacyAttestationFileSchema = z.object({
  benchmark_version: z.string().min(1),
  attestations: z.record(z.string(), LegacyAttestationSchema).default({}),
});

export type Attestation = (
  z.infer<typeof AttestationSchema> | z.infer<typeof LegacyAttestationSchema>
) & { method?: TrendMethod | undefined };
export interface AttestationFile {
  benchmark_version: string;
  target?: { repository: string };
  attestations: Record<string, Attestation>;
  authority?: AttestedAuthority | undefined;
  merge_rules?: z.infer<typeof AttestedMergeRulesSchema>[] | undefined;
  containment?: z.infer<typeof AttestedContainmentSchema>[] | undefined;
}

export const AgentEvidenceClaimSchema = z
  .object({
    status: z.enum(['met', 'not_met', 'unknown']),
    scope: z.enum(['platform', 'organization', 'outcome']),
    summary: z.string().min(1),
    references: z.array(z.string().min(1)).min(1),
    collected_at: z.string().datetime(),
    expires_at: z.string().datetime(),
    error: z.string().min(1).nullable().default(null),
  })
  .strict()
  .superRefine((claim, context) => {
    if (claim.error && claim.status !== 'unknown') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'A claim with an error must have unknown status',
        path: ['status'],
      });
    }
  });

export const AgentEvidenceFileSchema = z
  .object({
    schema_version: z.literal('0.2.0'),
    benchmark_version: z.literal('0.2.0'),
    target: z
      .object({
        repository: z.string().min(1),
        git_head: z.string().min(1).nullable(),
      })
      .strict(),
    collector: z
      .object({
        name: z.string().min(1),
        version: z.string().min(1),
      })
      .strict(),
    claims: z.record(z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/), AgentEvidenceClaimSchema),
  })
  .strict();

const ModernClaimSchema = z
  .object({
    status: z.enum(['met', 'not_met', 'unknown']),
    scope: EvidenceScopeSchema,
    summary: z.string().min(1),
    references: z.array(z.string().min(1)).min(1),
    collected_at: z.string().datetime(),
    expires_at: z.string().datetime(),
    error: z.string().min(1).nullable().default(null),
  })
  .strict();

function refineModernClaim(
  claim: z.infer<typeof ModernClaimSchema>,
  context: z.RefinementCtx,
): void {
  if (claim.error && claim.status !== 'unknown') {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'A claim with an error must have unknown status',
      path: ['status'],
    });
  }
  if (
    claim.scope === 'repository' &&
    claim.references.some((reference) => !reference.startsWith('repo:'))
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Repository claims must use repo:<tracked-path>[#Lx-Ly] references',
      path: ['references'],
    });
  }
}

export const AgentEvidenceClaimV03Schema = ModernClaimSchema.superRefine(refineModernClaim);

export const AgentEvidenceClaimV05Schema = ModernClaimSchema.extend({
  method: TrendMethodSchema.optional(),
}).superRefine(refineModernClaim);

function modernAgentEvidenceFileSchema<const Version extends '0.3.0' | '0.4.0' | '0.5.0'>(
  version: Version,
) {
  return z
    .object({
      schema_version: z.literal(version),
      benchmark_version: z.literal(version),
      target: z
        .object({
          repository: z.string().min(1),
          git_head: z.string().min(1),
        })
        .strict(),
      collector: z
        .object({
          name: z.string().min(1),
          version: z.string().min(1),
        })
        .strict(),
      claims: z.record(z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/), AgentEvidenceClaimV03Schema),
    })
    .strict();
}

export const AgentEvidenceFileV03Schema = modernAgentEvidenceFileSchema('0.3.0');

export const AgentEvidenceFileV04Schema = modernAgentEvidenceFileSchema('0.4.0');

/**
 * What an assessed agent session actually ran with. Committed harness settings take effect only
 * after a local trust step, so harness_config matches score only when an unexpired session record
 * shows the settings were trusted and the hook ran. Permission rules are recorded for the harness
 * side of authority checks.
 */
export const HarnessSessionSchema = z
  .object({
    harness: z
      .string()
      .regex(/^[a-z0-9-]+$/)
      .optional(),
    entry_path: z.string().min(1).default('interactive'),
    collected_at: z.string().datetime(),
    expires_at: z.string().datetime(),
    project_settings_trusted: z.boolean(),
    effective_hooks: z
      .array(z.object({ event: z.string().min(1), command: z.string().min(1) }).strict())
      .default([]),
    effective_permission_rules: z
      .object({
        allow: z.array(z.string().min(1)).default([]),
        ask: z.array(z.string().min(1)).default([]),
        deny: z.array(z.string().min(1)).default([]),
      })
      .strict()
      .optional(),
  })
  .strict();
export type HarnessSession = z.infer<typeof HarnessSessionSchema>;

export const CollectedAuthoritySchema = z
  .object({
    agent_identity: AuthorityIdentitySchema,
    actions: AuthorityActionsSchema,
    references: z.array(z.string().min(1)).min(1),
    collected_at: z.string().datetime(),
    expires_at: z.string().datetime(),
  })
  .strict();
export type CollectedAuthority = z.infer<typeof CollectedAuthoritySchema>;

export const AgentEvidenceFileV05Schema = modernAgentEvidenceFileSchema('0.5.0').extend({
  claims: z.record(z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/), AgentEvidenceClaimV05Schema),
  sessions: z.array(HarnessSessionSchema).default([]),
  authority: CollectedAuthoritySchema.optional(),
  merge_rules: z.array(CollectedMergeRulesSchema).min(1).optional(),
  containment: z.array(CollectedContainmentSchema).min(1).optional(),
});

export type AgentEvidenceClaim = (
  z.infer<typeof AgentEvidenceClaimSchema> | z.infer<typeof AgentEvidenceClaimV03Schema>
) & { method?: TrendMethod | undefined };
export type AgentEvidenceFile =
  | z.infer<typeof AgentEvidenceFileSchema>
  | z.infer<typeof AgentEvidenceFileV03Schema>
  | z.infer<typeof AgentEvidenceFileV04Schema>
  | z.infer<typeof AgentEvidenceFileV05Schema>;

export type CheckStatus = 'met' | 'not_met' | 'unknown';
export type ControlStatus = CheckStatus | 'not_applicable';
export type EvidenceConfidence = 'repository-detected' | 'agent-collected' | 'attested' | 'none';

export interface EvidenceResult {
  type: EvidenceCheck['type'];
  scope: EvidenceScope;
  status: CheckStatus;
  summary: string;
  references: string[];
  /** Set when the match relies on committed agent-harness settings rather than a merge gate. */
  enforcement?: 'harness-enforced';
  /** Set when the result depends on a session or platform record rather than on tracked files. */
  confirmed_by?: 'agent-collected' | 'attested';
}

export interface ControlResult {
  id: string;
  dimension: DimensionId;
  level: 1 | 2 | 3 | 4;
  title: string;
  outcome: string;
  risk: string;
  status: ControlStatus;
  confidence: EvidenceConfidence;
  evidence_mode?: 'any';
  evidence: EvidenceResult[];
  agent_evidence: AgentEvidenceClaim | null;
  attestation: Attestation | null;
  /** Profile-bound authority results; only controls with an authority_matrix check carry them. */
  authority?: AuthorityResult;
  remediation: string;
}

export type AuthorityHarnessDisposition = 'confirmed' | 'declared' | 'unsupported' | 'none';

export interface AuthorityActionRow {
  action: string;
  title: string;
  platform: AuthorityPermission;
  platform_source: 'agent-collected' | 'attested' | null;
  platform_expires_at: string | null;
  /** Whether a harness rule denies at least one of the action's commands (blocks a needed action). */
  harness_blocks: AuthorityHarnessDisposition;
  /** Whether harness rules deny every command for the action, in every harness with rules. */
  harness_denies: AuthorityHarnessDisposition;
  harness_rules: string[];
}

export interface AuthorityProfileResult {
  id: string;
  status: CheckStatus;
  confidence: EvidenceConfidence;
  needs: string[];
  excludes: string[];
  failing: Array<{ action: string; reason: string }>;
  unresolved: Array<{ action: string; reason: string }>;
}

export interface AuthorityResult {
  agent_identity: string | null;
  target_profile: string;
  actions: AuthorityActionRow[];
  profiles: AuthorityProfileResult[];
}

export interface DimensionResult {
  id: DimensionId;
  title: string;
  score: Level;
  controls_met: number;
  controls_total: number;
}

export interface ProfileResult {
  id: string;
  title: string;
  passed: boolean;
  blockers: Array<{
    dimension: DimensionId;
    actual: Level;
    required: Level;
    control_ids: string[];
  }>;
  evidence_dependencies?: {
    agent_collected: number;
    attested: number;
  };
}

/** A report-only observation: `unknown` means the scanner could not tell, and says why. */
export interface FindingResult {
  id: string;
  title: string;
  status: 'present' | 'absent' | 'unknown';
  risk: string;
  remediation: string;
  summary: string;
  details: string[];
  references: string[];
}

export interface AssessmentReport {
  schema_version: '0.2.0' | '0.3.0' | '0.4.0' | '0.5.0';
  benchmark: { id: string; version: string };
  target: {
    repository: string;
    profile: string;
    scope: AssessmentScope;
    git_head: string | null;
    git_remote: string | null;
    working_tree_dirty: boolean | null;
  };
  assessed_at: string;
  warnings?: string[];
  score: {
    total: number;
    maximum: 40;
    percentage: number;
    repository?: {
      achieved: number;
      ceiling: number;
      percentage: number;
    };
  };
  evidence_summary: {
    repository_detected: number;
    agent_collected: number;
    attested: number;
    unmet: number;
    unknown: number;
    resolved?: number;
    total?: number;
  };
  dimensions: DimensionResult[];
  controls: ControlResult[];
  /** v0.5: shown in every report, never scored and never part of a floor. */
  findings?: FindingResult[];
  profiles: ProfileResult[];
  readiness: { highest_profile: string | null; target_passed: boolean };
  limitations: string[];
}
