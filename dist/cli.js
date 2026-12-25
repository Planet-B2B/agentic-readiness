#!/usr/bin/env node

// src/cli.ts
import { appendFile, mkdir, readFile as readFile4, writeFile } from "fs/promises";
import { dirname as dirname2, join as join3, resolve as resolve4 } from "path";
import { Command } from "commander";
import { stringify as stringify2 } from "yaml";

// src/load.ts
import { readFile } from "fs/promises";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import fg from "fast-glob";
import { parse } from "yaml";

// src/schema.ts
import { z } from "zod";
var dimensionIds = [
  "context",
  "environment",
  "specification",
  "tooling",
  "security",
  "testing",
  "governance",
  "learning",
  "observability",
  "resilience"
];
var DimensionIdSchema = z.enum(dimensionIds);
var LevelSchema = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
var EvidenceScopeSchema = z.enum(["repository", "platform", "organization", "outcome"]);
var ManualEvidenceScopeSchema = z.enum(["platform", "organization", "outcome"]);
var AssessmentScopeSchema = z.enum(["tracked", "workspace"]);
var PathAnySchema = z.object({
  type: z.literal("path_any"),
  scope: z.literal("repository").default("repository"),
  patterns: z.array(z.string().min(1)).min(1),
  min_bytes: z.number().int().positive().default(1)
});
var PathAllSchema = z.object({
  type: z.literal("path_all"),
  scope: z.literal("repository").default("repository"),
  patterns: z.array(z.string().min(1)).min(1),
  min_bytes: z.number().int().positive().default(1)
});
var OwnershipMapSchema = z.object({
  type: z.literal("ownership_map"),
  scope: z.literal("repository").default("repository"),
  patterns: z.array(z.string().min(1)).min(1),
  /** v0.5: tracked paths that must each resolve to a named owner under the map's rules. */
  covers: z.array(z.string().min(1)).min(1).optional()
});
var ContentAnySchema = z.object({
  type: z.literal("content_any"),
  scope: z.literal("repository").default("repository"),
  files: z.array(z.string().min(1)).min(1),
  needles: z.array(z.string().min(1)).min(1)
});
var ContentAllSchema = z.object({
  type: z.literal("content_all"),
  scope: z.literal("repository").default("repository"),
  files: z.array(z.string().min(1)).min(1),
  needles: z.array(z.string().min(1)).min(1)
});
var ContentTermsSchema = z.object({
  type: z.literal("content_terms"),
  scope: z.literal("repository").default("repository"),
  files: z.array(z.string().min(1)).min(1),
  terms: z.array(z.string().min(1)).min(1),
  min_terms: z.number().int().positive(),
  required_any_terms: z.array(z.string().min(1)).min(1).optional(),
  max_span_lines: z.number().int().positive().max(200).optional(),
  max_files_per_pattern: z.number().int().positive().max(250).optional()
});
var ContentGroupsSchema = z.object({
  type: z.literal("content_groups"),
  scope: z.literal("repository").default("repository"),
  files: z.array(z.string().min(1)).min(1),
  groups: z.array(
    z.object({
      id: z.string().regex(/^[a-z0-9-]+$/),
      terms: z.array(z.string().min(1)).min(1),
      /** v0.5: a negated statement counts, for prohibitions and "not supported here". */
      allow_negated: z.boolean().optional()
    })
  ).min(1),
  min_groups: z.number().int().positive(),
  max_span_lines: z.number().int().positive().max(200).optional(),
  max_files_per_pattern: z.number().int().positive().max(250).optional()
});
var CiProviderSchema = z.object({
  id: z.enum(["github-actions", "gitlab-ci", "azure-pipelines"]),
  files: z.array(z.string().min(1)).min(1)
});
var SourcePatternSchema = z.string().min(1).refine((pattern) => {
  try {
    new RegExp(pattern, "u");
    return true;
  } catch {
    return false;
  }
}, "Source patterns must be valid regular expressions");
var CiCommandSignatureSchema = z.object({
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
  resolve_computed_exit_codes: z.boolean().default(false)
});
var CiToolSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  commands: z.array(CiCommandSignatureSchema).default([]),
  standalone_executables: z.array(z.string().min(1)).default([]),
  actions: z.array(z.string().regex(/^[^/@\s]+\/[^/@\s]+$/)).default([]),
  prohibited_arguments: z.array(z.string().min(1)).default([]),
  prohibited_argument_sequences: z.array(z.array(z.string().min(1)).min(2)).default([]),
  requires_final_exit_status: z.boolean().default(false)
}).superRefine((tool, context) => {
  const commandConfigured = tool.commands.length > 0 || tool.standalone_executables.length > 0;
  if (!commandConfigured && tool.actions.length === 0) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "A CI tool must define a command signature, a standalone executable, or a full action identity"
    });
  }
});
var CiCommandWrapperSchema = z.object({
  executable_patterns: z.array(SourcePatternSchema).min(1),
  command_prefixes: z.array(z.array(z.string().min(1))).min(1)
}).strict();
var CiInvocationGrammarSchema = z.object({
  wrappers: z.array(CiCommandWrapperSchema).default([]),
  wrapper_options_with_values: z.array(z.string().min(1)).default([])
}).strict();
var CiActionIdentitySchema = z.string().regex(/^[^/@\s]+\/[^@\s]+$/);
var CiRuntimeSetupSchema = z.object({
  action: CiActionIdentitySchema,
  version_inputs: z.array(z.string().min(1)).default([]),
  version_file_inputs: z.array(z.string().min(1)).default([]),
  version_outputs: z.array(z.string().min(1)).default([])
}).strict().refine(
  (setup) => setup.version_inputs.length > 0 || setup.version_file_inputs.length > 0,
  "A runtime setup must name at least one version input"
);
var CiCacheGuardSchema = z.object({
  action: CiActionIdentitySchema,
  hit_output: z.string().min(1),
  path_input: z.string().min(1),
  key_input: z.string().min(1),
  lookup_only_input: z.string().min(1).optional(),
  installed_paths: z.array(z.string().min(1)).min(1),
  lockfiles: z.array(z.string().min(1)).min(1),
  runtime_files: z.array(z.string().min(1)).default([])
}).strict();
var CiCommandSchema = z.object({
  type: z.literal("ci_command"),
  scope: z.literal("repository").default("repository"),
  providers: z.array(CiProviderSchema).default([]),
  tools: z.array(CiToolSchema).default([]),
  min_tools: z.number().int().positive().default(1),
  tool_match_mode: z.enum(["aggregate", "same-execution", "same-workflow"]).default("aggregate"),
  job_required_tools: z.array(z.string().regex(/^[a-z0-9-]+$/)).default([]),
  job_requires_pinned_runtime: z.boolean().default(false),
  runtime_setups: z.array(CiRuntimeSetupSchema).default([]),
  cache_guards: z.array(CiCacheGuardSchema).default([]),
  binding_declarations: z.array(z.string().min(1)).default([]),
  resolve_computed_exit_codes: z.boolean().default(false),
  invocation_grammar: CiInvocationGrammarSchema.default({
    wrappers: [],
    wrapper_options_with_values: []
  }),
  max_files_per_pattern: z.number().int().positive().max(250).optional()
});
var HarnessHookFileSchema = z.object({
  path: z.string().min(1),
  format: z.literal("hooks-json")
}).strict();
var HarnessUnsupportedHookFileSchema = z.object({
  path: z.string().min(1),
  pattern: SourcePatternSchema,
  reason: z.string().min(1)
}).strict();
var jsonPath = z.string().regex(/^[A-Za-z]+(?:\.[A-Za-z]+)*$/);
var HarnessJsonDecisionSchema = z.object({
  path: jsonPath,
  value: z.string().regex(/^[a-z]+$/),
  /** Where the printed object must name the event, if the harness requires that. */
  event_path: jsonPath.optional()
}).strict();
var HarnessBlockingEventSchema = z.object({
  event: z.string().regex(/^[A-Za-z]+$/),
  before: z.enum(["every-prompt", "every-tool-call"]),
  matcher_must_cover_all: z.boolean().default(false),
  json_decisions: z.array(HarnessJsonDecisionSchema).default([])
}).strict();
var HarnessLauncherSchema = z.object({
  executables: z.array(z.string().regex(/^[^\s/]+$/)).default([]),
  arguments: z.array(z.string().min(1)).default([]),
  actions: z.array(z.string().regex(/^[^@\s]+$/)).default([]),
  argument_inputs: z.array(z.string().regex(/^[\w-]+$/)).default([])
}).strict().refine(
  ({ executables, actions }) => executables.length > 0 || actions.length > 0,
  "A harness launcher must name executables or actions"
).refine(
  ({ actions, argument_inputs: inputs }) => inputs.length === 0 || actions.length > 0,
  "Only a harness launcher that names actions can declare argument inputs"
);
var HarnessSchema = z.object({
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
  launchers: z.array(HarnessLauncherSchema).default([])
}).strict();
var PermissionRuleFileSchema = z.object({
  pattern: z.string().min(1),
  format: z.enum(["claude-code-settings", "codex-prefix-rules"])
}).strict();
var PermissionHarnessSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  contract_source: z.string().url(),
  contract_reviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  rule_files: z.array(PermissionRuleFileSchema).min(1)
}).strict();
var RunCapHarnessSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  contract_source: z.string().url(),
  contract_reviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  launchers: z.array(HarnessLauncherSchema).min(1),
  cap_arguments: z.array(z.string().regex(/^--?[a-z][a-z0-9-]*$/)).default([])
}).strict();
var AuthorityActionIdSchema = z.string().regex(/^[a-z]+(?:-[a-z]+)*$/);
var HarnessConfigSchema = z.object({
  type: z.literal("harness_config"),
  scope: z.literal("repository").default("repository"),
  facet: z.enum(["blocking-preflight", "permission-rules", "run-caps"]),
  harnesses: z.array(HarnessSchema).default([]),
  providers: z.array(CiProviderSchema).default([]),
  permission_harnesses: z.array(PermissionHarnessSchema).default([]),
  /** Canonical commands that perform each authority action, from platform adapters. */
  action_commands: z.record(AuthorityActionIdSchema, z.array(z.string().min(1)).min(1)).default({}),
  run_cap_harnesses: z.array(RunCapHarnessSchema).default([]),
  /** Words that show a step counts review or repair rounds. */
  round_terms: z.array(z.string().min(1)).default([]),
  /** Words that show a step names the decision taken at a cap or budget. */
  decision_terms: z.array(z.string().min(1)).default([])
});
var AuthorityMatrixSchema = z.object({
  type: z.literal("authority_matrix"),
  scope: z.literal("platform").default("platform"),
  prompt: z.string().min(1)
});
var MergeRulesSchema = z.object({
  type: z.literal("merge_rules"),
  scope: z.literal("platform").default("platform"),
  declarations: z.array(z.string().min(1)).min(1),
  prompt: z.string().min(1)
});
var containmentComponents = [
  "filesystem_scope",
  "network_egress",
  "credential_placement"
];
var ContainmentSettingsFileSchema = z.object({
  path: z.string().min(1),
  format: z.enum(["json", "toml"]),
  keys: z.record(z.enum(containmentComponents), z.array(z.string().min(1)).min(1))
}).strict();
var ContainmentHarnessSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  contract_source: z.string().url(),
  contract_reviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  settings_files: z.array(ContainmentSettingsFileSchema).min(1)
}).strict();
var DeclaredEnvironmentsSchema = z.object({
  /** The control whose guidance passage lists the environments agents run in. */
  declared_by: z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/),
  /** What makes a passage that list; the loader copies it from the control above. */
  declaration: ContentGroupsSchema.optional(),
  kinds: z.array(z.object({ name: z.string().min(1), terms: z.array(z.string().min(1)).min(1) })).min(1)
}).strict();
var ContainmentSchema = z.object({
  type: z.literal("containment"),
  scope: z.literal("organization").default("organization"),
  prompt: z.string().min(1),
  harnesses: z.array(ContainmentHarnessSchema).default([]),
  environments: DeclaredEnvironmentsSchema.optional()
});
var MaxBytesSchema = z.object({
  type: z.literal("max_bytes"),
  scope: z.literal("repository").default("repository"),
  patterns: z.array(z.string().min(1)).min(1),
  max_bytes: z.number().int().positive()
});
var ManualSchema = z.object({
  type: z.literal("manual"),
  scope: ManualEvidenceScopeSchema.default("organization"),
  prompt: z.string().min(1)
});
var EvidenceCheckSchema = z.discriminatedUnion("type", [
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
  ManualSchema
]);
var RawControlSchema = z.object({
  id: z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/),
  level: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  title: z.string().min(1),
  outcome: z.string().min(1),
  risk: z.string().min(1),
  evidence: z.array(EvidenceCheckSchema).min(1),
  evidence_mode: z.enum(["all", "any"]).default("all"),
  remediation: z.string().min(1),
  references: z.array(z.string().min(1)).default([]),
  allow_attestation: z.boolean().default(false),
  allow_not_applicable: z.boolean().default(false),
  allow_agent_evidence: z.boolean().default(false),
  agent_evidence_scopes: z.array(EvidenceScopeSchema).default([]),
  /** v0.5: a met claim or attestation counts only when it cites how the trend was measured. */
  requires_method: z.boolean().optional()
});
var LegacyRawControlSchema = RawControlSchema.extend({
  allow_attestation: z.boolean().default(true)
});
var ControlFileSchema = z.object({
  dimension: DimensionIdSchema,
  controls: z.array(RawControlSchema).min(1)
});
var LegacyControlFileSchema = z.object({
  dimension: DimensionIdSchema,
  controls: z.array(LegacyRawControlSchema).min(1)
});
var DetectorAdapterExtensionSchema = z.object({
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
  action_commands: z.record(AuthorityActionIdSchema, z.array(z.string().min(1)).min(1)).refine((commands) => Object.keys(commands).length > 0, "Declare at least one action").optional()
}).strict().superRefine((extension, context) => {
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
    extension.action_commands
  ].filter(Boolean).length;
  if (extensionKinds !== 1) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "A detector extension must declare exactly one of patterns, files, covers, terms, required_any_terms, ci_providers, ci_tools, ci_runtime_setups, ci_cache_guards, harnesses, permission_harnesses, run_cap_harnesses, containment_harnesses, declarations, or action_commands"
    });
  }
});
var FindingIdSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
var GuidanceLimitSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  contract_source: z.string().url(),
  contract_reviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** The guidance file names in one directory, first match wins. */
  file_names: z.array(z.string().regex(/^[^/*]+$/)).min(1),
  /** The limit applies to the files from the repository root down to one directory together. */
  max_bytes: z.number().int().positive(),
  /** A tracked setting that raises or lowers the limit. */
  limit_setting: z.object({ path: z.string().min(1), format: z.enum(["json", "toml"]), key: z.string().min(1) }).strict().optional()
}).strict();
var GuidanceEntrySchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  contract_source: z.string().url(),
  contract_reviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Entry files relative to each directory that has canonical guidance. */
  entry_files: z.array(z.string().min(1)).min(1),
  import_syntax: z.literal("at-path"),
  max_import_depth: z.number().int().positive().max(10)
}).strict();
var ToolServerFileSchema = z.object({
  pattern: z.string().min(1),
  format: z.enum(["json", "toml"]),
  servers_key: z.string().min(1)
}).strict();
var PackageLauncherSchema = z.object({
  executable: z.string().regex(/^[^\s/]+$/),
  subcommands: z.array(z.string().min(1)).default([]),
  package_options: z.array(z.string().regex(/^-/)).default([]),
  /** Options that name packages installed beside the one that runs. */
  extra_package_options: z.array(z.string().regex(/^-/)).default([]),
  options_with_values: z.array(z.string().regex(/^-/)).default([]),
  ecosystem: z.enum(["npm", "python", "container"])
}).strict();
var FindingRuleSchema = z.object({
  id: FindingIdSchema,
  type: z.enum([
    "draft_skipped_check",
    "guidance_load_limit",
    "guidance_pointer",
    "tool_server_definitions"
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
  package_launchers: z.array(PackageLauncherSchema).default([])
}).strict();
var FindingExtensionSchema = z.object({
  finding_id: FindingIdSchema,
  declarations: z.array(z.string().min(1)).default([]),
  ci_files: z.array(z.string().min(1)).default([]),
  guidance_limits: z.array(GuidanceLimitSchema).default([]),
  guidance_entries: z.array(GuidanceEntrySchema).default([]),
  tool_server_files: z.array(ToolServerFileSchema).default([]),
  package_launchers: z.array(PackageLauncherSchema).default([])
}).strict();
var DetectorAdapterSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  benchmark_version: z.string().regex(/^\d+\.\d+\.\d+$/),
  ci_invocation_grammar: CiInvocationGrammarSchema.optional(),
  extensions: z.array(DetectorAdapterExtensionSchema).default([]),
  finding_extensions: z.array(FindingExtensionSchema).default([])
}).strict().superRefine((adapter, context) => {
  const extensionCount = adapter.extensions.length + adapter.finding_extensions.length;
  if (extensionCount === 0 && !adapter.ci_invocation_grammar) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "A detector adapter must declare extensions or CI invocation grammar"
    });
  }
});
var DimensionSchema = z.object({
  id: DimensionIdSchema,
  title: z.string().min(1),
  description: z.string().min(1)
});
var FloorsSchema = z.object(
  Object.fromEntries(dimensionIds.map((dimension) => [dimension, LevelSchema]))
);
var ReadinessProfileSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  title: z.string().min(1),
  description: z.string().min(1),
  floors: FloorsSchema,
  /** v0.5: the authority actions this profile needs and the ones it excludes. */
  authority: z.object({
    needs: z.array(AuthorityActionIdSchema).default([]),
    excludes: z.array(AuthorityActionIdSchema).default([])
  }).strict().optional()
});
var AuthorityActionSchema = z.object({
  id: AuthorityActionIdSchema,
  title: z.string().min(1)
}).strict();
var BenchmarkSchema = z.object({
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
    dimension_method: z.literal("consecutive-levels"),
    overall_method: z.literal("sum"),
    maximum_score: z.literal(40),
    readiness_method: z.literal("non-compensating-floors"),
    attestation_counts_as_verified: z.literal(false)
  })
});
var AttestationStatusSchema = z.enum(["met", "not_met", "not_applicable", "unknown"]);
var AttestationSchema = z.object({
  status: AttestationStatusSchema,
  evidence: z.string().min(1),
  owner: z.string().min(1),
  reviewed_at: z.string().date(),
  expires_at: z.string().date()
});
var AttestationV04Schema = AttestationSchema.strict();
var AttestationTargetV04Schema = z.object({
  repository: z.string().min(1)
}).strict();
var AttestationControlIdV04Schema = z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/);
var LegacyAttestationSchema = AttestationSchema.extend({
  expires_at: z.string().date().nullable().default(null)
});
var AttestationFileSchema = z.object({
  benchmark_version: z.string().min(1),
  attestations: z.record(z.string(), AttestationSchema).default({})
});
function targetedAttestationFileSchema(version) {
  return z.object({
    benchmark_version: z.literal(version),
    target: AttestationTargetV04Schema,
    attestations: z.record(AttestationControlIdV04Schema, AttestationV04Schema)
  }).strict();
}
var AttestationFileV04Schema = targetedAttestationFileSchema("0.4.0");
var AuthorityPermissionSchema = z.enum(["permitted", "denied", "unknown"]);
var mergeRulesShape = {
  branch: z.string().min(1).max(200),
  required_checks: z.array(z.string().min(1).max(200)),
  required_approvals: z.number().int().nonnegative(),
  drift_check: z.object({
    enabled: z.boolean(),
    last_success: z.string().datetime().nullable()
  }).strict().optional()
};
var ContainmentStateSchema = z.object({
  state: z.enum(["contained", "open", "unknown"]),
  enforcement: z.enum(["managed-configuration", "hosted-environment", "committed-settings"]),
  enforced_by: z.string().min(1).max(100),
  detail: z.string().min(1).max(300).optional()
}).strict();
var containmentShape = {
  environment: z.string().min(1).max(100),
  components: z.object({
    filesystem_scope: ContainmentStateSchema,
    network_egress: ContainmentStateSchema,
    credential_placement: ContainmentStateSchema
  }).strict()
};
var collectedProvenance = {
  references: z.array(z.string().min(1)).min(1),
  collected_at: z.string().datetime(),
  expires_at: z.string().datetime()
};
var attestedProvenance = {
  evidence: z.string().min(1),
  owner: z.string().min(1),
  reviewed_at: z.string().date(),
  expires_at: z.string().date()
};
var CollectedMergeRulesSchema = z.object({ ...mergeRulesShape, ...collectedProvenance }).strict();
var AttestedMergeRulesSchema = z.object({ ...mergeRulesShape, ...attestedProvenance }).strict();
var CollectedContainmentSchema = z.object({ ...containmentShape, ...collectedProvenance }).strict();
var AttestedContainmentSchema = z.object({ ...containmentShape, ...attestedProvenance }).strict();
var MethodTextSchema = z.string().min(1).max(500);
var TrendMethodSchema = z.object({
  reference: MethodTextSchema,
  denominator: MethodTextSchema,
  exclusions: MethodTextSchema,
  failure_classes: MethodTextSchema,
  unclassified_results: MethodTextSchema,
  corrections: MethodTextSchema,
  trial_count: z.number().int().positive(),
  repeat_metric: MethodTextSchema.optional(),
  grader: MethodTextSchema,
  infrastructure_failures: MethodTextSchema
}).strict();
var AuthorityIdentitySchema = z.string().min(1).max(100).regex(/^[A-Za-z0-9][\w.@/[\] -]*$/u, "Name the identity, not a credential");
var AuthorityActionsSchema = z.record(AuthorityActionIdSchema, AuthorityPermissionSchema).refine((actions) => Object.keys(actions).length > 0, "Record at least one action");
var AttestedAuthoritySchema = z.object({
  agent_identity: AuthorityIdentitySchema,
  actions: AuthorityActionsSchema,
  evidence: z.string().min(1),
  owner: z.string().min(1),
  reviewed_at: z.string().date(),
  expires_at: z.string().date()
}).strict();
var AttestationFileV05Schema = targetedAttestationFileSchema("0.5.0").extend({
  attestations: z.record(
    AttestationControlIdV04Schema,
    AttestationV04Schema.extend({ method: TrendMethodSchema.optional() })
  ),
  authority: AttestedAuthoritySchema.optional(),
  merge_rules: z.array(AttestedMergeRulesSchema).min(1).optional(),
  containment: z.array(AttestedContainmentSchema).min(1).optional()
});
var LegacyAttestationFileSchema = z.object({
  benchmark_version: z.string().min(1),
  attestations: z.record(z.string(), LegacyAttestationSchema).default({})
});
var AgentEvidenceClaimSchema = z.object({
  status: z.enum(["met", "not_met", "unknown"]),
  scope: z.enum(["platform", "organization", "outcome"]),
  summary: z.string().min(1),
  references: z.array(z.string().min(1)).min(1),
  collected_at: z.string().datetime(),
  expires_at: z.string().datetime(),
  error: z.string().min(1).nullable().default(null)
}).strict().superRefine((claim, context) => {
  if (claim.error && claim.status !== "unknown") {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "A claim with an error must have unknown status",
      path: ["status"]
    });
  }
});
var AgentEvidenceFileSchema = z.object({
  schema_version: z.literal("0.2.0"),
  benchmark_version: z.literal("0.2.0"),
  target: z.object({
    repository: z.string().min(1),
    git_head: z.string().min(1).nullable()
  }).strict(),
  collector: z.object({
    name: z.string().min(1),
    version: z.string().min(1)
  }).strict(),
  claims: z.record(z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/), AgentEvidenceClaimSchema)
}).strict();
var ModernClaimSchema = z.object({
  status: z.enum(["met", "not_met", "unknown"]),
  scope: EvidenceScopeSchema,
  summary: z.string().min(1),
  references: z.array(z.string().min(1)).min(1),
  collected_at: z.string().datetime(),
  expires_at: z.string().datetime(),
  error: z.string().min(1).nullable().default(null)
}).strict();
function refineModernClaim(claim, context) {
  if (claim.error && claim.status !== "unknown") {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "A claim with an error must have unknown status",
      path: ["status"]
    });
  }
  if (claim.scope === "repository" && claim.references.some((reference) => !reference.startsWith("repo:"))) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Repository claims must use repo:<tracked-path>[#Lx-Ly] references",
      path: ["references"]
    });
  }
}
var AgentEvidenceClaimV03Schema = ModernClaimSchema.superRefine(refineModernClaim);
var AgentEvidenceClaimV05Schema = ModernClaimSchema.extend({
  method: TrendMethodSchema.optional()
}).superRefine(refineModernClaim);
function modernAgentEvidenceFileSchema(version) {
  return z.object({
    schema_version: z.literal(version),
    benchmark_version: z.literal(version),
    target: z.object({
      repository: z.string().min(1),
      git_head: z.string().min(1)
    }).strict(),
    collector: z.object({
      name: z.string().min(1),
      version: z.string().min(1)
    }).strict(),
    claims: z.record(z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/), AgentEvidenceClaimV03Schema)
  }).strict();
}
var AgentEvidenceFileV03Schema = modernAgentEvidenceFileSchema("0.3.0");
var AgentEvidenceFileV04Schema = modernAgentEvidenceFileSchema("0.4.0");
var HarnessSessionSchema = z.object({
  harness: z.string().regex(/^[a-z0-9-]+$/).optional(),
  entry_path: z.string().min(1).default("interactive"),
  collected_at: z.string().datetime(),
  expires_at: z.string().datetime(),
  project_settings_trusted: z.boolean(),
  effective_hooks: z.array(z.object({ event: z.string().min(1), command: z.string().min(1) }).strict()).default([]),
  effective_permission_rules: z.object({
    allow: z.array(z.string().min(1)).default([]),
    ask: z.array(z.string().min(1)).default([]),
    deny: z.array(z.string().min(1)).default([])
  }).strict().optional()
}).strict();
var CollectedAuthoritySchema = z.object({
  agent_identity: AuthorityIdentitySchema,
  actions: AuthorityActionsSchema,
  references: z.array(z.string().min(1)).min(1),
  collected_at: z.string().datetime(),
  expires_at: z.string().datetime()
}).strict();
var AgentEvidenceFileV05Schema = modernAgentEvidenceFileSchema("0.5.0").extend({
  claims: z.record(z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/), AgentEvidenceClaimV05Schema),
  sessions: z.array(HarnessSessionSchema).default([]),
  authority: CollectedAuthoritySchema.optional(),
  merge_rules: z.array(CollectedMergeRulesSchema).min(1).optional(),
  containment: z.array(CollectedContainmentSchema).min(1).optional()
});

// src/load.ts
var packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
var defaultBenchmarkRoot = join(packageRoot, "benchmark", "v0.5");
async function readYaml(path) {
  return parse(await readFile(path, "utf8"));
}
async function loadBenchmark(root = defaultBenchmarkRoot) {
  const benchmark = BenchmarkSchema.parse(await readYaml(join(root, "benchmark.yaml")));
  const controlPaths = await fg("controls/*.yaml", { cwd: root, absolute: true, onlyFiles: true });
  const controls = [];
  for (const path of controlPaths.sort()) {
    const file = benchmark.version === "0.1.0" ? LegacyControlFileSchema.parse(await readYaml(path)) : ControlFileSchema.parse(await readYaml(path));
    controls.push(...file.controls.map((control) => ({ ...control, dimension: file.dimension })));
  }
  const adapterPaths = await fg("adapters/*.yaml", {
    cwd: root,
    absolute: true,
    onlyFiles: true
  });
  for (const path of adapterPaths.sort()) {
    const adapter = DetectorAdapterSchema.parse(await readYaml(path));
    applyDetectorAdapter(benchmark, controls, adapter);
  }
  linkEnvironmentDeclarations(controls);
  validateCatalog(benchmark, controls);
  return { benchmark, controls };
}
function linkEnvironmentDeclarations(controls) {
  for (const control of controls) {
    for (const check of control.evidence) {
      if (check.type !== "containment" || !check.environments) continue;
      const { declared_by: declaredBy } = check.environments;
      const declaration = controls.find(({ id }) => id === declaredBy)?.evidence.find((candidate) => candidate.type === "content_groups");
      if (!declaration) {
        throw new Error(`${control.id} names ${declaredBy}, which has no content_groups evidence`);
      }
      check.environments.declaration = declaration;
    }
  }
}
function applyDetectorAdapter(benchmark, controls, adapter) {
  if (adapter.benchmark_version !== benchmark.version) {
    throw new Error(
      `Detector adapter ${adapter.id} targets ${adapter.benchmark_version}, not ${benchmark.version}`
    );
  }
  applyFindingExtensions(benchmark, adapter);
  if (adapter.ci_invocation_grammar) {
    for (const control of controls) {
      for (const check of control.evidence) {
        if (check.type !== "ci_command") continue;
        check.invocation_grammar = {
          wrappers: [
            ...new Map(
              [...check.invocation_grammar.wrappers, ...adapter.ci_invocation_grammar.wrappers].map(
                (wrapper) => [JSON.stringify(wrapper), wrapper]
              )
            ).values()
          ],
          wrapper_options_with_values: [
            .../* @__PURE__ */ new Set([
              ...check.invocation_grammar.wrapper_options_with_values,
              ...adapter.ci_invocation_grammar.wrapper_options_with_values
            ])
          ]
        };
      }
    }
  }
  for (const extension of adapter.extensions) {
    const control = controls.find(({ id }) => id === extension.control_id);
    if (!control) {
      throw new Error(`Detector adapter ${adapter.id} references unknown ${extension.control_id}`);
    }
    const check = control.evidence[extension.evidence_index];
    if (!check) {
      throw new Error(
        `Detector adapter ${adapter.id} references missing evidence index ${extension.evidence_index} on ${control.id}`
      );
    }
    if (extension.patterns) {
      if (!("patterns" in check)) {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add patterns to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      check.patterns = [.../* @__PURE__ */ new Set([...check.patterns, ...extension.patterns])];
    }
    if (extension.files) {
      if (!("files" in check)) {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add files to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      check.files = [.../* @__PURE__ */ new Set([...check.files, ...extension.files])];
    }
    if (extension.covers) {
      if (check.type !== "ownership_map" || !check.covers) {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add covered paths to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      check.covers = [.../* @__PURE__ */ new Set([...check.covers, ...extension.covers])];
    }
    if (extension.terms) {
      if (check.type !== "content_terms") {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add terms to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      check.terms = [.../* @__PURE__ */ new Set([...check.terms, ...extension.terms])];
    }
    if (extension.required_any_terms) {
      if (check.type !== "content_terms") {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add required terms to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      check.required_any_terms = [
        .../* @__PURE__ */ new Set([...check.required_any_terms ?? [], ...extension.required_any_terms])
      ];
    }
    if (extension.ci_providers) {
      if (check.type !== "ci_command" && check.type !== "harness_config") {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add CI providers to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      const providers = new Map(check.providers.map((provider) => [provider.id, provider]));
      for (const extensionProvider of extension.ci_providers) {
        const provider = providers.get(extensionProvider.id);
        providers.set(extensionProvider.id, {
          id: extensionProvider.id,
          files: [.../* @__PURE__ */ new Set([...provider?.files ?? [], ...extensionProvider.files])]
        });
      }
      check.providers = [...providers.values()];
    }
    if (extension.ci_tools) {
      if (check.type !== "ci_command") {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add CI tools to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      const tools = new Map(check.tools.map((tool) => [tool.id, tool]));
      for (const extensionTool of extension.ci_tools) {
        const tool = tools.get(extensionTool.id);
        tools.set(extensionTool.id, {
          id: extensionTool.id,
          commands: [
            ...new Map(
              [...tool?.commands ?? [], ...extensionTool.commands].map((command) => [
                JSON.stringify(command),
                command
              ])
            ).values()
          ],
          standalone_executables: [
            .../* @__PURE__ */ new Set([
              ...tool?.standalone_executables ?? [],
              ...extensionTool.standalone_executables
            ])
          ],
          actions: [.../* @__PURE__ */ new Set([...tool?.actions ?? [], ...extensionTool.actions])],
          prohibited_arguments: [
            .../* @__PURE__ */ new Set([
              ...tool?.prohibited_arguments ?? [],
              ...extensionTool.prohibited_arguments
            ])
          ],
          prohibited_argument_sequences: [
            ...new Map(
              [
                ...tool?.prohibited_argument_sequences ?? [],
                ...extensionTool.prohibited_argument_sequences
              ].map((sequence) => [JSON.stringify(sequence), sequence])
            ).values()
          ],
          requires_final_exit_status: (tool?.requires_final_exit_status ?? false) || extensionTool.requires_final_exit_status
        });
      }
      check.tools = [...tools.values()];
    }
    if (extension.ci_runtime_setups) {
      if (check.type !== "ci_command") {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add CI runtime setups to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      check.runtime_setups = uniqueByJson([
        ...check.runtime_setups,
        ...extension.ci_runtime_setups
      ]);
    }
    if (extension.ci_cache_guards) {
      if (check.type !== "ci_command") {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add CI cache guards to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      check.cache_guards = uniqueByJson([...check.cache_guards, ...extension.ci_cache_guards]);
    }
    if (extension.harnesses) {
      if (check.type !== "harness_config") {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add harnesses to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      check.harnesses = mergeHarnesses(adapter.id, check.harnesses, extension.harnesses);
    }
    if (extension.permission_harnesses) {
      if (check.type !== "harness_config") {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add permission harnesses to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      check.permission_harnesses = mergeHarnesses(
        adapter.id,
        check.permission_harnesses,
        extension.permission_harnesses
      );
    }
    if (extension.run_cap_harnesses) {
      if (check.type !== "harness_config") {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add run-cap harnesses to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      check.run_cap_harnesses = mergeHarnesses(
        adapter.id,
        check.run_cap_harnesses,
        extension.run_cap_harnesses
      );
    }
    if (extension.containment_harnesses) {
      if (check.type !== "containment") {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add containment harnesses to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      check.harnesses = mergeHarnesses(
        adapter.id,
        check.harnesses,
        extension.containment_harnesses
      );
    }
    if (extension.declarations) {
      if (check.type !== "merge_rules") {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add declaration files to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      check.declarations = [.../* @__PURE__ */ new Set([...check.declarations, ...extension.declarations])];
    }
    if (extension.action_commands) {
      if (check.type !== "harness_config") {
        throw new Error(
          `Detector adapter ${adapter.id} cannot add action commands to ${control.id} evidence ${extension.evidence_index}`
        );
      }
      for (const [action, commands] of Object.entries(extension.action_commands)) {
        check.action_commands[action] = [
          .../* @__PURE__ */ new Set([...check.action_commands[action] ?? [], ...commands])
        ];
      }
    }
  }
}
function applyFindingExtensions(benchmark, adapter) {
  for (const extension of adapter.finding_extensions) {
    const finding = benchmark.findings?.find(({ id }) => id === extension.finding_id);
    if (!finding) {
      throw new Error(
        `Detector adapter ${adapter.id} references unknown finding ${extension.finding_id}`
      );
    }
    finding.declarations = [.../* @__PURE__ */ new Set([...finding.declarations, ...extension.declarations])];
    finding.ci_files = [.../* @__PURE__ */ new Set([...finding.ci_files, ...extension.ci_files])];
    finding.guidance_limits = mergeHarnesses(
      adapter.id,
      finding.guidance_limits,
      extension.guidance_limits
    );
    finding.guidance_entries = mergeHarnesses(
      adapter.id,
      finding.guidance_entries,
      extension.guidance_entries
    );
    finding.tool_server_files = uniqueByJson([
      ...finding.tool_server_files,
      ...extension.tool_server_files
    ]);
    finding.package_launchers = uniqueByJson([
      ...finding.package_launchers,
      ...extension.package_launchers
    ]);
  }
}
function mergeHarnesses(adapterId, current, added) {
  const harnesses = new Map(current.map((harness) => [harness.id, harness]));
  for (const harness of added) {
    const existing = harnesses.get(harness.id);
    if (existing && JSON.stringify(existing) !== JSON.stringify(harness)) {
      throw new Error(`Detector adapter ${adapterId} redefines harness ${harness.id}`);
    }
    harnesses.set(harness.id, harness);
  }
  return [...harnesses.values()];
}
function uniqueByJson(values) {
  return [...new Map(values.map((value) => [JSON.stringify(value), value])).values()];
}
function parseAttestationFile(rawFile, benchmarkVersion) {
  switch (benchmarkVersion) {
    case "0.1.0":
      return LegacyAttestationFileSchema.parse(rawFile);
    case "0.4.0":
      return AttestationFileV04Schema.parse(rawFile);
    case "0.5.0":
      return AttestationFileV05Schema.parse(rawFile);
    default:
      return AttestationFileSchema.parse(rawFile);
  }
}
async function loadAttestations(path, benchmarkVersion, options = {}) {
  try {
    const rawFile = await readYaml(path);
    const artifactVersion = versionField(rawFile, "benchmark_version");
    if (artifactVersion && handleVersionMismatch(
      "Attestation",
      path,
      artifactVersion,
      benchmarkVersion,
      "init --force",
      options
    )) {
      return null;
    }
    const file = parseAttestationFile(rawFile, benchmarkVersion);
    if (file.benchmark_version !== benchmarkVersion) {
      throw new Error(
        `Attestation benchmark version ${file.benchmark_version} does not match ${benchmarkVersion}`
      );
    }
    return file;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
async function loadAgentEvidence(path, benchmarkVersion, options = {}) {
  try {
    const rawFile = await readYaml(path);
    const artifactVersion = versionField(rawFile, "benchmark_version");
    const schemaVersion = versionField(rawFile, "schema_version");
    const mismatchedVersion = [artifactVersion, schemaVersion].find(
      (version) => version && version !== benchmarkVersion
    );
    if (mismatchedVersion && handleVersionMismatch(
      "Agent evidence",
      path,
      mismatchedVersion,
      benchmarkVersion,
      "init-evidence --force",
      options
    )) {
      return null;
    }
    const file = (() => {
      if (benchmarkVersion === "0.2.0") return AgentEvidenceFileSchema.parse(rawFile);
      if (benchmarkVersion === "0.3.0") return AgentEvidenceFileV03Schema.parse(rawFile);
      if (benchmarkVersion === "0.4.0") return AgentEvidenceFileV04Schema.parse(rawFile);
      if (benchmarkVersion === "0.5.0") return AgentEvidenceFileV05Schema.parse(rawFile);
      throw new Error(`Agent evidence bundles are unsupported for benchmark ${benchmarkVersion}`);
    })();
    if (file.benchmark_version !== benchmarkVersion) {
      throw new Error(
        `Agent evidence benchmark version ${file.benchmark_version} does not match ${benchmarkVersion}`
      );
    }
    return file;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
function versionField(value, field) {
  if (!value || typeof value !== "object" || !(field in value)) return null;
  const version = value[field];
  return typeof version === "string" ? version : null;
}
function handleVersionMismatch(label, path, artifactVersion, benchmarkVersion, regenerateCommand, options) {
  if (artifactVersion === benchmarkVersion) return false;
  const mismatch = `${label} file ${path} targets ADRB v${artifactVersion}, not v${benchmarkVersion}`;
  if (!options.ignoreVersionMismatch) {
    throw new Error(
      `${mismatch}. Regenerate it with \`agentic-scorecard ${regenerateCommand}\` or pass a v${benchmarkVersion} file.`
    );
  }
  options.onWarning?.(
    `Ignored auto-loaded ${label.toLowerCase()} file ${path} because it targets ADRB v${artifactVersion}, not v${benchmarkVersion}. Regenerate it with \`agentic-scorecard ${regenerateCommand}\` before relying on its claims.`
  );
  return true;
}
var ciCommandV05Versions = /* @__PURE__ */ new Set(["0.5.0"]);
function validateCiCommandExtensions(benchmark, controlId, check) {
  const usesV05Semantics = check.tools.some(
    ({ commands }) => commands.some(({ resolve_computed_exit_codes: resolves }) => resolves)
  ) || check.tool_match_mode === "same-workflow" || check.job_required_tools.length > 0 || check.job_requires_pinned_runtime || check.runtime_setups.length > 0 || check.cache_guards.length > 0 || check.binding_declarations.length > 0 || check.resolve_computed_exit_codes;
  if (usesV05Semantics && !ciCommandV05Versions.has(benchmark.version)) {
    throw new Error(
      `${controlId} uses CI evidence rules introduced in v0.5, which would change benchmark ${benchmark.version}`
    );
  }
  const toolIds = new Set(check.tools.map(({ id }) => id));
  const unknownTool = check.job_required_tools.find((id) => !toolIds.has(id));
  if (unknownTool) {
    throw new Error(`${controlId} requires an undefined CI tool in every job: ${unknownTool}`);
  }
  const usesJobRequirements = check.job_required_tools.length > 0 || check.job_requires_pinned_runtime;
  if (usesJobRequirements && check.tool_match_mode !== "same-workflow") {
    throw new Error(`${controlId} sets job requirements outside the same-workflow match mode`);
  }
  if (check.job_requires_pinned_runtime && check.runtime_setups.length === 0) {
    throw new Error(`${controlId} requires a pinned runtime without a runtime setup adapter`);
  }
}
function validateHarnessConfig(benchmark, controlId, check) {
  if (!ciCommandV05Versions.has(benchmark.version)) {
    throw new Error(
      `${controlId} uses the harness_config evidence type introduced in v0.5, which would change benchmark ${benchmark.version}`
    );
  }
  if (check.facet === "blocking-preflight" && check.harnesses.length === 0) {
    throw new Error(`${controlId} defines a harness_config collector without a harness adapter`);
  }
  if (check.facet === "run-caps") validateRunCaps(controlId, check);
  if (check.facet === "permission-rules") {
    if (check.permission_harnesses.length === 0) {
      throw new Error(
        `${controlId} defines a harness permission-rules collector without a harness adapter`
      );
    }
    const actions = new Set((benchmark.authority_actions ?? []).map(({ id }) => id));
    const unknownAction = Object.keys(check.action_commands).find((id) => !actions.has(id));
    if (unknownAction) {
      throw new Error(
        `${controlId} maps commands for an undefined authority action: ${unknownAction}`
      );
    }
  }
}
function validateRunCaps(controlId, check) {
  if (check.run_cap_harnesses.length === 0 || check.providers.length === 0) {
    throw new Error(
      `${controlId} defines a harness run-caps collector without harness and CI provider adapters`
    );
  }
  if (check.round_terms.length === 0 || check.decision_terms.length === 0) {
    throw new Error(
      `${controlId} defines a harness run-caps collector without round and decision terms`
    );
  }
}
function validateAuthorityMatrix(benchmark, control) {
  if (!ciCommandV05Versions.has(benchmark.version)) {
    throw new Error(
      `${control.id} uses the authority_matrix evidence type introduced in v0.5, which would change benchmark ${benchmark.version}`
    );
  }
  validateAuthorityActions(benchmark, control.id);
  const matrices = control.evidence.filter(({ type }) => type === "authority_matrix");
  const others = control.evidence.filter(
    (check) => check.type !== "authority_matrix" && !(check.type === "harness_config" && check.facet === "permission-rules")
  );
  if (matrices.length !== 1 || others.length > 0 || control.evidence_mode !== "all") {
    throw new Error(
      `${control.id} must combine one authority_matrix check with harness permission rules only`
    );
  }
  if (control.allow_attestation || control.allow_agent_evidence) {
    throw new Error(
      `${control.id} takes an authority record, not a status claim or attestation, because its result is profile-bound`
    );
  }
}
function validateAuthorityActions(benchmark, controlId) {
  const actions = benchmark.authority_actions ?? [];
  if (actions.length === 0) {
    throw new Error(`${controlId} needs authority actions declared in the benchmark`);
  }
  const actionIds = new Set(actions.map(({ id }) => id));
  if (actionIds.size !== actions.length) {
    throw new Error("Benchmark declares duplicate authority actions");
  }
  for (const profile of benchmark.readiness_profiles) {
    if (!profile.authority) {
      throw new Error(`Profile ${profile.id} does not declare the authority actions it needs`);
    }
    const listed = [...profile.authority.needs, ...profile.authority.excludes];
    const unknown = listed.find((id) => !actionIds.has(id));
    if (unknown) throw new Error(`Profile ${profile.id} names unknown authority action ${unknown}`);
    if (new Set(listed).size !== listed.length) {
      throw new Error(`Profile ${profile.id} both needs and excludes an authority action`);
    }
  }
}
function refuseV05RulesInOlderCatalogs(benchmark, controls) {
  if (ciCommandV05Versions.has(benchmark.version)) return;
  const refuse = (subject) => {
    throw new Error(
      `${subject} introduced in v0.5, which would change benchmark ${benchmark.version}`
    );
  };
  if (benchmark.findings) refuse("The benchmark declares report-only findings");
  for (const control of controls) {
    if (control.requires_method) refuse(`${control.id} requires a trend method, a rule`);
    const rule = control.evidence.map(v05RuleOf).find((found) => found !== null);
    if (rule) refuse(`${control.id} ${rule}`);
  }
}
function v05RuleOf(check) {
  switch (check.type) {
    case "merge_rules":
    case "containment":
      return `uses the ${check.type} evidence type`;
    case "ownership_map":
      return check.covers ? "uses ownership path coverage" : null;
    case "content_groups":
      return check.groups.some((group) => group.allow_negated) ? "counts negated statements, a rule" : null;
    default:
      return null;
  }
}
function validateRecordChecks(control) {
  const recordChecks = control.evidence.filter(
    ({ type }) => type === "merge_rules" || type === "containment"
  );
  if (recordChecks.length === 0) return;
  const others = control.evidence.filter((check) => !recordChecks.includes(check));
  const claimable = control.allow_agent_evidence || control.allow_attestation;
  if (recordChecks.length > 1 || control.evidence_mode !== "all" || others.some(({ type }) => type !== "manual") || claimable !== others.length > 0) {
    throw new Error(
      `${control.id} must combine one platform record check with manual checks only, and accept claims only for those`
    );
  }
}
function validateFindings(benchmark) {
  const findings = benchmark.findings ?? [];
  if (new Set(findings.map(({ id }) => id)).size !== findings.length) {
    throw new Error("Benchmark declares duplicate findings");
  }
  const needs = {
    draft_skipped_check: ["declarations", "ci_files"],
    guidance_load_limit: ["guidance_limits"],
    guidance_pointer: ["canonical_guidance", "guidance_entries"],
    tool_server_definitions: ["tool_server_files", "package_launchers"]
  };
  for (const finding of findings) {
    const missing = needs[finding.type].find((field) => finding[field].length === 0);
    if (missing) throw new Error(`Finding ${finding.id} has no ${missing}; add an adapter`);
  }
}
function validateCatalog(benchmark, controls) {
  refuseV05RulesInOlderCatalogs(benchmark, controls);
  validateFindings(benchmark);
  const ids = /* @__PURE__ */ new Set();
  for (const control of controls) {
    if (ids.has(control.id)) throw new Error(`Duplicate control id: ${control.id}`);
    ids.add(control.id);
    if (["0.2.0", "0.3.0", "0.4.0", "0.5.0"].includes(benchmark.version) && control.evidence.some(({ type }) => type === "content_any" || type === "content_all")) {
      throw new Error(
        `${control.id} uses a legacy broad content collector in benchmark ${benchmark.version}`
      );
    }
    const manualScopes = control.evidence.filter(({ type }) => type === "manual").map(({ scope }) => scope);
    const allowedAgentScopes = control.agent_evidence_scopes.length > 0 ? control.agent_evidence_scopes : manualScopes;
    if (control.allow_agent_evidence && allowedAgentScopes.length === 0) {
      throw new Error(`${control.id} allows agent evidence without an eligible evidence scope`);
    }
    if (!control.allow_agent_evidence && control.agent_evidence_scopes.length > 0) {
      throw new Error(`${control.id} declares agent evidence scopes but does not allow it`);
    }
    if (benchmark.version === "0.2.0" && control.agent_evidence_scopes.some((scope) => scope === "repository")) {
      throw new Error(`${control.id} changes immutable v0.2 repository evidence semantics`);
    }
    if (["0.2.0", "0.3.0", "0.4.0", "0.5.0"].includes(benchmark.version) && control.allow_attestation && !control.evidence.some(({ type }) => type === "manual")) {
      throw new Error(`${control.id} allows attestation for repository-detected evidence`);
    }
    if (control.evidence.some(({ type }) => type === "authority_matrix")) {
      validateAuthorityMatrix(benchmark, control);
    }
    validateRecordChecks(control);
    if (control.evidence_mode === "any" && control.evidence.length < 2) {
      throw new Error(`${control.id} uses alternative evidence without multiple evidence checks`);
    }
    for (const check of control.evidence) {
      if (check.type === "content_terms" && check.min_terms > check.terms.length) {
        throw new Error(`${control.id} requires more content terms than it defines`);
      }
      if (check.type === "ci_command" && check.providers.length === 0) {
        throw new Error(`${control.id} defines a CI command collector without a provider adapter`);
      }
      if (check.type === "ci_command" && check.tools.length === 0) {
        throw new Error(`${control.id} defines a CI command collector without a tool adapter`);
      }
      if (check.type === "ci_command" && check.min_tools > check.tools.length) {
        throw new Error(`${control.id} requires more CI tools than it defines`);
      }
      if (check.type === "ci_command") validateCiCommandExtensions(benchmark, control.id, check);
      if (check.type === "harness_config") validateHarnessConfig(benchmark, control.id, check);
      if (check.type === "harness_config" && check.facet === "permission-rules" && !control.evidence.some(({ type }) => type === "authority_matrix")) {
        throw new Error(`${control.id} reads harness permission rules without an authority matrix`);
      }
      if (check.type === "content_groups") {
        const groupIds = check.groups.map(({ id }) => id);
        if (new Set(groupIds).size !== groupIds.length) {
          throw new Error(`${control.id} defines duplicate semantic evidence groups`);
        }
        if (check.min_groups > check.groups.length) {
          throw new Error(`${control.id} requires more semantic groups than it defines`);
        }
      }
    }
  }
  const benchmarkDimensions = benchmark.dimensions.map(({ id }) => id);
  if (benchmarkDimensions.join(",") !== dimensionIds.join(",")) {
    throw new Error("Benchmark dimensions must use the canonical order and complete dimension set");
  }
  for (const dimension of dimensionIds) {
    for (const level of [1, 2, 3, 4]) {
      const count = controls.filter(
        (control) => control.dimension === dimension && control.level === level
      ).length;
      if (count === 0) throw new Error(`Dimension ${dimension} has no level ${level} control`);
    }
  }
}

// src/report.ts
var statusIcon = {
  met: "PASS",
  not_met: "FAIL",
  unknown: "UNKNOWN",
  not_applicable: "N/A"
};
function controlScope(control) {
  if (control.confidence === "repository-detected") return "repository";
  if (control.confidence === "agent-collected" && control.agent_evidence?.status === "met") {
    return control.agent_evidence.scope;
  }
  const establishedEvidence = control.evidence.find(({ status }) => status === "met");
  if (establishedEvidence) return establishedEvidence.scope;
  return control.evidence.find(({ scope }) => scope !== "repository")?.scope ?? "repository";
}
function safeText(value) {
  return value.replace(/\s+/g, " ").replace(/([\\`*_[\]<>|])/g, "\\$1");
}
function sentence(value) {
  const safe = safeText(value);
  return /[.!?]$/.test(safe) ? safe : `${safe}.`;
}
function references(values) {
  return values.map((value) => `\`${value.replaceAll("`", "'").replace(/\s+/g, " ")}\``).join(", ");
}
function evidenceLabel(evidence) {
  if (!evidence.enforcement) {
    return evidence.confirmed_by ? ` (${evidence.confirmed_by} record)` : "";
  }
  if (evidence.confirmed_by) {
    return ` (${evidence.enforcement}, confirmed by ${evidence.confirmed_by} session evidence)`;
  }
  return evidence.status === "unknown" ? ` (${evidence.enforcement}, declared default)` : ` (${evidence.enforcement})`;
}
function evidenceLines(control) {
  const lines = control.evidence.flatMap((evidence) => {
    const evidenceReferences = evidence.references.length > 0 ? ` References: ${references(evidence.references)}.` : "";
    return `- **${evidence.scope}/${evidence.type}:** ${evidence.status}${evidenceLabel(evidence)} \u2014 ${sentence(evidence.summary)}${evidenceReferences}`;
  });
  if (control.agent_evidence) {
    lines.push(
      `- **Agent-collected:** ${control.agent_evidence.status} \u2014 ${sentence(control.agent_evidence.summary)} References: ${references(control.agent_evidence.references)}.`
    );
  }
  if (control.attestation) {
    lines.push(
      `- **Human-attested:** ${control.attestation.status} \u2014 ${references([control.attestation.evidence])} (owner: ${safeText(control.attestation.owner)}; reviewed: ${control.attestation.reviewed_at}).`
    );
  }
  if (control.agent_evidence && control.attestation && control.agent_evidence.status !== "unknown" && control.attestation.status !== "unknown" && control.agent_evidence.status !== control.attestation.status) {
    lines.push(
      "- **Conflict:** agent-collected and human-attested statuses disagree; fail closed."
    );
  }
  return lines;
}
function confidenceRule(control) {
  if (controlLevelConfidence(control) !== "none") return "";
  return control.evidence_mode === "any" ? " \u2014 one evidence alternative must pass" : " \u2014 all required evidence checks must pass";
}
function controlLevelConfidence(control) {
  return control.status === "unknown" ? "none" : control.confidence;
}
function appendControlDetails(lines, heading, controls, showCheckSummary) {
  lines.push("", `## ${heading}`, "");
  if (controls.length === 0) {
    lines.push("None.");
    return;
  }
  for (const control of controls) {
    const establishedChecks = control.evidence.filter(({ status }) => status === "met").length;
    const blockingChecks = control.evidence.flatMap(
      ({ scope, status, type }, index) => status === "met" ? [] : [`#${index + 1} ${scope}/${type}`]
    );
    const blockingSummary = blockingChecks.map((check) => `\`${check}\``).join(", ");
    const checkSummary = control.evidence_mode === "any" ? `Alternative evidence checks established: ${establishedChecks}/${control.evidence.length}; one required.` : `Required evidence checks established: ${establishedChecks}/${control.evidence.length}.`;
    const blockingLabel = control.evidence_mode === "any" ? "Unresolved alternatives" : "Blocking checks";
    const confidenceExplanation = confidenceRule(control);
    lines.push(
      `### ${statusIcon[control.status]} ${control.id} \u2014 ${control.title}`,
      "",
      `**Risk:** ${control.risk}`,
      "",
      `**Improve:** ${control.remediation}`,
      "",
      ...showCheckSummary ? [
        checkSummary,
        ...blockingChecks.length > 0 ? [`${blockingLabel}: ${blockingSummary}.`] : [],
        `Control confidence: ${controlLevelConfidence(control)}${confidenceExplanation}.`
      ] : [`Evidence confidence: ${control.confidence}.`],
      "",
      ...evidenceLines(control),
      ""
    );
  }
}
function authorityPlatformCell(row) {
  if (row.platform === "unknown") return "unknown";
  const until = row.platform_expires_at ? `, until ${row.platform_expires_at}` : "";
  return `${row.platform} (${row.platform_source ?? "unknown source"}${until})`;
}
function authorityHarnessCell(row) {
  const confirmation = (disposition) => disposition === "confirmed" ? "session-confirmed" : "declared default";
  let cell;
  if (row.harness_denies === "unsupported" || row.harness_blocks === "unsupported") {
    cell = "rules not parsed";
  } else if (row.harness_denies !== "none") {
    cell = `denied (${confirmation(row.harness_denies)})`;
  } else if (row.harness_blocks !== "none") {
    cell = `partly denied (${confirmation(row.harness_blocks)})`;
  } else {
    cell = row.harness_rules.length > 0 ? "not denied" : "\u2014";
  }
  return row.harness_rules.length > 0 ? `${cell}: ${row.harness_rules.map((rule) => safeText(rule)).join("; ")}` : cell;
}
function authorityProfileCell(profile, action) {
  let role;
  if (profile.needs.includes(action)) role = "needed";
  else if (profile.excludes.includes(action)) role = "excluded";
  else return "\u2014";
  if (profile.failing.some((entry) => entry.action === action)) return `${role}: FAIL`;
  if (profile.unresolved.some((entry) => entry.action === action)) return `${role}: UNKNOWN`;
  return `${role}: PASS`;
}
function authorityLines(control) {
  const authority = control.authority;
  if (!authority) return [];
  const target = authority.profiles.find(({ id }) => id === authority.target_profile);
  if (!target) return [];
  const others = authority.profiles.filter(({ id }) => id !== target.id).map(({ id, status }) => `${id} ${statusIcon[status]}`).join(", ");
  const reasons = [...target.failing, ...target.unresolved].map(
    ({ action, reason }) => `- **${action}:** ${sentence(reason)}`
  );
  const identity = authority.agent_identity ? `Agent identity: \`${authority.agent_identity.replaceAll("`", "'")}\`.` : "Agent identity: not recorded.";
  return [
    "",
    `## Agent authority (${control.id})`,
    "",
    `${identity} Judged for \`${target.id}\`: **${statusIcon[target.status]}**. Other profiles: ${others}.`,
    "",
    `| Action | Platform | Harness rules | ${target.id} |`,
    "| --- | --- | --- | --- |",
    ...authority.actions.map(
      (row) => `| ${row.action} \u2014 ${safeText(row.title)} | ${authorityPlatformCell(row)} | ${authorityHarnessCell(row)} | ${authorityProfileCell(target, row.action)} |`
    ),
    "",
    ...reasons,
    ...reasons.length > 0 ? [""] : [],
    "> Each profile is judged against the actions it needs and excludes. Harness rules count only as session-level, harness-enforced settings, never as platform enforcement."
  ];
}
var findingLabels = {
  present: "FOUND",
  absent: "NOT FOUND",
  unknown: "UNKNOWN"
};
function findingLines(findings) {
  if (!findings) return [];
  return [
    "",
    "## Report-only findings",
    "",
    "> Findings never change a control, the score or a readiness floor.",
    "",
    ...findings.flatMap((finding) => [
      `- **${findingLabels[finding.status]}: ${finding.title}** (\`${finding.id}\`). ${sentence(finding.summary)}`,
      ...finding.details.map((detail) => `  - ${safeText(detail)}`),
      ...finding.status === "present" ? [`  - Risk: ${finding.risk}`, `  - Improve: ${finding.remediation}`] : []
    ])
  ];
}
function toMarkdown(report) {
  const showCheckSummary = ["0.4.0", "0.5.0"].includes(report.benchmark.version);
  const target = report.profiles.find(({ id }) => id === report.target.profile);
  const targetDependencies = target?.evidence_dependencies;
  const dependencyCount = (targetDependencies?.agent_collected ?? 0) + (targetDependencies?.attested ?? 0);
  const targetProvenance = target?.passed && dependencyCount > 0 ? ` (depends on ${[
    targetDependencies?.agent_collected ? `${targetDependencies.agent_collected} agent-collected` : null,
    targetDependencies?.attested ? `${targetDependencies.attested} human-attested` : null
  ].filter(Boolean).join(" and ")} required ${dependencyCount === 1 ? "control" : "controls"})` : "";
  const established = report.controls.filter(
    ({ status }) => status === "met" || status === "not_applicable"
  );
  const unresolved = report.controls.filter(
    ({ status }) => status === "not_met" || status === "unknown"
  );
  const alternativeControls = unresolved.filter(({ evidence_mode: mode }) => mode === "any");
  const requiredControls = unresolved.filter(({ evidence_mode: mode }) => mode !== "any");
  const repositoryGaps = requiredControls.filter(
    (control) => controlScope(control) === "repository"
  );
  const externalControls = requiredControls.filter(
    (control) => ["platform", "organization"].includes(controlScope(control))
  );
  const outcomeControls = requiredControls.filter((control) => controlScope(control) === "outcome");
  const repositoryOnlyBaseline = !report.controls.some(
    ({ agent_evidence: agentEvidence, attestation, authority, evidence }) => agentEvidence !== null || attestation !== null || evidence.some(({ confirmed_by: confirmedBy }) => confirmedBy !== void 0) || (authority?.actions.some(({ platform_source: source }) => source !== null) ?? false)
  );
  const resolvedEvidence = report.evidence_summary.resolved !== void 0 && report.evidence_summary.total !== void 0 ? `; ${report.evidence_summary.resolved}/${report.evidence_summary.total} controls resolved` : "";
  const lines = [
    "# Agentic Development Readiness Assessment",
    "",
    `- Benchmark: ${report.benchmark.id} v${report.benchmark.version}`,
    `- Repository: \`${report.target.repository}\``,
    `- Assessment scope: **${report.target.scope}**`,
    `- Git commit: ${report.target.git_head ? `\`${report.target.git_head}\`` : "unavailable"}`,
    `- Working tree dirty: ${report.target.working_tree_dirty === null ? "unknown" : String(report.target.working_tree_dirty)}`,
    `- Assessed: ${report.assessed_at}`,
    ...repositoryOnlyBaseline ? [
      "- Assessment mode: **repository-only baseline** \u2014 platform, organization, and outcome evidence has not been established"
    ] : ["- Assessment mode: **evidence-assisted assessment**"],
    ...report.score.repository ? [
      `- Repository-detected progress: **${report.score.repository.achieved}/${report.score.repository.ceiling} (${report.score.repository.percentage}%)** of the maturity levels the offline repository collector can establish`
    ] : [],
    `- Normative readiness score: **${report.score.total}/${report.score.maximum} (${report.score.percentage}%)**`,
    `- Highest readiness profile: **${report.readiness.highest_profile ?? "none"}**`,
    `- Target \`${report.target.profile}\`: **${report.readiness.target_passed ? `PASS${targetProvenance}` : "FAIL"}**`,
    `- Established evidence: ${report.evidence_summary.repository_detected} repository-detected, ${report.evidence_summary.agent_collected} agent-collected, ${report.evidence_summary.attested} human-attested; ${report.evidence_summary.unmet} unmet, ${report.evidence_summary.unknown} unknown${resolvedEvidence}`,
    ...report.warnings && report.warnings.length > 0 ? [`- Warnings: **${report.warnings.length} \u2014 review before using this assessment**`] : [],
    "",
    ...report.warnings && report.warnings.length > 0 ? [
      "## Warnings",
      "",
      ...report.warnings.map((warning) => `- WARNING: ${safeText(warning)}`),
      ""
    ] : [],
    "## Dimensions",
    "",
    "| Dimension | Score | Controls met |",
    "| --- | ---: | ---: |",
    ...report.dimensions.map(
      ({ title, score, controls_met: met, controls_total: total }) => `| ${title} | ${score}/4 | ${met}/${total} |`
    ),
    "",
    "> A dimension earns only consecutive levels. Controls met above the first gap remain visible but do not increase its score."
  ];
  if (target && !target.passed) {
    lines.push("", "## Target-profile blockers", "");
    for (const blocker of target.blockers) {
      lines.push(
        `- **${blocker.dimension}:** ${blocker.actual}/4; requires ${blocker.required}/4 (${blocker.control_ids.join(", ") || "lower-level gap"})`
      );
    }
  }
  lines.push(
    ...report.controls.flatMap(authorityLines),
    ...findingLines(report.findings),
    "",
    "## Established controls",
    ""
  );
  if (established.length === 0) {
    lines.push("None.");
  } else {
    lines.push("| Control | Level | Evidence scope | Confidence |", "| --- | ---: | --- | --- |");
    for (const control of established) {
      lines.push(
        `| ${control.id} \u2014 ${control.title.replaceAll("|", "\\|")} | ${control.level} | ${controlScope(control)} | ${control.confidence} |`
      );
    }
  }
  appendControlDetails(lines, "Repository evidence gaps", repositoryGaps, showCheckSummary);
  if (alternativeControls.length > 0) {
    appendControlDetails(
      lines,
      "Alternative evidence paths not established",
      alternativeControls,
      showCheckSummary
    );
  }
  appendControlDetails(
    lines,
    "External controls not established",
    externalControls,
    showCheckSummary
  );
  appendControlDetails(
    lines,
    "Outcome evidence not established",
    outcomeControls,
    showCheckSummary
  );
  lines.push(
    "",
    "## Limitations",
    "",
    ...report.limitations.map((limitation) => `- ${limitation}`),
    ""
  );
  return lines.join("\n");
}

// src/repository.ts
import { execFile } from "child_process";
import { realpath } from "fs/promises";
import { isAbsolute, relative, resolve as resolve2, sep } from "path";
import { promisify } from "util";
var execFileAsync = promisify(execFile);
var generatedEvidenceIgnores = [
  "**/.git/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/coverage/**",
  "**/.agentic/reports/**",
  "**/.agentic/report*.json",
  "**/.agentic/agentic-readiness*.json",
  "**/.agentic/agentic-readiness*.md",
  "**/.agentic/attestations.*",
  "**/.agentic/agent-evidence.*",
  "**/.agentic/evidence-request.*"
];
function relativePathWithin(root, path) {
  const candidate = relative(root, path);
  if (candidate === "") return candidate;
  if (candidate === ".." || candidate.startsWith(`..${sep}`) || isAbsolute(candidate)) {
    return null;
  }
  return candidate;
}
function normalizeExcludedPath(path, requestedRoot, canonicalRoot) {
  const absolute = isAbsolute(path) ? resolve2(path) : resolve2(requestedRoot, path);
  return relativePathWithin(requestedRoot, absolute) ?? relativePathWithin(canonicalRoot, absolute);
}
function sanitizeRemote(remote) {
  if (!remote) return null;
  try {
    const url = new URL(remote);
    if (url.protocol === "http:" || url.protocol === "https:") {
      url.username = "";
      url.password = "";
    } else if (url.password) {
      url.password = "";
    }
    return url.toString();
  } catch {
    return remote;
  }
}
async function git(repo, args) {
  try {
    const { stdout } = await execFileAsync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      maxBuffer: 1e7
    });
    return stdout;
  } catch {
    return null;
  }
}
async function createRepositoryContext(repository, scope, excludedPaths = []) {
  const requestedRoot = resolve2(repository);
  const root = await realpath(requestedRoot);
  const [headOutput, remoteOutput, statusOutput, trackedStatusOutput] = await Promise.all([
    git(root, ["rev-parse", "HEAD"]),
    git(root, ["config", "--get", "remote.origin.url"]),
    git(root, ["status", "--porcelain"]),
    git(root, ["status", "--porcelain", "--untracked-files=no"])
  ]);
  let includedPaths = null;
  if (scope === "tracked") {
    const tracked = await git(root, ["ls-files", "-z", "--cached"]);
    if (tracked === null) {
      throw new Error(
        "Tracked assessment requires a Git worktree. Use --scope workspace for a provisional filesystem assessment."
      );
    }
    includedPaths = new Set(tracked.split("\0").filter((path) => path.length > 0));
  }
  return {
    metadata: {
      root,
      scope,
      git_head: headOutput?.trim() || null,
      git_remote: sanitizeRemote(remoteOutput?.trim() || null),
      working_tree_dirty: statusOutput === null ? null : statusOutput.length > 0,
      tracked_tree_dirty: trackedStatusOutput === null ? null : trackedStatusOutput.length > 0
    },
    includedPaths,
    excludedPaths: new Set(
      excludedPaths.flatMap((path) => {
        const normalized = normalizeExcludedPath(path, requestedRoot, root);
        return normalized === null ? [] : [normalized];
      })
    )
  };
}
function repositoryEvidenceTarget(metadata) {
  return {
    repository: metadata.git_remote ?? metadata.root,
    git_head: metadata.git_head
  };
}
function normalizeRepositoryTarget(repository) {
  const target = repository.trim();
  const remoteLike = target.includes("://") || /^[^/\\]+@[^:]+:/.test(target);
  return remoteLike ? target.replace(/\/+$/, "").replace(/\.git$/i, "") : target;
}

// src/request.ts
import { stringify } from "yaml";
var recordRequests = {
  sessions: "Add a `sessions` record of what one agent session really ran with. Committed harness settings stay declared defaults without it.",
  authority: "Add the `authority` record. A status claim is refused for this control.",
  merge_rules: "Add a `merge_rules` record for the branch the tracked contract names, next to the status claim. Neither is enough alone.",
  containment: "Add one `containment` record for each environment agents run in, named as the guidance names it. A status claim is refused for this control."
};
var methodRequest = "A `met` claim needs a `method`: reference, denominator, exclusions, failure_classes, unclassified_results, corrections, trial_count, grader and infrastructure_failures. Give references and definitions, never pull-request text, prompts or log content.";
function recordKinds(control) {
  const kinds = control.evidence.flatMap((check) => {
    switch (check.type) {
      case "authority_matrix":
        return ["authority"];
      case "merge_rules":
      case "containment":
        return [check.type];
      case "harness_config":
        return check.facet === "run-caps" ? [] : ["sessions"];
      default:
        return [];
    }
  });
  return [...new Set(kinds)];
}
function manualCheckOf(control) {
  return control.evidence.find(
    (check) => check.type === "manual"
  );
}
function evidenceRequest(benchmark, controls, baseline, target, dates) {
  const statuses = new Map(baseline.controls.map(({ id, status }) => [id, status]));
  const requested = controls.filter((control) => {
    const status = statuses.get(control.id);
    if (status === void 0 || status === "met" || status === "not_applicable") return false;
    return control.allow_agent_evidence || status === "unknown" && recordKinds(control).length > 0;
  });
  const kinds = [...new Set(requested.flatMap(recordKinds))];
  return [
    `# ADRB v${benchmark.version} evidence request`,
    "",
    `- Repository: ${target.repository}`,
    `- Git commit: ${target.git_head ?? "unavailable"}`,
    `- Benchmark: ${benchmark.version}`,
    "",
    "Repository claims may cite only tracked paths from the bound commit and remain agent-collected, not repository-detected. Obtain authorization before accessing connected systems. Use read-only, least-privileged tools. Add only attempted claims to the bundle; partial or inconclusive evidence remains `unknown`. Never paste source excerpts, secrets, prompts, personal data, or raw sensitive content.",
    "",
    ...requested.flatMap(controlRequest),
    ...kinds.length > 0 ? recordSection(benchmark, kinds, dates) : []
  ].join("\n");
}
function controlRequest(control) {
  const manualCheck = manualCheckOf(control);
  const prompts = control.evidence.flatMap((check) => "prompt" in check ? [check.prompt] : []);
  const scopes = control.agent_evidence_scopes.length > 0 ? control.agent_evidence_scopes : [manualCheck?.scope ?? control.evidence[0]?.scope ?? "organization"];
  return [
    `## ${control.id} \u2014 ${control.title}`,
    "",
    `- Scope: ${scopes.join(", ")}`,
    `- Request: ${prompts.length > 0 ? prompts.join(" ") : control.outcome}`,
    ...recordKinds(control).map((kind) => `- Record: ${recordRequests[kind]}`),
    ...control.requires_method ? [`- Method: ${methodRequest}`] : [],
    `- Risk: ${control.risk}`,
    ""
  ];
}
function recordSection(benchmark, kinds, dates) {
  return [
    "## Record formats",
    "",
    "Copy the records you can establish into the bundle, next to `claims`, and replace every example value. Leave out a record you could not collect. Records hold names, states and references, never credential values.",
    "",
    "```yaml",
    stringify(recordExamples(benchmark, kinds, "agent-collected", dates)).trimEnd(),
    "```",
    ""
  ];
}
function attestationNotes(benchmark, controls, dates) {
  const kinds = [...new Set(controls.flatMap(recordKinds))];
  const examples = recordExamples(benchmark, kinds, "attested", dates);
  const lines = [
    ...controls.some((control) => control.requires_method) ? [`Level 4 controls. ${methodRequest}`] : [],
    ...Object.keys(examples).length > 0 ? [
      "Some controls are judged from records instead of a status. Uncomment a record only when you can vouch for it, replace every example value, and never write a credential.",
      ...stringify(examples).trimEnd().split("\n")
    ] : []
  ];
  return lines.map((line) => `# ${line}
`).join("");
}
function recordExamples(benchmark, kinds, side, { collectedAt, expiresAt }) {
  const collected = {
    collected_at: collectedAt.toISOString(),
    expires_at: expiresAt.toISOString()
  };
  const provenance = side === "agent-collected" ? { references: ["TODO: durable reference"], ...collected } : {
    evidence: "TODO: durable reference",
    owner: "TODO",
    reviewed_at: collectedAt.toISOString().slice(0, 10),
    expires_at: expiresAt.toISOString().slice(0, 10)
  };
  const examples = {
    sessions: [
      {
        entry_path: "interactive",
        project_settings_trusted: false,
        effective_hooks: [],
        effective_permission_rules: { allow: [], ask: [], deny: [] },
        ...collected
      }
    ],
    authority: {
      agent_identity: "TODO name of the agent identity",
      actions: Object.fromEntries(
        (benchmark.authority_actions ?? []).map(({ id }) => [id, "unknown"])
      ),
      ...provenance
    },
    merge_rules: [
      {
        branch: "main",
        required_checks: ["TODO: name of a required check"],
        required_approvals: 0,
        drift_check: { enabled: false, last_success: null },
        ...provenance
      }
    ],
    containment: [
      {
        environment: "TODO: one agent environment",
        components: Object.fromEntries(
          containmentComponents.map((component) => [
            component,
            {
              state: "unknown",
              enforcement: "committed-settings",
              enforced_by: "TODO: what enforces it"
            }
          ])
        ),
        ...provenance
      }
    ]
  };
  return Object.fromEntries(
    kinds.filter((kind) => side === "agent-collected" || kind !== "sessions").map((kind) => [kind, examples[kind]])
  );
}

// src/score.ts
import { readFile as readFile3 } from "fs/promises";
import { join as join2 } from "path";

// src/records.ts
var noteLimit = 4;
function asRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function withNotes(lead, notes) {
  if (notes.length === 0) return lead;
  const shown = notes.slice(0, noteLimit);
  const more = notes.length > noteLimit ? `; and ${notes.length - noteLimit} more` : "";
  return `${lead}: ${shown.join("; ")}${more}`;
}

// src/authority.ts
var maxExpandedPrefixes = 64;
var maxListNesting = 8;
var tokenPrefix = /^(?:gh[opsuhr]_|github_pat_|glpat-|xox[abposr]-|sk-|AKIA|ASIA)/u;
var longOpaqueText = /[A-Za-z0-9+/_=-]{40,}/u;
function looksLikeCredential(value) {
  return hasTokenPrefix(value) || longOpaqueText.test(value);
}
function hasTokenPrefix(value) {
  return tokenPrefix.test(value.trim());
}
function evaluateAuthority(input) {
  const parsed = parsePermissionHarnesses(input.ruleFiles);
  const records = activeRecords(input);
  const rows = input.actions.map(
    ({ id, title }) => actionRow(id, title, records, parsed, input.actionCommands[id] ?? [], input)
  );
  const rowsById = new Map(rows.map((row) => [row.action, row]));
  const profiles = input.profiles.map(
    (profile) => judgeProfile(profile.id, profile.authority ?? { needs: [], excludes: [] }, rowsById)
  );
  const target = profiles.find(({ id }) => id === input.targetProfile);
  if (!target) throw new Error(`Unknown profile ${input.targetProfile}`);
  const result2 = {
    agent_identity: records.collected?.agent_identity ?? records.attested?.agent_identity ?? null,
    target_profile: input.targetProfile,
    actions: rows,
    profiles
  };
  return {
    result: result2,
    status: target.status,
    confidence: target.confidence,
    matrix: matrixOutcome(target, records, input),
    harness: harnessOutcome(target, parsed, rowsById)
  };
}
function activeRecords(input) {
  const unused = [];
  let collected = input.collected;
  if (collected && new Date(collected.expires_at) < input.now) {
    unused.push(`the agent-collected authority record expired at ${collected.expires_at}`);
    collected = null;
  }
  let attested = input.attested;
  if (attested && new Date(attested.expires_at) < input.now) {
    unused.push(`the attested authority record expired on ${attested.expires_at}`);
    attested = null;
  }
  if (collected && attested && !sameIdentity(collected.agent_identity, attested.agent_identity)) {
    unused.push(
      `the agent-collected record is for ${collected.agent_identity} and the attested record is for ${attested.agent_identity}, so neither was used`
    );
    collected = null;
    attested = null;
  }
  return { collected, attested, unused };
}
function sameIdentity(first, second) {
  return first.trim().toLowerCase() === second.trim().toLowerCase();
}
function platformSide(action, records) {
  const collected = records.collected?.actions[action] ?? "unknown";
  const attested = records.attested?.actions[action] ?? "unknown";
  const unresolved = {
    platform: "unknown",
    platform_source: null,
    platform_expires_at: null
  };
  if (collected !== "unknown" && attested !== "unknown" && collected !== attested) {
    return unresolved;
  }
  if (collected !== "unknown") {
    return {
      platform: collected,
      platform_source: "agent-collected",
      platform_expires_at: records.collected?.expires_at ?? null
    };
  }
  if (attested !== "unknown") {
    return {
      platform: attested,
      platform_source: "attested",
      platform_expires_at: records.attested?.expires_at ?? null
    };
  }
  return unresolved;
}
function actionRow(action, title, records, parsed, commands, input) {
  const harness = harnessSide(parsed, commands, input.sessions, input.now);
  return {
    action,
    title,
    ...platformSide(action, records),
    harness_blocks: harness.blocks,
    harness_denies: harness.denies,
    harness_rules: harness.rules
  };
}
var decisionVerb = {
  deny: "denies",
  ask: "asks for",
  allow: "allows"
};
function harnessSide(parsed, commands, sessions, now) {
  const configured = parsed.filter(({ files }) => files.length > 0);
  if (commands.length === 0 || configured.length === 0) {
    return { blocks: "none", denies: "none", rules: [] };
  }
  const rules = /* @__PURE__ */ new Set();
  const perHarness = configured.map(
    (entry) => harnessDenials(entry, commands, sessions, now, rules)
  );
  return {
    blocks: combineBlocks(perHarness.map(({ any }) => any)),
    denies: combineDenies(perHarness.map(({ all }) => all)),
    rules: [...rules]
  };
}
function harnessDenials(entry, commands, sessions, now, rules) {
  if (entry.unsupported.length > 0) return { any: "unsupported", all: "unsupported" };
  const current = harnessSessions(entry.harness.id, sessions, now);
  const denials = commands.map((command) => {
    const deciding = decidingRules(entry.rules, command);
    for (const rule of deciding) {
      rules.add(`${entry.harness.name} ${decisionVerb[rule.decision]} ${rule.label}`);
    }
    const deny = deciding.filter(({ decision }) => decision === "deny");
    if (deny.length === 0) return { bySome: "none", byEvery: "none" };
    const confirming = current.filter(
      (session) => session.project_settings_trusted && deny.some((rule) => listsRule(session, rule))
    );
    const everySession = current.length > 0 && confirming.length === current.length;
    return {
      bySome: confirming.length > 0 ? "confirmed" : "declared",
      byEvery: everySession ? "confirmed" : "declared"
    };
  });
  return {
    any: anyDenial(denials.map(({ bySome }) => bySome)),
    all: allDenial(denials.map(({ byEvery }) => byEvery))
  };
}
function harnessSessions(harness, sessions, now) {
  return sessions.filter(
    (session) => new Date(session.expires_at) >= now && (session.harness === void 0 || session.harness === harness)
  );
}
function listsRule(session, rule) {
  const listed = session.effective_permission_rules?.[rule.decision] ?? [];
  return listed.some((entry) => normaliseRule(rule.format, entry) === rule.identity);
}
function decidingRules(rules, command) {
  for (const decision of ["deny", "ask", "allow"]) {
    const matching = rules.filter((rule) => rule.decision === decision && rule.matches(command));
    if (matching.length > 0) return matching;
  }
  return [];
}
function anyDenial(denials) {
  if (denials.includes("confirmed")) return "confirmed";
  return denials.includes("declared") ? "declared" : "none";
}
function allDenial(denials) {
  if (denials.every((denial) => denial === "confirmed")) return "confirmed";
  return denials.every((denial) => denial !== "none") ? "declared" : "none";
}
function combineBlocks(values) {
  if (values.includes("confirmed")) return "confirmed";
  if (values.includes("unsupported")) return "unsupported";
  return values.includes("declared") ? "declared" : "none";
}
function combineDenies(values) {
  if (values.includes("unsupported")) return "unsupported";
  if (values.every((value) => value === "confirmed")) return "confirmed";
  return values.every((value) => value !== "none") ? "declared" : "none";
}
function normaliseRule(format, rule) {
  const collapsed = rule.trim().replace(/\s+/gu, " ");
  if (format === "codex-prefix-rules") return collapsed;
  return collapsed.endsWith(":*)") ? `${collapsed.slice(0, -3)} *)` : collapsed;
}
function parsePermissionHarnesses(files) {
  const byHarness = /* @__PURE__ */ new Map();
  for (const file of files) {
    const entry = byHarness.get(file.harness.id) ?? {
      harness: file.harness,
      files: [],
      rules: [],
      unsupported: []
    };
    byHarness.set(file.harness.id, entry);
    entry.files.push(file.path);
    const parsed = ruleFileRules(file);
    if (typeof parsed === "string") {
      entry.unsupported.push(`${file.path} ${parsed}`);
    } else {
      entry.rules.push(...parsed);
    }
  }
  return [...byHarness.values()];
}
function ruleFileRules(file) {
  if (file.text === null) return "is too large or cannot be read";
  return file.format === "claude-code-settings" ? settingsRules(file, file.text) : prefixRuleFileRules(file, file.text);
}
function settingsRules(file, text) {
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    return "is not valid JSON";
  }
  const permissions = asRecord(asRecord(document)?.permissions);
  if (!permissions) return [];
  const rules = [];
  for (const decision of ["deny", "ask", "allow"]) {
    const listed = permissions[decision];
    if (listed === void 0) continue;
    if (!Array.isArray(listed) || listed.some((rule) => typeof rule !== "string")) {
      return `has a ${decision} list that is not a list of rule strings`;
    }
    for (const rule of listed) {
      rules.push({
        harness: file.harness,
        format: file.format,
        file: file.path,
        decision,
        label: rule,
        identity: normaliseRule(file.format, rule),
        matches: commandRuleMatcher(rule)
      });
    }
  }
  return rules;
}
function commandRuleMatcher(rule) {
  const trimmed = rule.trim();
  if (trimmed === "*" || trimmed === "Bash") return () => true;
  if (!trimmed.startsWith("Bash(") || !trimmed.endsWith(")")) return () => false;
  const inner = trimmed.slice("Bash(".length, -1).trim();
  if (inner === "*") return () => true;
  if (inner === "") return () => false;
  const pattern = inner.endsWith(":*") ? `${inner.slice(0, -2)} *` : inner;
  const wildcards = pattern.split("*").length - 1;
  if (wildcards === 1 && pattern.endsWith(" *")) {
    const prefix = pattern.slice(0, -2);
    return (command) => command === prefix || command.startsWith(`${prefix} `);
  }
  return (command) => wildcardMatch(pattern, command);
}
function wildcardMatch(pattern, text) {
  let patternIndex = 0;
  let textIndex = 0;
  let starIndex = -1;
  let resumeIndex = 0;
  while (textIndex < text.length) {
    if (pattern[patternIndex] === "*") {
      starIndex = patternIndex;
      resumeIndex = textIndex;
      patternIndex += 1;
    } else if (patternIndex < pattern.length && pattern[patternIndex] === text[textIndex]) {
      patternIndex += 1;
      textIndex += 1;
    } else if (starIndex >= 0) {
      patternIndex = starIndex + 1;
      resumeIndex += 1;
      textIndex = resumeIndex;
    } else {
      return false;
    }
  }
  while (pattern[patternIndex] === "*") patternIndex += 1;
  return patternIndex === pattern.length;
}
var decisionByPrefixRule = {
  allow: "allow",
  prompt: "ask",
  forbidden: "deny"
};
function prefixRuleFileRules(file, text) {
  const unsupported = "uses syntax outside the supported prefix_rule subset";
  const tokens = starlarkTokens(text);
  if (!tokens) return unsupported;
  const rules = [];
  let index = 0;
  while (index < tokens.length) {
    const call = prefixRuleCall(tokens, index);
    if (!call) return unsupported;
    index = call.next;
    const parsed = prefixRuleArguments(call.arguments);
    if (!parsed) return unsupported;
    for (const prefix of parsed.prefixes) {
      const label = prefix.join(" ");
      rules.push({
        harness: file.harness,
        format: file.format,
        file: file.path,
        decision: parsed.decision,
        label,
        identity: label,
        matches: (command) => {
          const words = command.trim().split(/\s+/u);
          return prefix.every((word, position) => words[position] === word);
        }
      });
    }
  }
  return rules;
}
function prefixRuleCall(tokens, start) {
  if (!isToken(tokens[start], "name", "prefix_rule") || !isToken(tokens[start + 1], "punct", "(")) {
    return null;
  }
  const values = /* @__PURE__ */ new Map();
  let index = start + 2;
  while (!isToken(tokens[index], "punct", ")")) {
    const name = tokens[index];
    if (name?.kind !== "name" || !isToken(tokens[index + 1], "punct", "=")) return null;
    if (values.has(name.value)) return null;
    const value = starlarkValue(tokens, index + 2);
    if (!value) return null;
    values.set(name.value, value.value);
    index = value.next;
    if (isToken(tokens[index], "punct", ",")) {
      index += 1;
    } else if (!isToken(tokens[index], "punct", ")")) {
      return null;
    }
  }
  return { arguments: values, next: index + 1 };
}
function starlarkValue(tokens, start, depth = 0) {
  const token = tokens[start];
  if (token?.kind === "string") return { value: token.value, next: start + 1 };
  if (!isToken(token, "punct", "[") || depth >= maxListNesting) return null;
  const items = [];
  let index = start + 1;
  while (!isToken(tokens[index], "punct", "]")) {
    const item = starlarkValue(tokens, index, depth + 1);
    if (!item) return null;
    items.push(item.value);
    index = item.next;
    if (isToken(tokens[index], "punct", ",")) {
      index += 1;
    } else if (!isToken(tokens[index], "punct", "]")) {
      return null;
    }
  }
  return { value: items, next: index + 1 };
}
function prefixRuleArguments(values) {
  const known = /* @__PURE__ */ new Set(["pattern", "decision", "justification", "match", "not_match"]);
  if ([...values.keys()].some((name) => !known.has(name))) return null;
  const decisionValue = values.get("decision") ?? "allow";
  if (typeof decisionValue !== "string") return null;
  const decision = decisionByPrefixRule[decisionValue];
  const pattern = values.get("pattern");
  if (!decision || !Array.isArray(pattern) || pattern.length === 0) return null;
  let prefixes = [[]];
  for (const element of pattern) {
    const choices = typeof element === "string" ? [element] : element;
    if (choices.length === 0 || choices.some((choice) => typeof choice !== "string")) return null;
    prefixes = prefixes.flatMap(
      (prefix) => choices.map((choice) => [...prefix, choice])
    );
    if (prefixes.length > maxExpandedPrefixes) return null;
  }
  return { prefixes, decision };
}
function isToken(token, kind, value) {
  return token?.kind === kind && token.value === value;
}
function starlarkTokens(text) {
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    const character = text[index] ?? "";
    if (/\s/u.test(character)) {
      index += 1;
    } else if (character === "#") {
      const lineEnd = text.indexOf("\n", index);
      index = lineEnd === -1 ? text.length : lineEnd;
    } else if ("()[]=,".includes(character)) {
      tokens.push({ kind: "punct", value: character });
      index += 1;
    } else if (/[A-Za-z_]/u.test(character)) {
      const name = /^[A-Za-z_]\w*/u.exec(text.slice(index))?.[0] ?? character;
      tokens.push({ kind: "name", value: name });
      index += name.length;
    } else if (character === '"' || character === "'") {
      const literal = stringLiteral(text, index);
      if (!literal) return null;
      tokens.push({ kind: "string", value: literal.value });
      index = literal.next;
    } else {
      return null;
    }
  }
  return tokens;
}
var escapableCharacters = /* @__PURE__ */ new Set(["\\", "'", '"']);
function stringLiteral(text, start) {
  const quote = text[start];
  if (text.startsWith(`${quote}${quote}${quote}`, start)) return null;
  let value = "";
  let index = start + 1;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === quote) return { value, next: index + 1 };
    if (character === "\n") return null;
    if (character === "\\") {
      const escaped = text[index + 1];
      if (escaped === void 0 || !escapableCharacters.has(escaped)) return null;
      value += escaped;
      index += 2;
    } else {
      value += character;
      index += 1;
    }
  }
  return null;
}
function judgeProfile(id, authority, rows) {
  const failing = [];
  const unresolved = [];
  const sources = [];
  for (const action of authority.needs) {
    const row = rows.get(action);
    const verdict = row ? neededVerdict(row) : { unresolved: "is not an authority action" };
    record(action, verdict, failing, unresolved, sources);
  }
  for (const action of authority.excludes) {
    const row = rows.get(action);
    const verdict = row ? excludedVerdict(row) : { unresolved: "is not an authority action" };
    record(action, verdict, failing, unresolved, sources);
  }
  const status = verdictStatus(failing.length > 0, unresolved.length > 0);
  return {
    id,
    status,
    confidence: profileConfidence(status, failing, rows, sources),
    needs: authority.needs,
    excludes: authority.excludes,
    failing,
    unresolved
  };
}
function verdictStatus(failed, unresolved) {
  if (failed) return "not_met";
  return unresolved ? "unknown" : "met";
}
function record(action, verdict, failing, unresolved, sources) {
  if ("ok" in verdict) sources.push(verdict.ok);
  else if ("failing" in verdict) failing.push({ action, reason: verdict.failing });
  else unresolved.push({ action, reason: verdict.unresolved });
}
var harnessReasons = {
  confirmed: "a harness rule that a trusted session confirms",
  declared: "a tracked harness rule that no trusted, unexpired session confirms is in effect",
  unsupported: "harness rules the scanner cannot parse"
};
function neededVerdict(row) {
  if (row.platform === "denied") return { failing: "needed, but the platform denies it" };
  if (row.harness_blocks === "confirmed") {
    return { failing: `needed, but ${harnessReasons.confirmed} denies it` };
  }
  if (row.platform === "unknown") {
    return { unresolved: "needed, with no current platform evidence that it is permitted" };
  }
  if (row.harness_blocks !== "none") {
    return { unresolved: `needed, but ${harnessReasons[row.harness_blocks]} may deny it` };
  }
  return { ok: row.platform_source ?? "agent-collected" };
}
function excludedVerdict(row) {
  if (row.platform === "denied") return { ok: row.platform_source ?? "agent-collected" };
  if (row.platform === "unknown") {
    return { unresolved: "excluded, with no current platform evidence that it is denied" };
  }
  if (row.harness_denies === "confirmed") return { ok: row.platform_source ?? "agent-collected" };
  if (row.harness_denies !== "none") {
    return {
      unresolved: `excluded and permitted on the platform; only ${harnessReasons[row.harness_denies]} denies it`
    };
  }
  return { failing: "excluded, but permitted to the agent identity and no harness rule denies it" };
}
function profileConfidence(status, failing, rows, sources) {
  if (status === "unknown") return "none";
  if (status === "met") return sources.includes("attested") ? "attested" : "agent-collected";
  const first = failing[0] ? rows.get(failing[0].action) : void 0;
  if (first?.harness_blocks === "confirmed" && first.platform !== "denied")
    return "agent-collected";
  return first?.platform_source ?? "agent-collected";
}
function matrixOutcome(target, records, input) {
  const sources = [
    records.collected ? `agent-collected record for ${records.collected.agent_identity}, expires ${records.collected.expires_at}` : null,
    records.attested ? `attested record for ${records.attested.agent_identity} by ${records.attested.owner}, expires ${records.attested.expires_at}` : null
  ].filter((source) => source !== null);
  const lead = sources.length > 0 ? `Authority for ${input.targetProfile} from the ${sources.join(" and the ")}` : `No current authority record; ${input.targetProfile} needs ${target.needs.length} and excludes ${target.excludes.length} actions`;
  const notes = [
    ...records.unused,
    ...target.failing.map(({ action, reason }) => `${action} fails: ${reason}`),
    ...target.unresolved.map(({ action, reason }) => `${action} unresolved: ${reason}`)
  ];
  const verdict = target.status === "met" ? `${lead}: every needed action is permitted and every excluded action is denied` : withNotes(lead, notes);
  return {
    status: target.status,
    summary: verdict,
    references: [
      ...records.collected?.references ?? [],
      ...records.attested ? [records.attested.evidence] : []
    ]
  };
}
function harnessOutcome(target, parsed, rows) {
  const configured = parsed.filter(({ files }) => files.length > 0);
  const references2 = configured.flatMap(({ files }) => files);
  if (configured.length === 0) {
    return {
      status: "met",
      summary: "No tracked harness permission rules; the platform record decides every action",
      references: references2
    };
  }
  const targetActions = [...target.needs, ...target.excludes];
  const blocked = target.needs.filter((action) => rows.get(action)?.harness_blocks === "confirmed");
  const confirmedDenials = target.excludes.filter(
    (action) => rows.get(action)?.harness_denies === "confirmed"
  );
  const harnessUnresolved = target.unresolved.filter(({ reason }) => reason.includes("harness"));
  const unsupported = configured.flatMap(({ unsupported: notes2 }) => notes2);
  const status = verdictStatus(
    blocked.length > 0,
    harnessUnresolved.length > 0 || unsupported.length > 0
  );
  const ruleCount = configured.reduce((sum, { rules }) => sum + rules.length, 0);
  const lead = `${ruleCount} tracked permission rule${ruleCount === 1 ? "" : "s"} in ${references2.join(", ")}`;
  const notes = [
    ...blocked.map((action) => `blocks needed action ${action}`),
    ...confirmedDenials.map((action) => `denies excluded action ${action} (session-confirmed)`),
    ...harnessUnresolved.map(({ action, reason }) => `${action}: ${reason}`),
    ...unsupported.map((note) => `unsupported: ${note}`),
    ...targetActions.flatMap(
      (action) => rows.get(action)?.harness_rules.map((rule) => `${action}: ${rule}`) ?? []
    )
  ];
  return {
    status,
    summary: withNotes(lead, [...new Set(notes)]),
    references: references2,
    enforcement: "harness-enforced",
    ...blocked.length > 0 || confirmedDenials.length > 0 ? { confirmed_by: "agent-collected" } : {}
  };
}

// src/evidence.ts
import { lstat, readFile as readFile2, realpath as realpath2, stat } from "fs/promises";
import { resolve as resolve3, sep as sep2 } from "path";
import fg2 from "fast-glob";
import { parse as parse5 } from "yaml";
import { z as z2 } from "zod";

// src/toml.ts
function parseToml(text) {
  const reader = new TomlReader(text);
  return reader.document();
}
var basicEscapes = {
  '"': '"',
  "\\": "\\",
  b: "\b",
  e: "\x1B",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "	"
};
var maxNesting = 32;
var tomlNumbers = [
  /^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?$/,
  /^0x[\da-fA-F](?:_?[\da-fA-F])*$/,
  /^0o[0-7](?:_?[0-7])*$/,
  /^0b[01](?:_?[01])*$/
];
var tomlDate = String.raw`\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])`;
var tomlTime = String.raw`(?:[01]\d|2[0-3]):[0-5]\d(?::(?:[0-5]\d|60)(?:\.\d+)?)?`;
var tomlDates = [
  new RegExp(`^${tomlDate}$`),
  new RegExp(`^${tomlTime}$`),
  new RegExp(String.raw`^${tomlDate}[Tt ]${tomlTime}(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$`)
];
var TomlReader = class {
  constructor(text) {
    this.text = text;
  }
  text;
  index = 0;
  depth = 0;
  /** Tables that a header or a dotted key has defined, so no other header may define them again. */
  defined = /* @__PURE__ */ new Set();
  /** Inline tables and arrays, which nothing outside them may extend. */
  closed = /* @__PURE__ */ new Set();
  document() {
    const root = newTable();
    let current = root;
    for (; ; ) {
      this.skipBlank();
      if (this.index >= this.text.length) return root;
      if (this.peek() === "[") {
        current = this.tableHeader(root);
      } else {
        this.assignment(current);
      }
      this.endOfLine();
    }
  }
  tableHeader(root) {
    this.expect("[");
    const isArray = this.peek() === "[";
    if (isArray) this.index += 1;
    const path = this.keyPath();
    this.expect("]");
    if (isArray) this.expect("]");
    const parent = this.descend(root, path.slice(0, -1));
    const name = path.at(-1) ?? "";
    const table = isArray ? this.appendTable(parent, name) : this.descend(parent, [name]);
    if (this.defined.has(table)) throw new Error(`TOML table ${name} is defined twice`);
    this.defined.add(table);
    return table;
  }
  appendTable(parent, name) {
    const entries = parent[name] ?? [];
    if (!Array.isArray(entries) || this.closed.has(entries)) {
      throw new Error(`TOML key ${name} is already defined`);
    }
    const entry = newTable();
    entries.push(entry);
    parent[name] = entries;
    return entry;
  }
  assignment(table) {
    const path = this.keyPath();
    this.expect("=");
    this.skipSpaces();
    const value = this.value();
    const parents = path.slice(0, -1);
    const parent = this.descend(table, parents);
    parents.forEach(
      (_name, level) => this.defined.add(this.descend(table, parents.slice(0, level + 1)))
    );
    const name = path.at(-1) ?? "";
    if (Object.hasOwn(parent, name)) throw new Error(`TOML key ${name} is defined twice`);
    parent[name] = value;
  }
  keyPath() {
    const path = [];
    for (; ; ) {
      this.skipSpaces();
      path.push(this.key());
      this.skipSpaces();
      if (this.peek() !== ".") return path;
      this.index += 1;
    }
  }
  key() {
    const quote = this.peek();
    if (quote === '"' || quote === "'") return this.singleLineString(quote);
    const match = /^[A-Za-z0-9_-]+/.exec(this.text.slice(this.index, this.index + 200));
    if (!match) throw new Error("Unsupported TOML key");
    this.index += match[0].length;
    return match[0];
  }
  value() {
    const next = this.peek();
    if (next === '"' || next === "'") return this.string(next);
    if (next === "[") return this.nested(() => this.array());
    if (next === "{") return this.nested(() => this.inlineTable());
    return this.scalar();
  }
  nested(read) {
    this.depth += 1;
    if (this.depth > maxNesting) throw new Error("TOML value is nested too deeply");
    const value = read();
    this.depth -= 1;
    return value;
  }
  string(quote) {
    return this.text.startsWith(quote.repeat(3), this.index) ? this.multiLineString(quote) : this.singleLineString(quote);
  }
  singleLineString(quote) {
    this.expect(quote);
    let value = "";
    for (; ; ) {
      const character = this.text[this.index];
      if (character === void 0 || character === "\n") throw new Error("Unclosed TOML string");
      this.index += 1;
      if (character === quote) return value;
      value += character === "\\" && quote === '"' ? this.escape() : character;
    }
  }
  multiLineString(quote) {
    const delimiter = quote.repeat(3);
    this.index += delimiter.length;
    if (this.text.startsWith("\r\n", this.index)) this.index += 2;
    else if (this.peek() === "\n") this.index += 1;
    let value = "";
    while (!this.text.startsWith(delimiter, this.index)) {
      const character = this.text[this.index];
      if (character === void 0) throw new Error("Unclosed TOML string");
      this.index += 1;
      if (character !== "\\" || quote === "'") value += character;
      else if (/\s/.test(this.peek())) this.skipWhitespace();
      else value += this.escape();
    }
    this.index += delimiter.length;
    while (this.peek() === quote) {
      value += quote;
      this.index += 1;
    }
    return value;
  }
  escape() {
    const character = this.peek();
    this.index += 1;
    const simple = basicEscapes[character];
    if (simple !== void 0) return simple;
    const length = { u: 4, U: 8, x: 2 }[character];
    const digits = this.text.slice(this.index, this.index + (length ?? 0));
    if (!length || !/^[0-9a-f]+$/i.test(digits) || digits.length !== length) {
      throw new Error("Unsupported TOML escape");
    }
    this.index += length;
    return String.fromCodePoint(Number.parseInt(digits, 16));
  }
  array() {
    this.expect("[");
    const values = [];
    for (; ; ) {
      this.skipBlank();
      if (this.peek() === "]") break;
      values.push(this.value());
      this.skipBlank();
      if (this.peek() !== ",") break;
      this.index += 1;
    }
    this.expect("]");
    this.closed.add(values);
    return values;
  }
  inlineTable() {
    this.expect("{");
    const table = newTable();
    for (; ; ) {
      this.skipBlank();
      if (this.peek() === "}") break;
      this.assignment(table);
      this.skipBlank();
      if (this.peek() !== ",") break;
      this.index += 1;
    }
    this.expect("}");
    this.closed.add(table);
    return table;
  }
  scalar() {
    const rest = this.text.slice(this.index, this.index + 200);
    const text = /^(?:\d{4}-\d\d-\d\d \d)?[A-Za-z0-9+\-.:_]+/.exec(rest)?.[0] ?? "";
    this.index += text.length;
    if (text === "true" || text === "false") return text === "true";
    if (tomlNumbers.some((pattern) => pattern.test(text))) return Number(text.replaceAll("_", ""));
    if (tomlDates.some((pattern) => pattern.test(text))) return text;
    throw new Error("Unsupported TOML value");
  }
  descend(table, path) {
    let current = table;
    for (const name of path) {
      const existing = current[name];
      const next = Array.isArray(existing) ? existing.at(-1) : existing ?? newTable();
      if (typeof next !== "object" || next === null) {
        throw new Error(`TOML key ${name} is not a table`);
      }
      if (this.closed.has(next) || Array.isArray(existing) && this.closed.has(existing)) {
        throw new Error(`TOML key ${name} is already defined`);
      }
      if (existing === void 0) current[name] = next;
      current = next;
    }
    return current;
  }
  endOfLine() {
    this.skipSpaces();
    if (this.peek() === "#") this.skipComment();
    if (this.index < this.text.length && !/[\r\n]/.test(this.peek())) {
      throw new Error("Unexpected TOML content after a value");
    }
  }
  skipBlank() {
    for (; ; ) {
      this.skipWhitespace();
      if (this.peek() !== "#") return;
      this.skipComment();
    }
  }
  skipWhitespace() {
    while (this.index < this.text.length && /\s/.test(this.peek())) this.index += 1;
  }
  skipSpaces() {
    while (this.peek() === " " || this.peek() === "	") this.index += 1;
  }
  skipComment() {
    while (this.index < this.text.length && this.peek() !== "\n") this.index += 1;
  }
  expect(character) {
    if (this.peek() !== character) throw new Error(`Expected ${character} in TOML`);
    this.index += 1;
  }
  peek() {
    return this.text[this.index] ?? "";
  }
};
function newTable() {
  return /* @__PURE__ */ Object.create(null);
}

// src/containment.ts
var componentTitles = {
  filesystem_scope: "filesystem scope",
  network_egress: "network egress",
  credential_placement: "credential placement"
};
function evaluateContainment(input) {
  const defaults = declaredDefaults(input);
  const judged = containmentComponents.map(
    (component) => judgeComponent(component, input.records, defaults.get(component) ?? [])
  );
  const gaps = input.records.length > 0 ? input.gaps : [];
  const statuses = judged.map(({ status }) => status);
  return {
    status: combinedStatus(gaps.length > 0 ? [...statuses, "unknown"] : statuses),
    summary: [...judged.map(({ summary }) => summary), ...gaps].join("; "),
    references: [...new Set([...defaults.values()].flat().map(({ path }) => path))]
  };
}
function combinedStatus(statuses) {
  if (statuses.includes("not_met")) return "not_met";
  return statuses.includes("unknown") ? "unknown" : "met";
}
function judgeComponent(component, records, defaults) {
  const title = componentTitles[component];
  const entries = records.map((record2) => ({
    environment: record2.environment,
    ...record2.components[component]
  }));
  const open = entries.filter(({ state }) => state === "open");
  if (open.length > 0) {
    return { status: "not_met", summary: `${title}: open in ${environments(open)}` };
  }
  const unresolved = entries.filter(
    ({ state, enforcement }) => state === "unknown" || enforcement === "committed-settings"
  );
  if (entries.length === 0 || unresolved.length > 0) {
    const reason = entries.length === 0 ? "no active record" : `not shown to be enforced in ${environments(unresolved)}`;
    const declared = defaults.map(({ path, key }) => `${key} in ${path}`);
    const note = declared.length > 0 ? withNotes(", and committed settings are defaults only", declared) : "";
    return { status: "unknown", summary: `${title}: ${reason}${note}` };
  }
  const enforcedBy = [...new Set(entries.map(({ enforced_by: name }) => name))].join(", ");
  return { status: "met", summary: `${title}: contained by ${enforcedBy}` };
}
function environments(entries) {
  return entries.map(({ environment }) => environment).join(", ");
}
function declaredDefaults(input) {
  const defaults = /* @__PURE__ */ new Map();
  for (const { settings_files: settingsFiles } of input.harnesses) {
    for (const { path, format, keys } of settingsFiles) {
      const file = input.settingsFiles.find((candidate) => candidate.path === path);
      const settings = file ? parseSettings(file.text, format) : null;
      if (!settings) continue;
      for (const component of containmentComponents) {
        const declared = (keys[component] ?? []).filter((key) => hasKey(settings, key));
        const entries = declared.map((key) => ({ path, key }));
        defaults.set(component, [...defaults.get(component) ?? [], ...entries]);
      }
    }
  }
  return defaults;
}
function parseSettings(text, format) {
  try {
    return format === "toml" ? parseToml(text) : asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}
function hasKey(settings, key) {
  let current = settings;
  for (const part of key.split(".")) {
    current = asRecord(current)?.[part];
    if (current === void 0) return false;
  }
  return true;
}

// src/conditions.ts
var statusFunctions = /* @__PURE__ */ new Set(["always", "cancelled", "failure", "success"]);
var tokenPatterns = [
  [
    /'(?:[^']|'')*'/y,
    (text) => ({ type: "literal", value: text.slice(1, -1).replaceAll("''", "'") })
  ],
  [/0x[\da-f]+(?![\w.])/iy, numberToken],
  [/[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?(?![\w.])/iy, numberToken],
  [/[a-z_][\w-]*(?:\.(?:[a-z_][\w-]*|\*))*/iy, nameToken],
  [/&&|\|\||[=!<>]=|[!<>()[\],.]/y, (text) => ({ type: "operator", value: text })]
];
var UnsupportedCondition = class extends Error {
};
var maxNesting2 = 64;
function evaluateCondition(condition, state) {
  if (condition === void 0 || condition === null || condition === "") {
    return state.outcome === "success" ? "runs" : "skipped";
  }
  if (typeof condition === "boolean") {
    return condition && state.outcome === "success" ? "runs" : "skipped";
  }
  if (typeof condition !== "string") return "unknown";
  try {
    const reader = new ConditionReader(tokenize(unwrapped(condition)), state);
    const truthy = truthiness(reader.expression());
    if (!reader.namesStatus && state.outcome !== "success") return "skipped";
    if (truthy === null) return "unknown";
    return truthy ? "runs" : "skipped";
  } catch (error) {
    if (error instanceof UnsupportedCondition) return "unknown";
    throw error;
  }
}
function unwrapped(condition) {
  const text = condition.trim();
  const whole = text.length > 4 && text.startsWith("${{") && text.endsWith("}}");
  const expression = whole ? text.slice(3, -2) : text;
  if (expression.includes("${{") || expression.includes("}}")) throw new UnsupportedCondition();
  return expression.trim();
}
function tokenize(text) {
  const tokens = [];
  let position = 0;
  while (position < text.length) {
    if (/\s/u.test(text.charAt(position))) {
      position += 1;
      continue;
    }
    const { token, end } = tokenAt(text, position);
    tokens.push(token);
    position = end;
  }
  return tokens;
}
function tokenAt(text, position) {
  for (const [pattern, read] of tokenPatterns) {
    pattern.lastIndex = position;
    const match = pattern.exec(text)?.[0];
    if (match !== void 0) return { token: read(match), end: position + match.length };
  }
  throw new UnsupportedCondition();
}
function numberToken(text) {
  return { type: "literal", value: Number(text) };
}
function nameToken(text) {
  const name = text.toLowerCase();
  if (name === "true" || name === "false") return { type: "literal", value: name === "true" };
  if (name === "null") return { type: "literal", value: null };
  return { type: "path", value: name };
}
var ConditionReader = class {
  constructor(tokens, state) {
    this.tokens = tokens;
    this.state = state;
  }
  tokens;
  state;
  namesStatus = false;
  index = 0;
  depth = 0;
  expression() {
    const value = this.disjunction();
    if (this.index < this.tokens.length) throw new UnsupportedCondition();
    return value;
  }
  disjunction() {
    let left = this.conjunction();
    while (this.accept("||")) left = either(left, this.conjunction());
    return left;
  }
  conjunction() {
    let left = this.comparison();
    while (this.accept("&&")) left = both(left, this.comparison());
    return left;
  }
  comparison() {
    let left = this.unary();
    for (; ; ) {
      const operator = ["==", "!=", "<=", ">=", "<", ">"].find(
        (candidate) => this.accept(candidate)
      );
      if (operator === void 0) return left;
      left = compared(left, operator, this.unary());
    }
  }
  unary() {
    if (this.depth >= maxNesting2) throw new UnsupportedCondition();
    this.depth += 1;
    const value = this.accept("!") ? inverted(this.unary()) : this.primary();
    this.depth -= 1;
    return value;
  }
  primary() {
    if (this.accept("(")) {
      const value = this.disjunction();
      this.require(")");
      return value;
    }
    const token = this.tokens[this.index];
    if (token === void 0 || token.type === "operator") throw new UnsupportedCondition();
    this.index += 1;
    if (token.type === "literal") return { known: token.value };
    if (this.accept("(")) return this.call(token.value);
    return this.contextValue(token.value);
  }
  call(name) {
    if (!this.accept(")")) {
      do
        this.disjunction();
      while (this.accept(","));
      this.require(")");
      if (statusFunctions.has(name)) throw new UnsupportedCondition();
      return null;
    }
    if (!statusFunctions.has(name)) return null;
    this.namesStatus = true;
    if (name === "always") return { known: true };
    return { known: name === this.state.outcome };
  }
  contextValue(path) {
    let name = path;
    for (; ; ) {
      let key;
      if (this.accept("[")) key = this.indexKey();
      else if (this.accept(".")) key = this.propertyKey();
      else break;
      name = name === null || key === null ? null : `${name}.${key}`;
    }
    const known = name === null ? void 0 : this.state.value(name);
    return known === void 0 ? null : { known };
  }
  /** The key inside `[...]`, or null when the state does not fix it. */
  indexKey() {
    const key = this.disjunction();
    this.require("]");
    return key && "known" in key ? String(key.known).toLowerCase() : null;
  }
  propertyKey() {
    const token = this.tokens[this.index];
    if (token?.type !== "path") throw new UnsupportedCondition();
    this.index += 1;
    return token.value;
  }
  accept(operator) {
    const token = this.tokens[this.index];
    if (token?.type !== "operator" || token.value !== operator) return false;
    this.index += 1;
    return true;
  }
  require(operator) {
    if (!this.accept(operator)) throw new UnsupportedCondition();
  }
};
function inverted(value) {
  const truthy = truthiness(value);
  return truthy === null ? null : { known: !truthy };
}
function truthiness(value) {
  if (value === null) return null;
  if ("truthy" in value) return value.truthy;
  return Boolean(value.known);
}
function both(left, right) {
  if (truthiness(left) === false) return left;
  if (truthiness(left) === true) return right;
  return truthiness(right) === false ? { truthy: false } : null;
}
function either(left, right) {
  if (truthiness(left) === true) return left;
  if (truthiness(left) === false) return right;
  return truthiness(right) === true ? { truthy: true } : null;
}
function compared(left, operator, right) {
  if (!left || !right || !("known" in left) || !("known" in right)) return null;
  const [first, second] = comparable(left.known, right.known);
  switch (operator) {
    case "==":
      return { known: first === second };
    case "!=":
      return { known: first !== second };
    case "<":
      return { known: first < second };
    case "<=":
      return { known: first <= second };
    case ">":
      return { known: first > second };
    default:
      return { known: first >= second };
  }
}
function comparable(left, right) {
  if (typeof left === "string" && typeof right === "string") {
    return [left.toLowerCase(), right.toLowerCase()];
  }
  return [Number(left ?? 0), Number(right ?? 0)];
}

// src/runcaps.ts
import { parse as parse2 } from "yaml";

// src/wrappers.ts
var npmRunner = {
  flags: ["-y", "--yes", "--no", "-q", "--quiet", "-s", "--silent"],
  values: ["-p", "--package", "-w", "--workspace", "--prefix", "--registry"]
};
var uvRunner = {
  flags: ["-q", "--quiet", "--isolated", "--no-project", "--no-sync", "--frozen", "--locked"],
  values: [
    "--from",
    "--with",
    "-p",
    "--python",
    "--extra",
    "--group",
    "--package",
    "--project",
    "--directory",
    "--env-file"
  ]
};
var commandWrappers = /* @__PURE__ */ new Map([
  ["bun", { subcommands: [["x"]] }],
  ["bunx", { flags: ["--bun"], values: ["-p", "--package"] }],
  ["command", { flags: ["-p"] }],
  [
    "env",
    {
      flags: ["-", "-i", "--ignore-environment", "-v", "--debug"],
      values: ["-u", "--unset", "-C", "--chdir"],
      assignments: true
    }
  ],
  ["exec", { flags: ["-c", "-l"], values: ["-a"] }],
  ["nice", { values: ["-n", "--adjustment"] }],
  ["nohup", {}],
  ["npm", { ...npmRunner, subcommands: [["exec"], ["x"]] }],
  ["npx", npmRunner],
  [
    "pnpm",
    {
      flags: ["-s", "--silent", "-r", "--recursive"],
      values: ["-C", "--dir", "-F", "--filter", "--package"],
      subcommands: [["dlx"], ["exec"]]
    }
  ],
  ["pnpx", { flags: ["-s", "--silent"], values: ["--package"] }],
  [
    "stdbuf",
    {
      values: ["-i", "--input", "-o", "--output", "-e", "--error"]
    }
  ],
  [
    "sudo",
    {
      flags: ["-E", "--preserve-env", "-H", "--set-home", "-n", "--non-interactive", "-S", "-k"],
      values: ["-u", "--user", "-g", "--group", "-h", "--host", "-D", "--chdir", "-p", "--prompt"],
      assignments: true
    }
  ],
  ["time", { flags: ["-p", "-v", "-a"], values: ["-f", "-o"] }],
  [
    "timeout",
    {
      flags: ["-f", "--foreground", "-p", "--preserve-status", "-v", "--verbose"],
      values: ["-s", "--signal", "-k", "--kill-after"],
      duration: true
    }
  ],
  ["uv", { ...uvRunner, subcommands: [["run"], ["tool", "run"]] }],
  ["uvx", uvRunner],
  [
    "xargs",
    {
      flags: ["-0", "--null", "-r", "--no-run-if-empty", "-t", "--verbose"],
      values: [
        "-n",
        "--max-args",
        "-L",
        "-P",
        "--max-procs",
        "-I",
        "-d",
        "--delimiter",
        "-a",
        "-s"
      ]
    }
  ],
  ["yarn", { flags: ["-s", "--silent"], subcommands: [["dlx"], ["exec"]] }]
]);
var directoryOptions = ["-C", "--chdir", "-D", "--dir", "--directory", "--prefix"];
function baseName(word) {
  return word.split("/").at(-1) ?? word;
}
function wrappedCommand(words, follows = () => true) {
  const found = { index: 0, timeLimit: null, stopped: false, elsewhere: false };
  for (; ; ) {
    const name = baseName(words[found.index] ?? "");
    const wrapper = follows(name) ? commandWrappers.get(name) : void 0;
    if (!wrapper) return found;
    const next = afterWrapper(words, found.index + 1, wrapper);
    if (next === null || next.index >= words.length) return { ...found, stopped: true };
    found.index = next.index;
    found.timeLimit = shorterLimit(found.timeLimit, next.timeLimit);
    found.elsewhere ||= next.elsewhere;
  }
}
function afterWrapper(words, from, wrapper) {
  const options = /* @__PURE__ */ new Map();
  let index = afterOptions(words, from, wrapper, options);
  if (index !== null && wrapper.subcommands) {
    const start = index;
    const subcommand = wrapper.subcommands.find(
      (names) => names.every((name, offset) => words[start + offset] === name)
    );
    index = subcommand ? afterOptions(words, start + subcommand.length, wrapper, options) : null;
  }
  if (index === null) return null;
  const elsewhere = directoryOptions.some((option) => options.has(option));
  const duration = words[index] ?? "";
  if (!wrapper.duration || !/(?:^\.?\d)|\$/u.test(duration)) {
    return { index, timeLimit: null, elsewhere };
  }
  return { index: index + 1, timeLimit: endsAfter(duration, options), elsewhere };
}
var endingSignals = /^(?:(?:SIG)?(?:HUP|INT|QUIT|ABRT|KILL|TERM)|1|2|3|6|9|15)$/iu;
function endsAfter(duration, options) {
  const signal = options.get("-s") ?? options.get("--signal") ?? "TERM";
  const limit = minutes(duration);
  if (limit === null || endingSignals.test(signal)) return limit;
  const killAfter = minutes(options.get("-k") ?? options.get("--kill-after") ?? "0");
  return killAfter === null ? null : limit + killAfter;
}
var unitMinutes = { s: 1 / 60, m: 1, h: 60, d: 1440 };
function minutes(duration) {
  const [, amount = "", unit = "s"] = /^(\d+(?:\.\d+)?)([smhd])?$/u.exec(duration) ?? [];
  const length = Number.parseFloat(amount) * (unitMinutes[unit] ?? 0);
  return length > 0 ? length : null;
}
function shorterLimit(first, second) {
  if (first === null || second === null) return first ?? second;
  return Math.min(first, second);
}
function afterOptions(words, from, { flags = [], values = [], assignments = false }, options) {
  let index = from;
  while (index < words.length) {
    const word = words[index] ?? "";
    const [option, value] = joinedValue(word, values);
    if (word === "--") return index + 1;
    if (flags.includes(word) || assignments && /^[A-Za-z_]\w*=/u.test(word)) {
      index += 1;
    } else if (values.includes(option)) {
      options.set(option, value ?? words[index + 1] ?? "");
      index += value === null ? 2 : 1;
    } else {
      return word.startsWith("-") ? null : index;
    }
  }
  return index;
}
function joinedValue(word, values) {
  const split = word.startsWith("--") ? word.indexOf("=") : 2;
  if (split < 2 || word.length <= split || values.includes(word)) return [word, null];
  const option = word.slice(0, split);
  if (!values.includes(option)) return [word, null];
  return [option, word.slice(word.startsWith("--") ? split + 1 : split)];
}

// src/shell.ts
var UnsupportedShell = class extends Error {
};
var printers = /* @__PURE__ */ new Set(["echo", "printf"]);
var inlineShells = /^(?:(?:ba|da|z|k)?sh|su|runuser|script|flock)$/u;
var literalMarks = { $: "\uE000", "`": "\uE001" };
function markLiterals(text) {
  return text.replace(/[$`]/gu, (character) => literalMarks[character] ?? character);
}
function plainText(template) {
  return template.replaceAll("\uE000", "$").replaceAll("\uE001", "`");
}
var maxNestedScripts = 8;
var maxNestedBlocks = 100;
var assignmentPattern = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/u;
var operators = ["&&", "||", ";;&", ";;", ";&", "|&", ";", "&", "|", "(", ")", "\n"];
var redirectPattern = /(?:\d+|\{\w+\})?(?:<<<|<<-?|<>|<&|>>|>\||>&|<|>)|&>>?/uy;
function parseShell(text, depth = 0) {
  if (depth > maxNestedScripts) return null;
  try {
    const source = text.replaceAll("\r\n", "\n");
    const commands = new StructureReader(source, new Lexer(source).tokens(), depth).commands();
    markUnreachable(commands);
    return commands.some((command) => replacesStatus(command, commands, depth)) ? null : { commands };
  } catch (error) {
    if (error instanceof UnsupportedShell) return null;
    throw error;
  }
}
function liveCommands(script) {
  return script.commands.filter(({ live }) => live).flatMap((command) => [command, ...command.nested.flatMap(liveCommands)]);
}
function runsUnconditionally(command) {
  return command.before !== "&&" && command.before !== "||" && command.before !== "|" && command.after !== "|" && command.after !== "&";
}
function continuesList(connector) {
  return connector === "&&" || connector === "||" || connector === "|";
}
function listStart(commands, position) {
  let start = position;
  while (start > 0 && ["&&", "||"].includes(commands[start]?.before ?? "")) start -= 1;
  return start;
}
var declarations = /* @__PURE__ */ new Set(["declare", "export", "local", "readonly", "typeset"]);
function isDeclaration({ words }) {
  return declarations.has(words[0] ?? "");
}
function variableChanges(command) {
  const { words, assignments } = command.templates;
  const [name = "", ...rest] = words;
  const filled = name === "printf" && rest[0] === "-v" ? rest.slice(1, 2) : rest;
  if (["mapfile", "read", "readarray", "unset"].includes(name) || filled !== rest) {
    return filled.filter((word) => /^\w+$/u.test(word)).map((variable) => ({ name: variable, value: null, append: false }));
  }
  const declared = isDeclaration(command) ? rest : [];
  return (words.length === 0 ? assignments : declared).flatMap((assignment) => {
    const [, variable, append, value = ""] = /^(\w+)(\+?)=([\s\S]*)$/u.exec(assignment) ?? [];
    return variable === void 0 ? [] : [{ name: variable, value, append: append !== "" }];
  });
}
function expandVariables(text, variables) {
  return text.replace(/\$(?:\{(\w+)\}|(\w+))/gu, (reference, braced, plain) => {
    return variables.get(braced ?? plain ?? "") ?? reference;
  });
}
function outputTarget({ redirects, after, blocks }) {
  const piped = after === "|" || blocks.some(({ followedBy }) => followedBy === "|");
  let output = piped ? "pipe" : "stdout";
  let errors = "stderr";
  const destination = (operator, target) => {
    const descriptor = operator.endsWith(">&") ? target : null;
    if (descriptor === "1" || target === "/dev/stdout") return output;
    return descriptor === "2" || target === "/dev/stderr" ? errors : `file ${target}`;
  };
  for (const { operator, target } of redirects) {
    if (operator.startsWith("&>")) {
      output = destination(operator, target);
      errors = output;
    } else if (/^1?>/u.test(operator)) {
      output = destination(operator, target);
    } else if (operator.startsWith("2>")) {
      errors = destination(operator, target);
    }
  }
  return output;
}
function printedText({ words, hereDocuments }) {
  const [name, ...rest] = words;
  if (name === "cat" && rest.every((word) => word === "-")) return hereDocuments.at(-1) ?? null;
  if (name === "echo") {
    const from = rest.findIndex((word) => !/^-[neE]+$/u.test(word));
    if (from < 0) return "";
    const text = rest.slice(from).join(" ");
    return rest.slice(0, from).some((word) => word.includes("e")) && text.includes("\\") ? null : text;
  }
  if (name !== "printf") return null;
  const [format = "", ...values] = rest[0] === "--" ? rest.slice(1) : rest;
  return format.startsWith("-") ? null : formattedText(format, values);
}
function formattedText(format, values) {
  const conversions = format.match(/%./gu) ?? [];
  if (conversions.some((conversion) => !["%%", "%s", "%b"].includes(conversion))) return null;
  if (conversions.includes("%b") && values.some((value) => value.includes("\\"))) return null;
  const perPass = conversions.filter((conversion) => conversion !== "%%").length;
  const passes = perPass === 0 ? 1 : Math.max(1, Math.ceil(values.length / perPass));
  const text = format.replace(/\\([\\"nt])/gu, (_match, escaped) => {
    return { n: "\n", t: "	" }[escaped] ?? escaped;
  });
  let next = 0;
  return text.repeat(passes).replace(/%./gu, (conversion) => {
    if (conversion === "%%") return "%";
    next += 1;
    return values[next - 1] ?? "";
  });
}
function quotedWords(text) {
  const words = text.match(/(?:[^\s'"\\]|\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|['"])+/gu) ?? [];
  const plain = words.map(
    (word) => word.replace(
      /\\([\s\S])|'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"/gu,
      (_match, escaped, single, double) => escaped ?? single ?? (double ?? "").replace(/\\(["\\$`])/gu, "$1")
    )
  );
  const open = words.some(
    (word) => /['"]/u.test(word.replace(/\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"/gu, ""))
  );
  return open ? null : plain;
}
var Lexer = class {
  constructor(text) {
    this.text = text;
  }
  text;
  index = 0;
  nesting = 0;
  found = [];
  pendingBodies = [];
  tokens() {
    while (this.index < this.text.length) this.next();
    if (this.pendingBodies.length > 0) throw new UnsupportedShell();
    return this.found;
  }
  next() {
    const character = this.text[this.index] ?? "";
    if (/[^\S\n]/u.test(character)) {
      this.index += 1;
    } else if (character === "\\" && this.text[this.index + 1] === "\n") {
      this.index += 2;
    } else if (character === "#") {
      const end = this.text.indexOf("\n", this.index);
      this.index = end < 0 ? this.text.length : end;
    } else if (this.redirect() || this.arithmetic() || this.operator()) {
      return;
    } else {
      const word = this.word();
      if (word.value === "[[" && !word.quoted) this.finishTest(word);
      this.found.push(word);
    }
  }
  redirect() {
    redirectPattern.lastIndex = this.index;
    const match = redirectPattern.exec(this.text);
    if (!match) return false;
    const following = this.text[redirectPattern.lastIndex] ?? "";
    if (following === "(" && /[<>]$/u.test(match[0])) return false;
    const start = this.index;
    this.index = redirectPattern.lastIndex;
    while (/[ \t]/u.test(this.text[this.index] ?? "")) this.index += 1;
    const target = this.word();
    if (target.value === "" && !target.quoted) throw new UnsupportedShell();
    const token = {
      type: "redirect",
      redirect: { operator: match[0], target: plainText(target.value) },
      body: match[0].endsWith("<<<") ? target.value : null,
      start,
      end: this.index
    };
    if (/<<-?$/u.test(match[0]) && !match[0].endsWith("<<<")) {
      const { value, quoted } = target;
      this.pendingBodies.push({ token, delimiter: plainText(value), quoted });
    }
    this.found.push(token);
    return true;
  }
  /** `(( ... ))` is one command whose text is an expression, not a nested subshell. */
  arithmetic() {
    if (!this.text.startsWith("((", this.index)) return false;
    const end = this.text.indexOf("))", this.index);
    if (end < 0) throw new UnsupportedShell();
    const start = this.index;
    this.index = end + 2;
    const value = this.text.slice(start, this.index);
    this.found.push({
      type: "word",
      value,
      start,
      end: this.index,
      quoted: true,
      substitutions: []
    });
    return true;
  }
  operator() {
    const value = operators.find((candidate) => this.text.startsWith(candidate, this.index));
    if (value === void 0) return false;
    const start = this.index;
    this.index += value.length;
    this.found.push({ type: "operator", value, start, end: this.index });
    if (value === "\n") this.readBodies();
    return true;
  }
  readBodies() {
    for (const { token, delimiter, quoted } of this.pendingBodies.splice(0)) {
      const lines = [];
      for (; ; ) {
        if (this.index >= this.text.length) throw new UnsupportedShell();
        const newline = this.text.indexOf("\n", this.index);
        const end = newline < 0 ? this.text.length : newline;
        const line = this.text.slice(this.index, end);
        this.index = Math.min(end + 1, this.text.length);
        const stripped = token.redirect.operator.endsWith("-") ? line.replace(/^\t+/u, "") : line;
        if (stripped === delimiter) break;
        lines.push(stripped);
      }
      const body = lines.join("\n");
      token.body = quoted ? markLiterals(body) : body.replace(/\\([$`])/gu, (_match, escaped) => markLiterals(escaped));
    }
  }
  finishTest(word) {
    const end = /\s\]\](?=[\s;&|)]|$)/u.exec(this.text.slice(this.index));
    if (!end) throw new UnsupportedShell();
    this.index += end.index + end[0].length;
    word.value = this.text.slice(word.start, this.index);
    word.end = this.index;
    word.quoted = true;
  }
  word() {
    const start = this.index;
    const word = {
      type: "word",
      value: "",
      start,
      end: start,
      quoted: false,
      substitutions: []
    };
    while (this.index < this.text.length) {
      const character = this.text[this.index] ?? "";
      if (/[\s;&|()]/u.test(character)) break;
      if ((character === "<" || character === ">") && this.text[this.index + 1] !== "(") break;
      this.wordPart(word, character);
    }
    word.end = this.index;
    return word;
  }
  wordPart(word, character) {
    if (character === "'") {
      word.value += markLiterals(this.until("'", this.index + 1));
      word.quoted = true;
    } else if (character === '"') {
      this.index += 1;
      word.quoted = true;
      this.doubleQuoted(word);
    } else if (character === "\\") {
      const escaped = this.text[this.index + 1] ?? "";
      if (escaped !== "\n") word.value += markLiterals(escaped);
      word.quoted = true;
      this.index += 2;
    } else if (character === "$" && this.text[this.index + 1] === "'") {
      word.value += markLiterals(this.ansiString());
      word.quoted = true;
    } else if (character === "<" || character === ">") {
      word.value += character;
      this.index += 1;
      this.substitution(word);
    } else {
      this.expansionOrCharacter(word, character);
    }
  }
  doubleQuoted(word) {
    for (; ; ) {
      const character = this.text[this.index];
      if (character === void 0) throw new UnsupportedShell();
      if (character === '"') {
        this.index += 1;
        return;
      }
      if (character === "\\") {
        const escaped = this.text[this.index + 1] ?? "";
        const special = /["\\$`]/u.test(escaped);
        if (escaped !== "\n") word.value += special ? markLiterals(escaped) : `\\${escaped}`;
        this.index += 2;
      } else {
        this.expansionOrCharacter(word, character);
      }
    }
  }
  expansionOrCharacter(word, character) {
    if (character === "`") {
      const body = this.until("`", this.index + 1);
      word.value += `\`${body}\``;
      word.substitutions.push(body);
    } else if (this.text.startsWith("${{", this.index)) {
      word.value += this.through("}}");
    } else if (this.text.startsWith("$((", this.index)) {
      word.value += this.through("))");
    } else if (this.text.startsWith("${", this.index)) {
      word.value += this.through("}");
    } else if (this.text.startsWith("$(", this.index)) {
      word.value += "$";
      this.index += 1;
      this.substitution(word);
    } else {
      word.value += character;
      this.index += 1;
    }
  }
  /** Reads `( ... )` as a nested script, whose own quotes may contain parentheses. */
  substitution(word) {
    const start = this.index;
    let open = 0;
    this.nesting += 1;
    if (this.nesting > maxNestedBlocks) throw new UnsupportedShell();
    while (this.index < this.text.length) {
      const character = this.text[this.index] ?? "";
      if (character === "'") {
        this.until("'", this.index + 1);
        continue;
      }
      if (character === '"') {
        this.index += 1;
        this.doubleQuoted({ ...word, substitutions: [] });
        continue;
      }
      this.index += character === "\\" ? 2 : 1;
      if (character === "(") open += 1;
      else if (character === ")") open -= 1;
      if (open === 0) {
        this.nesting -= 1;
        word.value += this.text.slice(start, this.index);
        word.substitutions.push(this.text.slice(start + 1, this.index - 1));
        return;
      }
    }
    throw new UnsupportedShell();
  }
  ansiString() {
    const start = this.index + 2;
    const match = /^(?:[^'\\]|\\[\s\S])*'/u.exec(this.text.slice(start));
    if (!match) throw new UnsupportedShell();
    this.index = start + match[0].length;
    return match[0].slice(0, -1);
  }
  until(delimiter, from) {
    const end = this.text.indexOf(delimiter, from);
    if (end < 0) throw new UnsupportedShell();
    this.index = end + delimiter.length;
    return this.text.slice(from, end);
  }
  through(delimiter) {
    const start = this.index;
    this.until(delimiter, start + 2);
    return this.text.slice(start, this.index);
  }
};
var compoundOpeners = {
  if: { closes: "fi", kind: "if" },
  while: { closes: "done", kind: "while" },
  until: { closes: "done", kind: "until" },
  for: { closes: "done", kind: "for" },
  select: { closes: "done", kind: "for" },
  case: { closes: "esac", kind: "case" },
  "{": { closes: "}", kind: "group" }
};
var StructureReader = class {
  constructor(source, tokens, depth) {
    this.source = source;
    this.tokens = tokens;
    this.depth = depth;
    this.lineStarts = [0, ...[...source.matchAll(/\n/gu)].map(({ index }) => index + 1)];
  }
  source;
  tokens;
  depth;
  position = 0;
  blockCount = 0;
  connector = "";
  pendingFunction = null;
  functions = /* @__PURE__ */ new Set();
  negated = false;
  /** The fixed result of the `&&`/`||` list read so far, if it has one. */
  listResult = null;
  lastCommand = null;
  lastCompound = null;
  /** Where the commands of the current list start. */
  listFrom = 0;
  frames = [];
  found = [];
  lineStarts;
  commands() {
    while (this.position < this.tokens.length) this.next();
    if (this.frames.length > 0 || this.pendingFunction !== null) throw new UnsupportedShell();
    return this.found;
  }
  next() {
    const token = this.tokens[this.position];
    if (!token) return;
    if (token.type === "operator") this.operator(token.value);
    else if (token.type === "word" && !token.quoted && this.keyword(token)) return;
    else this.simpleCommand();
  }
  operator(value) {
    this.position += 1;
    if (value === "(") {
      this.open({ closes: ")", kind: "group" }, "subshell");
    } else if (value === ")") {
      this.close(")");
    } else if (value === ";;" || value === ";&" || value === ";;&") {
      this.nextCasePattern();
    } else if (value === "\n") {
      if (!["&&", "||", "|"].includes(this.connector)) this.connect(";");
    } else {
      this.connect(value === "|&" ? "|" : value);
    }
  }
  connect(connector) {
    if (this.lastCommand) this.lastCommand.after = connector;
    if (this.lastCompound && continuesList(connector)) this.markContinued(this.lastCompound.from);
    if (this.lastCompound && connector === "|") this.separateProcess(this.lastCompound.from, "|");
    if (connector === "&") this.separateProcess(this.listFrom, "&");
    if (connector === "&" || connector === ";") this.listFrom = this.found.length;
    this.lastCommand = null;
    this.lastCompound = null;
    this.connector = connector;
  }
  markContinued(from) {
    for (const command of this.found.slice(from)) command.continued = true;
  }
  separateProcess(from, followedBy) {
    const process2 = this.block("subshell", { followedBy });
    const level = this.blocks().length;
    for (const { blocks } of this.found.slice(from)) blocks.splice(level, 0, process2);
  }
  /** Handles a reserved word in command position; returns false for an ordinary command. */
  keyword(token) {
    const { value } = token;
    const opener = Object.hasOwn(compoundOpeners, value) ? compoundOpeners[value] : void 0;
    if (opener) return this.openKeyword(value, opener);
    switch (value) {
      case "then":
      case "do":
        this.position += 1;
        this.enterBranch(value);
        return true;
      case "elif":
      case "else":
        this.position += 1;
        this.alternative(value);
        return true;
      case "fi":
      case "done":
      case "esac":
      case "}":
        this.position += 1;
        this.close(value);
        return true;
      case "!":
        this.position += 1;
        this.negated = !this.negated;
        return true;
      case "time":
        this.position += 1;
        return true;
      case "function":
        this.position += 1;
        this.functionName();
        return true;
      default:
        return this.functionDefinition(value);
    }
  }
  openKeyword(value, opener) {
    this.position += 1;
    this.open(opener, "group");
    if (value === "for" || value === "select") this.skipHeader();
    if (value === "case") this.caseHeader();
    return true;
  }
  open({ closes, kind }, group) {
    if (this.frames.length >= maxNestedBlocks) throw new UnsupportedShell();
    const outer = this.blocks();
    if (this.pendingFunction !== null) {
      outer.push(this.block("function", { name: this.pendingFunction }));
      this.pendingFunction = null;
    } else if (this.connector === "&&" || this.connector === "||") {
      outer.push(this.block("branch", { dead: this.skippedInList() }));
    }
    if (this.connector === "|" || group === "subshell") outer.push(this.block("subshell"));
    const from = this.found.length;
    this.blockCount += 1;
    this.frames.push({
      closes,
      kind,
      outer,
      branch: null,
      conditionFrom: from,
      from,
      listFrom: this.listFrom,
      choice: this.blockCount,
      negated: this.negated
    });
    this.startList();
    this.negated = false;
  }
  close(closer) {
    const frame = this.frames.pop();
    if (frame?.closes !== closer) throw new UnsupportedShell();
    if (frame.negated) this.markContinued(frame.from);
    this.startList();
    this.listFrom = frame.listFrom;
    this.lastCompound = { from: frame.from };
  }
  startList() {
    this.connector = ";";
    this.listResult = null;
    this.lastCommand = null;
    this.lastCompound = null;
    this.listFrom = this.found.length;
  }
  enterBranch(word) {
    const frame = this.frames.at(-1);
    const expected = word === "then" ? ["if"] : ["while", "until", "for"];
    if (!frame || !expected.includes(frame.kind)) throw new UnsupportedShell();
    const constant = this.constantCondition(frame);
    const dead = frame.kind === "until" ? constant === true : constant === false;
    const { choice } = frame;
    frame.branch = this.block(word === "then" ? "branch" : "loop", { dead, choice });
    this.startList();
  }
  alternative(word) {
    const frame = this.frames.at(-1);
    if (frame?.kind !== "if" || !frame.branch) throw new UnsupportedShell();
    const settings = { dead: this.constantCondition(frame) === true, choice: frame.choice };
    if (word === "elif") frame.outer = [...frame.outer, this.block("branch", settings)];
    frame.branch = word === "else" ? this.block("branch", settings) : null;
    if (word === "elif") frame.conditionFrom = this.found.length;
    this.startList();
  }
  /** The fixed result of `true`, `:` or `false` as a whole condition. */
  constantCondition(frame) {
    const branchDepth = frame.outer.length;
    const condition = this.found.slice(frame.conditionFrom).filter(({ blocks }) => blocks.length === branchDepth);
    const [only] = condition;
    if (condition.length !== 1 || !only) return null;
    return constantResult(only);
  }
  /** Whether `false &&` or `true ||` earlier in the list skips what comes next. */
  skippedInList() {
    if (this.connector === "&&") return this.listResult === false;
    return this.connector === "||" && this.listResult === true;
  }
  skipHeader() {
    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position];
      if (token?.type === "operator" && token.value !== "(" && token.value !== ")") return;
      if (token?.type === "word" && token.value === "do" && !token.quoted) return;
      this.position += 1;
    }
  }
  caseHeader() {
    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position];
      this.position += 1;
      if (token?.type === "word" && token.value === "in" && !token.quoted) {
        this.nextCasePattern();
        return;
      }
    }
    throw new UnsupportedShell();
  }
  nextCasePattern() {
    const frame = this.frames.at(-1);
    if (frame?.kind !== "case") throw new UnsupportedShell();
    this.startList();
    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position];
      if (token?.type === "word" && token.value === "esac" && !token.quoted) return;
      this.position += 1;
      if (token?.type === "operator" && token.value === ")") {
        frame.branch = this.block("branch", { choice: frame.choice });
        return;
      }
    }
    throw new UnsupportedShell();
  }
  functionName() {
    const token = this.tokens[this.position];
    if (token?.type !== "word") throw new UnsupportedShell();
    this.position += 1;
    this.skipParentheses();
    this.expectBody(token.value);
  }
  functionDefinition(name) {
    const [open, close] = this.tokens.slice(this.position + 1, this.position + 3);
    if (open?.type !== "operator" || open.value !== "(") return false;
    if (close?.type !== "operator" || close.value !== ")") throw new UnsupportedShell();
    this.position += 3;
    this.expectBody(name);
    return true;
  }
  skipParentheses() {
    const [open, close] = this.tokens.slice(this.position, this.position + 2);
    if (open?.type === "operator" && open.value === "(") {
      if (close?.type !== "operator" || close.value !== ")") throw new UnsupportedShell();
      this.position += 2;
    }
  }
  expectBody(name) {
    let token = this.tokens[this.position];
    while (token?.type === "operator" && token.value === "\n") {
      this.position += 1;
      token = this.tokens[this.position];
    }
    const opens = token?.type === "word" && token.value === "{" || token?.type === "operator" && token.value === "(";
    if (!opens || this.functions.has(name)) throw new UnsupportedShell();
    this.functions.add(name);
    this.pendingFunction = name;
  }
  simpleCommand() {
    if (this.pendingFunction !== null) throw new UnsupportedShell();
    const first = this.tokens[this.position];
    const words = [];
    const redirects = [];
    let end = first?.end ?? 0;
    for (; ; ) {
      const token = this.tokens[this.position];
      if (!token || token.type === "operator") break;
      if (token.type === "word") words.push(token);
      else redirects.push(token);
      end = token.end;
      this.position += 1;
    }
    if (words.length === 0) {
      this.redirectCompound(redirects);
      return;
    }
    const command = this.command(words, redirects, first?.start ?? 0, end);
    if (this.skippedInList()) command.blocks.push(this.block("branch", { dead: true }));
    else this.listResult = constantResult(command);
    this.found.push(command);
    this.lastCommand = command;
    this.lastCompound = null;
    this.connector = "";
    this.negated = false;
  }
  /** Redirections after `fi`, `done` or `}` apply to every command of that compound command. */
  redirectCompound(redirects) {
    if (!this.lastCompound) return;
    for (const command of this.found.slice(this.lastCompound.from)) {
      command.redirects.unshift(...redirects.map(({ redirect }) => redirect));
    }
  }
  command(words, redirects, start, end) {
    const from = words.findIndex((word) => !assignmentPattern.test(word.value));
    const split = from < 0 ? words.length : from;
    const bodies = redirects.flatMap(({ body }) => body === null ? [] : [body]);
    const values = words.map(({ value }) => value);
    const templates = {
      words: values.slice(split),
      assignments: values.slice(0, split),
      hereDocuments: bodies
    };
    const own = templates.words.map(plainText);
    const hereDocuments = bodies.map(plainText);
    return {
      words: own,
      assignments: templates.assignments.map(plainText),
      text: [this.source.slice(start, end), ...hereDocuments].join("\n"),
      line: this.lineAt(start),
      before: this.connector,
      after: ";",
      negated: this.negated,
      condition: this.frames.some(
        ({ branch, kind }) => branch === null && ["if", "while", "until"].includes(kind)
      ),
      continued: false,
      redirects: redirects.map(({ redirect }) => redirect),
      hereDocuments,
      templates,
      blocks: this.blocks(),
      nested: this.nestedScripts(words, own),
      live: true
    };
  }
  /** The number of line ends in front of a position. */
  lineAt(position) {
    let low = 0;
    let high = this.lineStarts.length;
    while (high - low > 1) {
      const middle = low + high >> 1;
      if ((this.lineStarts[middle] ?? 0) <= position) low = middle;
      else high = middle;
    }
    return low;
  }
  nestedScripts(words, own) {
    const read = (source) => {
      const script = parseShell(source, this.depth + 1);
      if (!script) throw new UnsupportedShell();
      return script;
    };
    const substituted = words.flatMap(({ substitutions }) => substitutions).map((source) => ({ ...read(source), substitution: true }));
    const inline = inlineScript(own);
    return inline === null ? substituted : [...substituted, read(inline)];
  }
  blocks() {
    const frame = this.frames.at(-1);
    if (!frame) return [];
    return frame.branch ? [...frame.outer, frame.branch] : [...frame.outer];
  }
  block(kind, settings = {}) {
    this.blockCount += 1;
    const id = this.blockCount;
    return { id, kind, choice: id, name: null, dead: false, ...settings };
  }
};
function constantResult({ words, negated }) {
  if (words.length !== 1) return null;
  const result2 = { true: true, ":": true, false: false }[words[0] ?? ""];
  if (result2 === void 0) return null;
  return negated ? !result2 : result2;
}
function inlineScript(words) {
  const first = wrappedCommand(words).index;
  if (words[first] === "eval") return words.slice(first + 1).join(" ");
  if (printers.has(baseName(words[first] ?? ""))) return null;
  for (const [index, word] of words.entries()) {
    if (index < first || !inlineShells.test(baseName(word))) continue;
    const flag = words.findIndex((candidate, at) => at > index && /^-[a-z]*c$/u.test(candidate));
    if (flag > index) return words[flag + 1] ?? null;
  }
  return null;
}
function markUnreachable(commands) {
  for (const command of commands) {
    if (command.blocks.some(({ dead }) => dead)) command.live = false;
  }
  const defined = functionPositions(commands);
  let exiting = /* @__PURE__ */ new Set();
  let known = -1;
  while (known !== exiting.size) {
    known = exiting.size;
    commands.forEach((command, index) => {
      if (!command.live || !endsBlock(command, exiting)) return;
      if (exiting.has(command.words[0] ?? "") && callsTooEarly(command, index, defined)) return;
      const chain = command.blocks.map(({ id }) => id);
      for (const later of commands.slice(index + 1)) {
        if (chain.every((id, level) => later.blocks[level]?.id === id)) later.live = false;
      }
    });
    exiting = exitingFunctions(commands, exiting);
  }
  const called = calledFunctions(commands, defined);
  for (const command of commands) {
    const name = enclosingFunction(command);
    if (name !== null && !called.has(name)) command.live = false;
  }
}
function endsBlock(command, exiting) {
  return (command.words[0] === "return" || endsScript(command, exiting)) && runsUnconditionally(command);
}
function endsScript({ words }, exiting) {
  const [name = ""] = words;
  return name === "exit" || name === "exec" && words.length > 1 || exiting.has(name);
}
function exitingFunctions(commands, known) {
  const exiting = /* @__PURE__ */ new Set();
  const returning = /* @__PURE__ */ new Set();
  for (const command of commands.filter(({ live }) => live)) {
    const block = command.blocks.filter(({ kind }) => kind === "function").at(-1);
    if (!block?.name) continue;
    if (command.words[0] === "return") returning.add(block.name);
    const direct = command.blocks.at(-1) === block && runsUnconditionally(command);
    if (direct && !returning.has(block.name) && endsScript(command, known)) exiting.add(block.name);
  }
  return exiting;
}
function enclosingFunction({ blocks }) {
  return blocks.filter(({ kind }) => kind === "function").at(-1)?.name ?? null;
}
function functionPositions(commands) {
  const positions = /* @__PURE__ */ new Map();
  commands.forEach((command, index) => {
    for (const { kind, name } of command.blocks) {
      if (kind === "function" && name && !positions.has(name)) positions.set(name, index);
    }
  });
  return positions;
}
function callsTooEarly(command, index, defined) {
  if (enclosingFunction(command) !== null) return false;
  return (defined.get(command.words[0] ?? "") ?? -1) > index;
}
function calledFunctions(commands, defined) {
  const called = /* @__PURE__ */ new Set();
  let size = -1;
  while (size !== called.size) {
    size = called.size;
    for (const [index, command] of commands.entries()) {
      const inside = enclosingFunction(command);
      if (!command.live || inside !== null && !called.has(inside)) continue;
      if (callsTooEarly(command, index, defined)) continue;
      calledNames(command).forEach((name) => called.add(name));
    }
  }
  return called;
}
function calledNames(command) {
  const [name = ""] = command.words;
  const nested = command.nested.flatMap(({ commands }) => commands.flatMap(calledNames));
  const [handler = ""] = name === "trap" ? trapArguments(command) : [];
  return [name, ...handler.split(/[\s;&|(){}'"\\]+/u).filter(Boolean), ...nested];
}
function trapArguments({ words }) {
  return words.slice(words[1] === "--" ? 2 : 1);
}
function inlinedCommands(script) {
  const bodies = /* @__PURE__ */ new Map();
  for (const command of script.commands) {
    const name = enclosingFunction(command);
    if (name !== null && command.live) bodies.set(name, [...bodies.get(name) ?? [], command]);
  }
  let lastId = Math.max(0, ...script.commands.flatMap(({ blocks }) => blocks.map(({ id }) => id)));
  const nextId = () => {
    lastId += 1;
    return lastId;
  };
  const defined = functionPositions(script.commands);
  const expand = (command, calling, from) => {
    const [name = ""] = command.words;
    const body = (defined.get(name) ?? 0) < from ? bodies.get(name) : void 0;
    if (!body || calling.includes(name) || calling.length >= maxNestedScripts) return [command];
    const renamed = /* @__PURE__ */ new Map();
    const fresh = (id) => {
      const known = renamed.get(id) ?? nextId();
      renamed.set(id, known);
      return known;
    };
    return body.flatMap((part) => {
      const start = part.blocks.findIndex((block) => block.name === name);
      const inner = part.blocks.slice(start).map((block) => ({ ...block, id: fresh(block.id), choice: fresh(block.choice) }));
      const blocks = [...callerBlocks(command, fresh), ...inner];
      const redirects = [...command.redirects, ...part.redirects];
      const condition = command.condition || part.condition;
      const continued = command.continued || part.continued || command.negated || continuesList(command.after);
      const inlined = { ...part, blocks, redirects, condition, continued };
      return expand(inlined, [...calling, name], from);
    });
  };
  return script.commands.flatMap(
    (command, position) => command.live && enclosingFunction(command) === null ? expand(command, [], position) : []
  );
}
var harmlessInTrap = /* @__PURE__ */ new Set([
  "",
  ":",
  "[",
  "[[",
  "cd",
  "echo",
  "local",
  "popd",
  "printf",
  "rm",
  "rmdir",
  "test",
  "true"
]);
function replacesStatus(trap, commands, depth) {
  if (!trap.live || trap.words[0] !== "trap") return false;
  const [handler = "", ...signals] = trapArguments(trap);
  const runsAtEnd = signals.some(
    (signal) => /^(?:(?:SIG)?(?:DEBUG|ERR|EXIT|RETURN)|0+)$|\$/iu.test(signal)
  );
  if (!runsAtEnd || handler === "-") return false;
  const onlyAtExit = signals.every((signal) => /^(?:(?:SIG)?EXIT|0+)$/iu.test(signal));
  const script = parseShell(handler, depth + 1);
  if (!script) return true;
  const functions = commands.filter((command) => enclosingFunction(command) !== null);
  const steps = inlinedCommands({ commands: [...functions, ...script.commands] });
  const saved = savedStatus(steps);
  return !steps.every(({ words: [name = "", status] }, position) => {
    if (name !== "exit") return harmlessInTrap.has(name);
    if (!onlyAtExit) return false;
    if (status === void 0 || status === "$?" && position === 0) return true;
    return saved !== null && ["$" + saved, "${" + saved + "}"].includes(status);
  });
}
function savedStatus([first, ...others]) {
  const [kept, ...more] = first ? variableChanges(first) : [];
  if (kept?.value !== "$?") return null;
  const later = [...more, ...others.flatMap(variableChanges)];
  return later.some(({ name }) => name === kept.name) ? null : kept.name;
}
function callerBlocks(call, fresh) {
  const blocks = [...call.blocks];
  const add = (kind, key, settings = {}) => {
    const id = fresh(key);
    blocks.push({ id, kind, choice: id, name: null, dead: false, ...settings });
  };
  if (call.before === "&&" || call.before === "||") add("branch", -1);
  if (call.after === "|" || call.after === "&") add("subshell", -2, { followedBy: call.after });
  else if (call.before === "|") add("subshell", -2);
  return blocks;
}

// src/githubrun.ts
function githubRunDefaults(value) {
  if (value === void 0) return { shell: void 0, valid: true, workingDirectory: void 0 };
  const defaults = asRecord(value);
  if (!defaults) return { shell: void 0, valid: false, workingDirectory: void 0 };
  if (defaults.run === void 0) {
    return { shell: void 0, valid: true, workingDirectory: void 0 };
  }
  const run = asRecord(defaults.run);
  return run ? { shell: run.shell, valid: true, workingDirectory: run["working-directory"] } : { shell: void 0, valid: false, workingDirectory: void 0 };
}
function mergeGithubRunDefaults(workflow, job) {
  return {
    valid: workflow.valid && job.valid,
    shell: job.shell ?? workflow.shell,
    workingDirectory: job.workingDirectory ?? workflow.workingDirectory
  };
}
function githubShellSemantics(value, runner) {
  if (value === void 0) {
    return githubRunnerUsesFailFastDefaultShell(runner) ? { failFast: true, supported: true } : { failFast: false, supported: false };
  }
  if (typeof value !== "string") return { failFast: false, supported: false };
  const normalized = value.trim().toLowerCase().replace(/\s+/g, " ");
  if (["bash", "sh"].includes(normalized)) return { failFast: true, supported: true };
  if (["bash {0}", "sh {0}"].includes(normalized)) {
    return { failFast: false, supported: true };
  }
  return { failFast: false, supported: false };
}
function githubRunnerUsesFailFastDefaultShell(value) {
  const labels = (Array.isArray(value) ? value : [value]).filter(
    (label) => typeof label === "string"
  );
  if (labels.length === 0 || labels.some((label) => label.includes("${{"))) return false;
  const normalized = labels.map((label) => label.trim().toLowerCase());
  if (normalized.some((label) => label.includes("windows"))) return false;
  return normalized.some(
    (label) => ["ubuntu", "linux", "macos"].some((operatingSystem) => label.includes(operatingSystem))
  );
}
function githubWorkingDirectoryIsRoot(value) {
  if (value === void 0) return true;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase().replace(/\s+/g, "");
  return [".", "./", "${{github.workspace}}", "$github_workspace", "${github_workspace}"].includes(
    normalized
  );
}
function invalidWorkflowPart(workflow) {
  for (const [jobId, value] of Object.entries(asRecord(workflow.jobs) ?? {})) {
    const job = asRecord(value);
    if (!job) return `job ${jobId} is not a mapping`;
    if (typeof job.uses === "string") continue;
    if (!namesRunner(job["runs-on"])) return `job ${jobId} names no runner`;
    if (!Array.isArray(job.steps) || job.steps.length === 0) return `job ${jobId} has no steps`;
    const invalid = job.steps.findIndex((step) => !isValidStep(asRecord(step)));
    if (invalid >= 0)
      return `job ${jobId}, step ${invalid + 1} is neither one command nor one action`;
  }
  return null;
}
function namesRunner(value) {
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0 && value.every(namesRunner);
  const runner = asRecord(value);
  return runner !== null && (namesRunner(runner.group) || namesRunner(runner.labels));
}
function isValidStep(step) {
  if (!step) return false;
  const kinds = [step.run, step.uses].filter((value) => value !== void 0);
  return kinds.length === 1 && typeof kinds[0] === "string" && kinds[0].trim() !== "";
}
function githubStepRun(step, job, workflow) {
  if (typeof step.run !== "string") return null;
  const defaults = mergeGithubRunDefaults(
    githubRunDefaults(workflow.defaults),
    githubRunDefaults(job.defaults)
  );
  const shell = githubShellSemantics(step.shell ?? defaults.shell, job["runs-on"]);
  const readable = shell.supported && defaults.valid;
  return {
    script: readable ? parseShell(step.run) : null,
    failFast: shell.failFast,
    atRoot: githubWorkingDirectoryIsRoot(step["working-directory"] ?? defaults.workingDirectory)
  };
}
function failFastAt(commands, position, initial) {
  const target = commands[position]?.blocks ?? [];
  let failFast = initial;
  for (const command of commands.slice(0, position)) {
    const setting = failFastSetting(command);
    if (setting === null) continue;
    const apart = blocksApart(command, target);
    if (apart.some(({ kind }) => kind === "subshell")) continue;
    const certain = apart.length === 0 && runsUnconditionally(command);
    failFast = certain ? setting : failFast && setting;
  }
  return failFast;
}
function blocksApart({ blocks }, target) {
  return blocks.filter(
    ({ id, kind }) => kind !== "function" && target.every((block) => block.id !== id)
  );
}
var rootDirectories = /* @__PURE__ */ new Set([
  ".",
  "./",
  "$GITHUB_WORKSPACE",
  "${GITHUB_WORKSPACE}",
  "${{ github.workspace }}",
  "$(git rev-parse --show-toplevel)"
]);
function leftDirectory(commands, position) {
  const target = commands[position]?.blocks ?? [];
  let moved = false;
  for (const command of commands.slice(0, position)) {
    const wrapped = ["builtin", "command"].includes(command.words[0] ?? "");
    const [name = "", directory = ""] = command.words.slice(wrapped ? 1 : 0);
    if (!["cd", "pushd", "popd"].includes(name)) continue;
    const apart = blocksApart(command, target);
    if (apart.some(({ kind }) => kind === "subshell")) continue;
    if (!rootDirectories.has(directory)) moved = true;
    else if (!/^\.\/?$/u.test(directory) && apart.length === 0 && runsUnconditionally(command)) {
      moved = false;
    }
  }
  return moved;
}
function failFastSetting({ words }) {
  if (words[0] !== "set") return null;
  let setting = null;
  for (const [index, option] of words.entries()) {
    const names = words[index + 1] === "errexit" && /^[-+][a-z]*o$/u.test(option);
    if (names || /^[-+][a-z]*e/u.test(option)) setting = option.startsWith("-");
  }
  return setting;
}
function failureEndsStep(commands, position, failFast) {
  const command = commands[position];
  if (!command || command.negated || command.condition || command.after !== ";") return false;
  if (command.continued) return false;
  if (command.blocks.some(({ followedBy }) => followedBy === "&")) return false;
  return position === commands.length - 1 || failFastAt(commands, position, failFast);
}
function commandFailsStep(commands, position, failFast) {
  const command = commands[position];
  if (!command || !runsUnconditionally(command)) return false;
  if (command.blocks.some(({ kind }) => kind !== "function")) return false;
  return failureEndsStep(commands, position, failFast);
}

// src/launches.ts
function stepLaunches(step, harnesses) {
  const action = actionLaunch(step, harnesses);
  if (action) {
    return [
      { harness: action, words: null, index: 0, timeLimit: null, readable: true, command: null }
    ];
  }
  return typeof step.run === "string" ? commandLaunches(step.run, harnesses) : [];
}
function commandLaunches(text, harnesses) {
  const script = parseShell(text);
  return script ? scriptLaunches(script, harnesses, null) : lineLaunches(text, harnesses);
}
function lineLaunches(text, harnesses) {
  return joinedLines(text).flatMap((line) => {
    const words = line.trim().split(/\s+/u).map((token) => token.replace(/^['"]|['"]$/gu, ""));
    const match = launchPosition(words, harnesses);
    return match ? [{ ...match, words, timeLimit: null, readable: false, command: null }] : [];
  });
}
function scriptLaunches(script, harnesses, timeLimit) {
  return script.commands.filter(({ live }) => live).flatMap((command) => {
    const run = wrappedCommand(command.words);
    const inside = shorterLimit(timeLimit, run.timeLimit);
    const own = ownLaunch(command, run.index, harnesses, inside);
    const nested = command.nested.flatMap((inner) => {
      const limited2 = inner.substitution ? timeLimit : inside;
      const known = inner.substitution === true || runsInlineScript(command.words[run.index]);
      return scriptLaunches(inner, harnesses, limited2).map((launch) => ({
        ...launch,
        readable: launch.readable && known,
        command: passesFailureOn(command, inner, launch.command) ? command.text : null
      }));
    });
    return own ? [own, ...nested] : nested;
  });
}
function passesFailureOn(command, inner, launch) {
  if (inner.substitution && command.words.length > 0) return false;
  const last = inner.commands.at(-1);
  return last !== void 0 && last.text === launch && !last.negated && last.blocks.length === 0;
}
function ownLaunch({ words, text }, run, harnesses, timeLimit) {
  if (printers.has(baseName(words[run] ?? ""))) return null;
  const match = launchPosition(words, harnesses);
  if (!match) return null;
  return { ...match, words, timeLimit, readable: match.index === run, command: text };
}
function runsInlineScript(word = "") {
  return word === "eval" || inlineShells.test(baseName(word));
}
function launchPosition(words, harnesses) {
  for (const harness of harnesses) {
    for (const { executables, arguments: launchArguments } of harness.launchers) {
      const index = words.findIndex(
        (word, position) => executables.includes(baseName(word).replace(/@[^@]*$/u, "")) && (launchArguments.length === 0 || optionWords(words, position + 1).some((option) => launchArguments.includes(option)))
      );
      if (index >= 0) return { harness, index };
    }
  }
  return null;
}
function optionWords(words, from) {
  const rest = words.slice(from);
  const end = rest.indexOf("--");
  return end < 0 ? rest : rest.slice(0, end);
}
function actionLaunch(step, harnesses) {
  if (typeof step.uses !== "string") return null;
  const identity = step.uses.split("@")[0]?.toLowerCase() ?? "";
  return harnesses.find(
    ({ launchers }) => launchers.some(({ actions }) => actions.some((action) => action.toLowerCase() === identity))
  ) ?? null;
}
function joinedLines(text) {
  return text.replace(/\\\r?\n/gu, " ").split(/\r?\n/u);
}

// src/roundgate.ts
var unreadGate = [
  { outcome: "success", outputs: /* @__PURE__ */ new Map(), opaque: true },
  { outcome: "failure", outputs: /* @__PURE__ */ new Map(), opaque: true }
];
var outputFile = /^\$(?:GITHUB_OUTPUT|\{GITHUB_OUTPUT\})$/u;
var shellScript = /\.(?:ba)?sh$/iu;
var shellOptions = /^(?:-[aefhlux]*(?:o pipefail)?(?: |$))*$/u;
var fileCommands = /* @__PURE__ */ new Set([
  "[",
  "[[",
  "cat",
  "chmod",
  "cp",
  "git",
  "grep",
  "head",
  "ls",
  "rm",
  "sha256sum",
  "shellcheck",
  "tail",
  "test",
  "wc"
]);
function gateResults(step) {
  const commands = inlinedCommands(step.script);
  const variables = () => new Map(step.variables);
  return commands.flatMap((command, position) => {
    const direct = namesDecisionAt(commands, position, variables(), step) ? new Walk(commands, position, variables(), step, step.failFast).results("success") : [];
    const inside = calledResults(commands, position, step);
    if (!inside) return direct;
    return [
      ...direct,
      ...inside.flatMap(
        (result2) => new Walk(commands, position, variables(), step, step.failFast, result2).results(
          result2.outcome
        )
      )
    ];
  });
}
function invokedScript({ words }, step) {
  const { index: run, elsewhere } = wrappedCommand(words);
  const name = baseName(words[run] ?? "");
  if (printers.has(name) || fileCommands.has(name)) return null;
  const position = words.findIndex((word, index) => index >= run && step.scriptPath(word) !== null);
  const path = step.scriptPath(words[position] ?? "");
  if (path === null) return null;
  const options = words.slice(run + 1, position).join(" ");
  const certain = position === run || inlineShells.test(name) && shellOptions.test(options);
  return { path, position, certain, elsewhere, failFast: /(?:^| )-[a-z]*e/u.test(options) };
}
function calledResults(commands, position, step) {
  const command = commands[position];
  const invoked = command ? invokedScript(command, step) : null;
  const text = invoked ? step.scripts.get(invoked.path) : void 0;
  if (!command || !invoked || text === void 0 || !step.namesDecision(text)) return null;
  const here = !invoked.elsewhere && !leftDirectory(commands, position);
  const readable = here && invoked.certain && shellScript.test(invoked.path);
  const script = readable ? parseShell(text) : null;
  return script ? scriptResults(script, command, invoked, step) : unreadGate;
}
function scriptResults(script, call, { position: scriptAt, failFast }, step) {
  const commands = inlinedCommands(script);
  const variables = new Map(step.variables);
  call.words.slice(scriptAt + 1).forEach((word, index) => {
    variables.set(String(index + 1), /[$`]/u.test(word) ? null : word);
  });
  return commands.flatMap(
    (_command, position) => namesDecisionAt(commands, position, variables, step) ? new Walk(commands, position, new Map(variables), step, failFast).results("success") : []
  );
}
function namesDecisionAt(commands, position, variables, step) {
  const command = commands[position];
  if (!command || command.words.length === 0 || command.condition) return false;
  if (isDeclaration(command)) return false;
  const known = new Map(variables);
  for (const earlier of commands.slice(0, position)) assign(earlier, known, "runs");
  const { words, hereDocuments } = command.templates;
  const text = expandVariables([...words, ...hereDocuments].join(" "), known);
  return step.namesDecision(plainText(text));
}
var Walk = class {
  constructor(commands, decision, variables, step, failFast, called) {
    this.commands = commands;
    this.decision = decision;
    this.variables = variables;
    this.step = step;
    this.failFast = failFast;
    this.called = called;
  }
  commands;
  decision;
  variables;
  step;
  failFast;
  called;
  outputs = /* @__PURE__ */ new Map();
  opaque = false;
  /** Statuses of exits that may have been taken before the end of the path. */
  possibleExits = /* @__PURE__ */ new Set();
  results(status) {
    for (let position = 0; position < this.decision; position += 1) {
      this.apply(position, this.beforeDecision(position));
    }
    this.apply(this.decision, "runs");
    this.called?.outputs.forEach((value, name) => this.outputs.set(name, value));
    this.opaque ||= this.called?.opaque ?? false;
    const ending = this.afterDecision(status);
    const outcomes = /* @__PURE__ */ new Set([...this.possibleExits, ...ending]);
    return [...outcomes].map((outcome) => ({
      outcome,
      outputs: this.outputs,
      opaque: this.opaque
    }));
  }
  /** What ran before the decision: a branch that ends the script cannot have. */
  beforeDecision(position) {
    const relation2 = this.relation(position);
    if (relation2 !== "maybe") return relation2;
    const { blocks } = this.commandAt(position);
    const level = this.divergence(position);
    const branch = blocks[level];
    const ends = this.commands.some(
      (other) => other.words[0] === "exit" && other.blocks.length === level + 1 && other.blocks[level]?.id === branch?.id
    );
    return branch && ends ? "excluded" : "maybe";
  }
  /** Follows the rest of the script and returns the ways it can end. */
  afterDecision(status) {
    const decision = this.commandAt(this.decision);
    const piped = decision.after === "|" || decision.after === "&";
    if (status === "failure" && (piped || decision.condition)) return ["success", "failure"];
    const initial = decision.negated ? opposite(status) : status;
    const stops = decision.after === ";" && !decision.continued && failFastAt(this.commands, this.decision, this.failFast);
    if (initial === "failure" && stops) return ["failure"];
    const path = { list: initial, last: initial };
    for (let position = this.decision + 1; position < this.commands.length; position += 1) {
      const ended = this.follow(position, path);
      if (ended) return ended;
    }
    return [path.last];
  }
  /** Takes one command after the decision, and returns the script's status if it ends there. */
  follow(position, path) {
    const command = this.commandAt(position);
    if (command.before !== "&&" && command.before !== "||") path.list = null;
    const relation2 = this.relationAfter(position, path.list);
    if (relation2 === "excluded") return null;
    const exit = exitStatus(command, this.variables);
    if (exit) {
      if (relation2 === "runs") return exit;
      exit.forEach((possible) => this.possibleExits.add(possible));
      return null;
    }
    this.apply(position, relation2);
    if (relation2 === "runs") {
      path.last = "success";
      if (path.list !== null) path.list = "success";
    }
    return null;
  }
  relationAfter(position, listStatus) {
    const relation2 = this.relation(position);
    const { before, blocks } = this.commandAt(position);
    if (listStatus === null) return relation2;
    const wanted = before === "&&" ? "success" : "failure";
    if (listStatus !== wanted) return "excluded";
    const sameBlock = blocks.length === this.commandAt(this.decision).blocks.length;
    return sameBlock ? "runs" : relation2;
  }
  /** Whether a command runs on the path through the decision, judged by the blocks around both. */
  relation(position) {
    const command = this.commandAt(position);
    const level = this.divergence(position);
    const own = command.blocks[level];
    const other = this.commandAt(this.decision).blocks[level];
    if (own && other && own.choice === other.choice) return "excluded";
    const entered = command.blocks.slice(level).every(({ kind }) => kind === "function" || kind === "subshell");
    const listed = command.before === "&&" || command.before === "||";
    return entered && !listed ? "runs" : "maybe";
  }
  divergence(position) {
    const target = this.commandAt(this.decision).blocks;
    const { blocks } = this.commandAt(position);
    let level = 0;
    while (blocks[level] && blocks[level]?.id === target[level]?.id) level += 1;
    return level;
  }
  apply(position, relation2) {
    if (relation2 === "excluded") return;
    const command = this.commandAt(position);
    assign(command, this.variables, relation2);
    if (this.touchesOutputs(command, position)) this.write(position, relation2);
  }
  touchesOutputs(command, position) {
    if (command.redirects.some(({ target }) => outputFile.test(target))) return true;
    if (command.words[0] === "tee") return command.words.some((word) => outputFile.test(word));
    const invoked = invokedScript(command, this.step);
    if (!invoked || command === this.commands[this.decision]) return false;
    if (invoked.elsewhere || leftDirectory(this.commands, position)) return true;
    return this.step.scripts.get(invoked.path)?.includes("GITHUB_OUTPUT") ?? true;
  }
  write(position, relation2) {
    const command = this.commandAt(position);
    const source = command.words[0] === "tee" ? this.commands[position - 1] : command;
    const text = source ? printedText({ ...source, ...source.templates }) : null;
    if (text === null) {
      this.opaque = true;
      return;
    }
    for (const line of nonEmptyLines(text)) {
      const output = expandVariables(line, this.variables);
      const split = output.indexOf("=");
      const name = output.slice(0, split).trim().toLowerCase();
      if (split < 1 || !/^[\w-]+$/u.test(name)) {
        this.opaque = true;
        continue;
      }
      const value = output.slice(split + 1);
      const fixed = /[$`]/u.test(value) ? null : plainText(value);
      const certain = relation2 === "runs" && this.possibleExits.size === 0;
      this.outputs.set(name, certain || this.outputs.get(name) === fixed ? fixed : null);
    }
  }
  commandAt(position) {
    const command = this.commands[position];
    if (!command) throw new RangeError(`No command at position ${position}`);
    return command;
  }
};
function opposite(status) {
  return status === "success" ? "failure" : "success";
}
function exitStatus(command, variables) {
  const [name, argument = ""] = command.words;
  const inSubshell = command.blocks.some(({ kind }) => kind === "subshell");
  if (!["exit", "return", "exec"].includes(name ?? "") || inSubshell) return null;
  if (name === "exec" && command.words.length === 1) return null;
  if (name === "return") return argument === "" || argument === "0" ? null : ["success", "failure"];
  const text = expandVariables(argument, variables);
  if (name === "exec" || !/^\d+$/u.test(text)) return ["success", "failure"];
  return [Number(text) === 0 ? "success" : "failure"];
}
function assign(command, variables, relation2) {
  const isolated = command.blocks.some(({ kind }) => kind === "subshell");
  if (relation2 === "excluded" || isolated) return;
  for (const { name, value, append } of variableChanges(command)) {
    const text = value === null || append ? null : expandVariables(value, variables);
    const fixed = relation2 === "runs" && text !== null && !/[$`]/u.test(text);
    variables.set(name, fixed ? text : null);
  }
}
function nonEmptyLines(text) {
  return text.split("\n").filter((line) => line.trim() !== "");
}
function gateState({ outcome, outputs, opaque }, reference, mapped) {
  return {
    outcome,
    value: (path) => {
      if (reference === null || !path.startsWith(`${reference}.`)) return void 0;
      const property = path.slice(reference.length + 1);
      if (["outcome", "conclusion", "result"].includes(property)) return outcome;
      const name = /^outputs\.([\w-]+)$/u.exec(property)?.[1];
      const output = name === void 0 ? null : mapped(name);
      if (output === null || opaque) return void 0;
      return outputs.has(output) ? outputs.get(output) ?? void 0 : "";
    }
  };
}

// src/runcaps.ts
var loopEvents = /* @__PURE__ */ new Set([
  "check_run",
  "check_suite",
  "issue_comment",
  "pull_request_review",
  "pull_request_review_comment",
  "workflow_run"
]);
var scriptPrefix = /^(?:\.\/|\$\{?GITHUB_WORKSPACE\}?\/)/u;
var scriptExtensions = [".sh", ".bash", ".mjs", ".cjs", ".js", ".mts", ".ts", ".py"];
function runCapScriptPaths(providers, harnesses) {
  const paths = /* @__PURE__ */ new Set();
  for (const workflow of githubWorkflows(providers).workflows) {
    for (const [, job] of workflow.jobs) {
      const steps = jobSteps(job);
      if (!steps.some((step) => stepLaunches(step, harnesses).length > 0)) continue;
      for (const step of [...steps, ...neededSteps(workflow, job)]) {
        stepScripts(step).forEach((path) => paths.add(path));
      }
    }
  }
  return [...paths];
}
function evaluateRunCaps(input) {
  const parsed = githubWorkflows(input.providers);
  const findings = {
    met: [],
    gaps: [],
    problems: [...parsed.problems, ...input.unread ?? [], ...unparsedProviderLaunches(input)],
    references: /* @__PURE__ */ new Set(),
    unserialised: []
  };
  const triggers = effectiveTriggers(parsed.workflows);
  let launches = 0;
  for (const workflow of parsed.workflows) {
    const resolved = triggers.get(workflow.path) ?? { events: /* @__PURE__ */ new Set(), unresolved: true };
    for (const [jobId, job] of workflow.jobs) {
      const steps = jobSteps(job);
      const jobLaunches = steps.flatMap(
        (step, stepIndex) => labelledLaunches(step, stepIndex, input.harnesses)
      );
      if (jobLaunches.length === 0) continue;
      launches += jobLaunches.length;
      findings.references.add(workflow.path);
      const invalid = invalidWorkflowPart(workflow.document);
      if (invalid) {
        findings.problems.push(`${workflow.path} starts an agent but cannot run: ${invalid}`);
        continue;
      }
      if (resolved.unresolved) {
        findings.problems.push(
          `${workflow.path} is a reusable workflow that starts an agent, and no tracked workflow calls it, so the events that start it are unknown`
        );
        continue;
      }
      const context = {
        workflow,
        jobId,
        job,
        steps,
        loop: [...resolved.events].filter((event) => loopEvents.has(event)).sort((left, right) => left.localeCompare(right))
      };
      for (const launch of jobLaunches) judgeLaunch(context, launch, input, findings);
    }
  }
  return runCapOutcome(launches, findings);
}
function runCapOutcome(launches, findings) {
  const references2 = [...findings.references];
  if (launches === 0 && findings.problems.length > 0) {
    return {
      status: "unknown",
      summary: withNotes(
        "No agent harness launch was found in the CI configuration this check could read",
        findings.problems
      ),
      references: references2
    };
  }
  if (launches === 0) {
    return {
      status: "not_met",
      summary: "No tracked CI workflow starts an agent harness, so the repository shows no run caps; platform evidence can show caps on agent runs started elsewhere",
      references: references2
    };
  }
  if (findings.gaps.length > 0 || findings.problems.length > 0) {
    return {
      status: findings.gaps.length > 0 ? "not_met" : "unknown",
      summary: withNotes("Not every CI agent run is capped, decided at its cap and round-gated", [
        ...findings.gaps,
        ...findings.problems
      ]),
      references: references2,
      enforcement: "harness-enforced"
    };
  }
  const caveat = findings.unserialised.length > 0 ? `. Runs are not serialised per pull request in ${findings.unserialised.join(", ")}, so two rounds can read the same count` : "";
  return {
    status: "met",
    summary: `${withNotes("Every CI agent run is capped and ends in a named decision", findings.met)}${caveat}`,
    references: references2,
    enforcement: "harness-enforced"
  };
}
function labelledLaunches(step, stepIndex, harnesses) {
  const launches = stepLaunches(step, harnesses);
  const label = stepLabel(step, stepIndex);
  return launches.map((launch, position) => ({
    ...launch,
    label: launches.length > 1 ? `${label}, launch ${position + 1}` : label,
    stepIndex,
    step
  }));
}
function judgeLaunch(context, launch, input, findings) {
  const where = `${context.workflow.path} job ${context.jobId}, ${launch.label}`;
  const caps = runCaps(context.job, launch);
  if (caps.expression) {
    findings.problems.push(
      `${where} sets timeout-minutes from an expression this check does not evaluate`
    );
  }
  if (!launch.readable) {
    findings.problems.push(`${where} starts ${launch.harness.name} in a script it cannot read`);
  } else if (caps.found.length === 0 && !caps.expression) {
    findings.gaps.push(`${where} starts ${launch.harness.name} with no turn, time or spend cap`);
  }
  const decision = judgeDecision(context, launch, caps, input, findings);
  const gate = context.loop.length > 0 ? judgeRoundGate(context, launch, input, findings) : null;
  if (caps.found.length > 0 && decision && (context.loop.length === 0 || gate)) {
    const rounds = gate ? `, rounds gated by ${gate}` : "";
    findings.met.push(
      `${where} caps ${launch.harness.name} by ${caps.found.join(" and ")}${rounds}, and ${decision} names the decision at the cap`
    );
  }
}
function judgeDecision(context, launch, caps, input, findings) {
  const where = `${context.workflow.path} job ${context.jobId}, ${launch.label}`;
  const steps = decisionSteps(context, launch, caps, input.decisionTerms);
  const found = steps.find(({ atCap }) => atCap === "runs");
  if (found) return found.label;
  const unclear = steps.find(({ atCap }) => atCap === "unknown");
  if (unclear) {
    findings.problems.push(
      `${where} may end at its cap without a decision, because this check cannot tell whether ${unclear.label} then runs`
    );
    return null;
  }
  findings.gaps.push(
    `${where} has no later step that runs when the agent fails or is cancelled and names a decision`
  );
  return null;
}
function judgeRoundGate(context, launch, input, findings) {
  const where = `${context.workflow.path} job ${context.jobId}, ${launch.label}`;
  const gates = roundGates(context, launch, input);
  const found = gates.find(({ launch: result2 }) => result2 === "skipped");
  const unclear = gates.find(({ launch: result2 }) => result2 === "unknown");
  if (!found && unclear) {
    findings.problems.push(
      `${where} runs on ${context.loop.join(", ")}, and this check cannot tell whether ${unclear.label} stops it at the round budget`
    );
    return null;
  }
  if (!found) {
    findings.gaps.push(
      `${where} runs on ${context.loop.join(", ")} without first reading a round count that stops it at a budget with a named decision`
    );
    return null;
  }
  for (const path of stepScripts(found.step)) {
    if (input.scripts.has(path)) findings.references.add(path);
  }
  if (!context.workflow.serialised && !("concurrency" in context.job)) {
    findings.unserialised.push(context.workflow.path);
  }
  return found.label;
}
function runCaps(job, launch) {
  const found = [];
  let expression = false;
  for (const [owner, value] of [
    ["job", job["timeout-minutes"]],
    ["step", launch.step["timeout-minutes"]]
  ]) {
    if (typeof value === "number" && value > 0) found.push(`${owner} timeout-minutes ${value}`);
    if (typeof value === "string" && value.includes("${{")) expression = true;
  }
  const ownCaps = launch.readable ? argumentCapsOf(launch) : [];
  const timeLimit = launch.readable ? launch.timeLimit : null;
  if (timeLimit !== null) found.push("a timeout wrapper");
  found.push(...ownCaps);
  const jobLimit = positiveNumber(job["timeout-minutes"]) ?? Infinity;
  const stepLimit = positiveNumber(launch.step["timeout-minutes"]) ?? Infinity;
  const endsStep = ownCaps.length > 0 || Math.min(stepLimit, timeLimit ?? Infinity) < jobLimit;
  return { found, expression, endsStep };
}
function positiveNumber(value) {
  return typeof value === "number" && value > 0 ? value : null;
}
function argumentCapsOf({ harness, words, index, step }) {
  const caps = words === null ? actionCaps(harness, step) : argumentCaps(optionWords(words, index + 1), harness.cap_arguments);
  return [...new Set(caps)];
}
function actionCaps(harness, step) {
  const inputs = new Map(
    Object.entries(asRecord(step.with) ?? {}).map(([name, value]) => [name.toLowerCase(), value])
  );
  const names = harness.launchers.flatMap(({ argument_inputs: argumentInputs }) => argumentInputs);
  return names.flatMap((name) => {
    const value = inputs.get(name.toLowerCase());
    if (typeof value !== "string") return [];
    const uncommented = value.replaceAll(/^[\t ]*#.*$/gmu, "");
    return argumentCaps(optionWords(quotedWords(uncommented) ?? [], 0), harness.cap_arguments);
  });
}
function argumentCaps(words, capArguments) {
  return words.flatMap((word, position) => {
    const separator = word.indexOf("=");
    if (separator > 0 && separator < word.length - 1) {
      return capArguments.includes(word.slice(0, separator)) ? [word.replace("=", " ")] : [];
    }
    const next = words[position + 1];
    if (!capArguments.includes(word) || !next || next.startsWith("-")) return [];
    return [`${word} ${next}`];
  });
}
function decisionSteps(context, launch, caps, terms) {
  const endings = cappedRuns(context, launch, caps);
  const names = (step) => mentions(liveText(step), terms);
  const later = context.steps.flatMap((step, index) => {
    if (index <= launch.stepIndex || !names(step)) return [];
    const atCap = effectAtCap(
      endings,
      (run) => evaluateCondition(step.if, sameJobState(run, launch.step))
    );
    return [{ label: stepLabel(step, index), atCap }];
  });
  const dependent = [...context.workflow.jobs].flatMap(([jobId, job]) => {
    const deciding = jobSteps(job).filter(names);
    if (!jobNeeds(job).includes(context.jobId) || deciding.length === 0) return [];
    const result2 = `needs.${context.jobId.toLowerCase()}.result`;
    const effects = deciding.map(
      (step) => effectAtCap(
        endings,
        (run) => neededEffect(job.if, step.if, {
          outcome: run.job,
          value: (path) => path === result2 ? run.job : void 0
        })
      )
    );
    return effects.map((atCap) => ({ label: `job ${jobId}`, atCap }));
  });
  return [...later, ...dependent];
}
function cappedRuns(context, launch, caps) {
  const failed = { job: "failure", outcome: "failure", conclusion: "failure" };
  const cancelled = { job: "cancelled", outcome: "cancelled", conclusion: "cancelled" };
  if (!caps.endsStep) return [[failed, cancelled]];
  const allowed = { job: "success", outcome: "failure", conclusion: "success" };
  const hidden = { job: "success", outcome: "success", conclusion: "success" };
  const continueOnError = launch.step["continue-on-error"] ?? false;
  const reported = continueOnError === true ? [allowed] : [failed];
  if (typeof continueOnError !== "boolean") reported.push(allowed);
  if (!launchFailsStep(context, launch)) reported.push(hidden);
  const jobTimeout = caps.found.some((cap) => cap.startsWith("job "));
  return jobTimeout ? [reported, [cancelled]] : [reported];
}
function launchFailsStep(context, launch) {
  if (launch.words === null || "timeout-minutes" in launch.step) return true;
  const run = githubStepRun(launch.step, context.job, context.workflow.document);
  if (!run?.script) return false;
  const commands = inlinedCommands(run.script);
  const position = commands.findIndex(({ text }) => text === launch.command);
  return failureEndsStep(commands, position, run.failFast);
}
function effectAtCap(endings, effect) {
  const effects = endings.map((runs) => agreed(runs.map(effect)));
  if (effects.includes("runs")) return "runs";
  return effects.includes("unknown") ? "unknown" : "skipped";
}
function sameJobState(run, step) {
  const reference = typeof step.id === "string" ? `steps.${step.id.toLowerCase()}` : null;
  const values = new Map(
    reference ? [
      [`${reference}.outcome`, run.outcome],
      [`${reference}.conclusion`, run.conclusion]
    ] : []
  );
  return { outcome: run.job, value: (path) => values.get(path) };
}
function roundGates(context, launch, input) {
  const direct = (path) => path;
  const sameJob = context.steps.slice(0, launch.stepIndex).flatMap((step, index) => {
    const results = gateStepResults(step, context.job, context.workflow, input);
    if (!results) return [];
    const reference = typeof step.id === "string" ? `steps.${step.id.toLowerCase()}` : null;
    const effects = results.map(
      (result2) => evaluateCondition(launch.step.if, gateState(result2, reference, direct))
    );
    return [{ label: stepLabel(step, index), step, launch: agreed(effects) }];
  });
  const needed = jobNeeds(context.job).flatMap((jobId) => {
    const job = context.workflow.jobs.get(jobId) ?? {};
    return jobSteps(job).flatMap((step) => {
      const results = gateStepResults(step, job, context.workflow, input);
      if (!results) return [];
      const outputs = (name) => mappedOutput(job, step, name);
      const effects = results.map((result2) => {
        const state = gateState(result2, `needs.${jobId.toLowerCase()}`, outputs);
        return neededEffect(context.job.if, launch.step.if, state);
      });
      return [{ label: `job ${jobId}`, step, launch: agreed(effects) }];
    });
  });
  return [...sameJob, ...needed];
}
function neededEffect(jobCondition, stepCondition, state) {
  const jobRuns = evaluateCondition(jobCondition, state);
  if (jobRuns === "skipped") return "skipped";
  const stepRuns = evaluateCondition(stepCondition, { ...state, outcome: "success" });
  if (stepRuns === "skipped") return "skipped";
  return jobRuns === "runs" && stepRuns === "runs" ? "runs" : "unknown";
}
function agreed(effects) {
  const [first = "unknown", ...others] = effects;
  return others.every((effect) => effect === first) ? first : "unknown";
}
function mappedOutput(job, step, name) {
  const entry = Object.entries(asRecord(job.outputs) ?? {}).find(
    ([output]) => output.toLowerCase() === name
  );
  if (!entry || typeof entry[1] !== "string" || typeof step.id !== "string") return null;
  const source = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.([\w-]+)\s*\}\}$/u.exec(entry[1].trim());
  if (source?.[1]?.toLowerCase() !== step.id.toLowerCase()) return null;
  return source[2]?.toLowerCase() ?? null;
}
function gateStepResults(step, job, workflow, input) {
  if (step.if !== void 0) return null;
  const continueOnError = step["continue-on-error"];
  if (continueOnError !== void 0 && continueOnError !== false) return null;
  const text = [
    liveText(step),
    ...stepScripts(step).map((path) => scriptText(path, input.scripts.get(path) ?? ""))
  ].join("\n");
  if (!mentions(text, input.roundTerms) || !mentions(text, input.decisionTerms)) return null;
  const run = githubStepRun(step, job, workflow.document);
  if (!run?.script || !run.atRoot) return unreadGate;
  const variables = new Map(
    Object.entries(asRecord(step.env) ?? {}).flatMap(
      ([name, value]) => typeof value === "string" && !value.includes("${{") ? [[name, value]] : []
    )
  );
  const results = gateResults({
    script: run.script,
    failFast: run.failFast,
    variables,
    scripts: input.scripts,
    scriptPath,
    namesDecision: (candidate) => mentions(candidate, input.decisionTerms)
  });
  return results.length > 0 ? results : null;
}
function liveText(step) {
  const inputs = Object.values(asRecord(step.with) ?? {}).filter(
    (value) => typeof value === "string"
  );
  const run = typeof step.run === "string" ? shellText(step.run) : "";
  return [run, ...inputs].join("\n");
}
function scriptText(path, text) {
  return /\.(?:ba)?sh$/iu.test(path) ? shellText(text) : text;
}
function shellText(text) {
  const script = parseShell(text);
  return script ? liveCommands(script).map((command) => command.text).join("\n") : text;
}
function stepScripts(step) {
  if (typeof step.run !== "string") return [];
  const paths = step.run.split(/\s+/u).map((token) => token.replace(/^['"]|['"]$/g, "")).flatMap((token) => {
    const path = scriptPath(token);
    return path ? [path] : [];
  });
  return [...new Set(paths)];
}
function scriptPath(token) {
  const path = token.replace(scriptPrefix, "");
  if (!/^[\w./-]+$/u.test(path)) return null;
  if (!scriptExtensions.some((extension) => path.endsWith(extension))) return null;
  const segments = path.split("/");
  return segments.some((segment) => segment === "" || segment === "." || segment === "..") ? null : path;
}
function mentions(text, terms) {
  return terms.some((term) => termExpression(term).test(text));
}
function termExpression(term) {
  const parts = term.trim().split(/\s+/u).map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`));
  const separator = String.raw`[\s_-]+`;
  return new RegExp(String.raw`\b${parts.join(separator)}\b`, "iu");
}
function stepLabel(step, index) {
  return typeof step.name === "string" ? `step "${step.name.trim()}"` : `step ${index + 1}`;
}
function jobSteps(job) {
  if (!Array.isArray(job.steps)) return [];
  return job.steps.flatMap((step) => {
    const record2 = asRecord(step);
    return record2 ? [record2] : [];
  });
}
function jobNeeds(job) {
  if (typeof job.needs === "string") return [job.needs];
  if (Array.isArray(job.needs)) {
    return job.needs.filter((need) => typeof need === "string");
  }
  return [];
}
function neededSteps(workflow, job) {
  return jobNeeds(job).flatMap((needed) => {
    const neededJob = workflow.jobs.get(needed);
    return neededJob ? jobSteps(neededJob) : [];
  });
}
function githubWorkflows(providers) {
  const workflows = [];
  const problems = [];
  for (const file of providers.find(({ id }) => id === "github-actions")?.files ?? []) {
    const parsed = parseWorkflow(file);
    if ("problem" in parsed) problems.push(parsed.problem);
    else workflows.push(parsed.workflow);
  }
  return { workflows, problems };
}
function parseWorkflow(file) {
  let document;
  try {
    document = parse2(file.text, { maxAliasCount: 50 });
  } catch {
    return { problem: `${file.path} is not valid YAML` };
  }
  const root = asRecord(document) ?? {};
  const jobs = /* @__PURE__ */ new Map();
  for (const [jobId, job] of Object.entries(asRecord(root.jobs) ?? {})) {
    const record2 = asRecord(job);
    if (record2) jobs.set(jobId, record2);
  }
  return {
    workflow: {
      path: file.path,
      on: root.on,
      triggers: workflowTriggers(root.on),
      jobs,
      document: root,
      serialised: root.concurrency !== void 0
    }
  };
}
function workflowTriggers(value) {
  if (typeof value === "string") return /* @__PURE__ */ new Set([value]);
  if (Array.isArray(value)) {
    return new Set(value.filter((event) => typeof event === "string"));
  }
  return new Set(Object.keys(asRecord(value) ?? {}));
}
function effectiveTriggers(workflows) {
  const resolved = /* @__PURE__ */ new Map();
  const resolve5 = (workflow, visiting) => {
    const known = resolved.get(workflow.path);
    if (known) return known;
    const events = new Set([...workflow.triggers].filter((event) => event !== "workflow_call"));
    let unresolved = false;
    if (workflow.triggers.has("workflow_call")) {
      const callers = workflows.filter(
        (caller) => caller.path !== workflow.path && !visiting.has(caller.path) && [...caller.jobs.values()].some(
          ({ uses }) => typeof uses === "string" && uses.replace(/^[.$]\//u, "").split("@")[0] === workflow.path
        )
      );
      if (callers.length === 0 && events.size === 0) unresolved = true;
      for (const caller of callers) {
        const inherited = resolve5(caller, /* @__PURE__ */ new Set([...visiting, workflow.path]));
        inherited.events.forEach((event) => events.add(event));
        unresolved ||= inherited.unresolved;
      }
    }
    const entry = { events, unresolved };
    resolved.set(workflow.path, entry);
    return entry;
  };
  workflows.forEach((workflow) => resolve5(workflow, /* @__PURE__ */ new Set([workflow.path])));
  return resolved;
}
function unparsedProviderLaunches(input) {
  return input.providers.filter(({ id }) => id !== "github-actions").flatMap(({ files }) => files).filter(({ text }) => lineLaunches(text, input.harnesses).length > 0).map(({ path }) => `${path} starts an agent through a CI provider this check does not parse`);
}

// src/draftchecks.ts
var pullRequestEvents = ["pull_request", "pull_request_target"];
var defaultActivityTypes = ["opened", "reopened", "synchronize"];
var draftActivity = ["opened", "synchronize"];
var draftState = "github.event.pull_request.draft";
function draftSkippedChecks(files, requiredChecks) {
  const report = { issues: [], others: [], references: [], problems: [] };
  for (const file of files) {
    const parsed = parseWorkflow(file);
    if ("problem" in parsed) {
      report.problems.push(parsed.problem);
      continue;
    }
    const { workflow } = parsed;
    if (!pullRequestEvents.some((event) => workflow.triggers.has(event))) continue;
    addSkippedJobs(report, file.path, workflow, requiredChecks);
  }
  return report;
}
function addSkippedJobs(report, path, workflow, requiredChecks) {
  const types = activityTypes(workflow);
  const starts = [...types].flatMap(
    ([event, actions]) => draftActivity.filter((action) => actions.includes(action)).map((action) => ({ event, action }))
  );
  const restarts = [...types.values()].some((actions) => actions.includes("ready_for_review"));
  const restart = restarts ? "" : ", and leaving draft does not start it";
  for (const [jobId, job] of workflow.jobs) {
    const skip = draftSkip(workflow, jobId, starts, /* @__PURE__ */ new Set());
    if (skip === null) continue;
    if ("undecided" in skip) {
      report.problems.push(`${path} job "${jobId}" ${skip.undecided}`);
      continue;
    }
    const required = requiredChecks.filter((check) => producesCheck(jobId, job, check));
    const label = `${path} job "${jobId}" ${skip.skips}${restart}`;
    if (required.length === 0) {
      report.others.push(label);
    } else {
      report.issues.push(`required check ${required.join(", ")}: ${label}`);
      report.references.push(path);
    }
  }
}
function activityTypes(workflow) {
  const events = asRecord(workflow.on);
  const started = pullRequestEvents.filter((event) => workflow.triggers.has(event));
  return new Map(
    started.map((event) => {
      const types = asRecord(events?.[event])?.types;
      if (typeof types === "string") return [event, [types]];
      return [event, Array.isArray(types) ? types.map(String) : defaultActivityTypes];
    })
  );
}
function draftSkip(workflow, jobId, starts, visiting) {
  if (starts.length === 0) {
    return { skips: "does not start when a pull request is opened or updated" };
  }
  const job = workflow.jobs.get(jobId);
  if (!job || visiting.has(jobId)) return null;
  const own = conditionOnDrafts(job.if, starts, null);
  if (own === "skipped") return { skips: "skips draft pull requests" };
  const undecided = {
    undecided: "reads the draft state in a condition this check could not decide"
  };
  for (const needed of jobNeeds(job)) {
    const upstream = draftSkip(workflow, needed, starts, /* @__PURE__ */ new Set([...visiting, jobId]));
    if (upstream === null) continue;
    const dependent = conditionOnDrafts(job.if, starts, needed);
    if (dependent === "runs") continue;
    if (dependent === "unknown" || "undecided" in upstream) return undecided;
    return { skips: `needs job "${needed}", which skips draft pull requests` };
  }
  return own === "unknown" ? undecided : null;
}
function conditionOnDrafts(condition, starts, skippedJob) {
  const neededResult = skippedJob === null ? null : `needs.${skippedJob.toLowerCase()}.result`;
  const decisive = [draftState, ...neededResult === null ? [] : [neededResult]];
  let readsDraft = typeof condition === "string" && /draft/iu.test(condition);
  const results = starts.flatMap(({ event, action }) => {
    const evaluate = (draft) => {
      const skipped = draft && neededResult !== null;
      const values = new Map([
        ["github.event_name", event],
        ["github.event.action", action],
        [draftState, draft],
        ...skipped ? [[neededResult, "skipped"]] : []
      ]);
      return evaluateCondition(condition, {
        outcome: skipped ? "skipped" : "success",
        value: (path) => {
          readsDraft ||= decisive.some((name) => name === path || name.startsWith(`${path}.`));
          return values.get(path);
        }
      });
    };
    const onDraft = evaluate(true);
    const otherwise = evaluate(false);
    if (onDraft === "skipped" && otherwise === "skipped") return [];
    if (onDraft === "unknown" && otherwise === "unknown") return [readsDraft ? "unknown" : "runs"];
    return [onDraft];
  });
  if (results.includes("skipped")) return "skipped";
  return results.includes("unknown") ? "unknown" : "runs";
}
function producesCheck(jobId, job, check) {
  const name = typeof job.name === "string" && job.name.trim() !== "" ? job.name.trim() : jobId;
  const pattern = name.replace(/\$\{\{.*?\}\}/g, "*");
  return [pattern, `${pattern} (*)`, `${pattern} / *`].some(
    (candidate) => wildcardMatch(candidate, check)
  );
}

// src/guidance.ts
import { posix } from "path";
function guidanceOverLimit(limits, files, settings) {
  const observation = { issues: [], references: [], problems: [] };
  for (const limit of limits) {
    const { maximum, problem } = effectiveLimit(limit, settings);
    if (problem) observation.problems.push(problem);
    const byDirectory = /* @__PURE__ */ new Map();
    for (const name of [...limit.file_names].reverse()) {
      for (const file of files.filter(({ path }) => posix.basename(path) === name)) {
        byDirectory.set(posix.dirname(file.path), file);
      }
    }
    const chains = [...byDirectory.keys()].map(
      (directory) => ancestorDirectories(directory).flatMap((ancestor) => byDirectory.get(ancestor) ?? [])
    ).map((chain) => ({ chain, bytes: chain.reduce((total, { bytes }) => total + bytes, 0) })).filter(({ bytes }) => bytes > maximum);
    const shortest = chains.filter(
      ({ chain }) => !chains.some(
        (other) => other.chain.length < chain.length && other.chain.every((file) => chain.includes(file))
      )
    );
    for (const { chain, bytes } of shortest) {
      const paths = chain.map(({ path }) => path);
      observation.issues.push(
        `${paths.join(" + ")} total ${bytes} bytes, and ${limit.name} loads at most ${maximum}`
      );
      observation.references.push(...paths);
    }
  }
  return observation;
}
function effectiveLimit(limit, settings) {
  const setting = limit.limit_setting;
  const text = setting ? settings.get(setting.path) : void 0;
  if (!setting || text === void 0) return { maximum: limit.max_bytes, problem: null };
  const parsed = parseSettings(text, setting.format);
  if (!parsed) {
    return {
      maximum: limit.max_bytes,
      problem: `${setting.path} was not read, so the ${limit.name} default limit was used`
    };
  }
  const configured = parsed[setting.key];
  const valid = typeof configured === "number" && Number.isInteger(configured) && configured >= 0;
  return { maximum: valid ? configured : limit.max_bytes, problem: null };
}
function ancestorDirectories(directory) {
  if (directory === ".") return ["."];
  const parts = directory.split("/");
  return [".", ...parts.map((_, index) => parts.slice(0, index + 1).join("/"))];
}
function proseOnlyPointers(entries, canonicalGuidance, files) {
  const observation = { issues: [], references: [], problems: [] };
  const byPath = new Map(files.map((file) => [file.path, file]));
  const directories = [...new Set(files.map(({ path }) => posix.dirname(path)))].sort(
    (left, right) => left.localeCompare(right)
  );
  const inside = (directory, paths) => paths.map((path) => posix.join(directory, path)).filter((path) => byPath.has(path));
  for (const entry of entries) {
    const issues = /* @__PURE__ */ new Map();
    for (const directory of directories) {
      const chain = ancestorDirectories(directory);
      const canonical = chain.flatMap((ancestor) => inside(ancestor, canonicalGuidance));
      const loaded = new Set(
        chain.flatMap((ancestor) => inside(ancestor, entry.entry_files)).flatMap((path) => byPath.get(path) ?? []).flatMap((file) => [...importedPaths(file, byPath, entry.max_import_depth)])
      );
      for (const path of inside(directory, entry.entry_files)) {
        const file = byPath.get(path);
        if (!file) continue;
        for (const target of canonical) {
          if (target === path || loaded.has(target) || !namesPath(file, target, byPath)) continue;
          issues.set(
            `${path} names ${target} without importing it, so ${entry.name} does not load it`,
            path
          );
        }
      }
    }
    observation.issues.push(...issues.keys());
    observation.references.push(...issues.values());
  }
  return observation;
}
function namesPath(file, target, files) {
  const directory = posix.dirname(file.path);
  const names = [posix.relative(directory, target)];
  if (!files.has(posix.join(directory, target))) names.push(target);
  return names.some((name) => {
    let index = file.text.indexOf(name);
    while (index >= 0) {
      const before = file.text.slice(0, index).replace(/\.\/$/, "");
      if (!/[\w./-]$/.test(before)) return true;
      index = file.text.indexOf(name, index + 1);
    }
    return false;
  });
}
function importedFilePaths(file) {
  return importTargets(file.text).map((target) => posix.normalize(posix.join(posix.dirname(file.path), target))).filter((path) => !path.startsWith("../"));
}
function importedPaths(start, files, maxDepth) {
  const seen = /* @__PURE__ */ new Set();
  let current = [start];
  for (let depth = 0; depth < maxDepth && current.length > 0; depth += 1) {
    const next = [];
    for (const file of current) {
      for (const path of importedFilePaths(file)) {
        if (seen.has(path)) continue;
        seen.add(path);
        const imported = files.get(path);
        if (imported) next.push(imported);
      }
    }
    current = next;
  }
  return seen;
}
function importTargets(text) {
  const visible = withoutCodeSpans(withoutComments(withoutFences(text)));
  return [...visible.matchAll(/(?:^|\s)@((?:\\ |[^\s\\])+)/g)].map((match) => withoutTrailingPunctuation((match[1] ?? "").replaceAll(String.raw`\ `, " "))).filter((target) => target !== "" && !target.startsWith("/") && !target.startsWith("~"));
}
function withoutCodeSpans(text) {
  const runs = [...text.matchAll(/`+/g)].map(({ 0: run, index }) => ({
    length: run.length,
    index
  }));
  const closing = /* @__PURE__ */ new Map();
  const later = /* @__PURE__ */ new Map();
  for (let run = runs.length - 1; run >= 0; run -= 1) {
    const length = runs[run]?.length ?? 0;
    const match = later.get(length);
    if (match !== void 0) closing.set(run, match);
    later.set(length, run);
  }
  const kept = [];
  let position = 0;
  for (let run = 0; run < runs.length; run += 1) {
    const match = closing.get(run);
    if (match === void 0) continue;
    kept.push(text.slice(position, runs[run]?.index));
    position = (runs[match]?.index ?? 0) + (runs[match]?.length ?? 0);
    run = match;
  }
  return [...kept, text.slice(position)].join(" ");
}
function withoutComments(text) {
  const kept = [];
  let position = 0;
  while (position < text.length) {
    const start = text.indexOf("<!--", position);
    const end = start < 0 ? -1 : text.indexOf("-->", start + 4);
    if (end < 0) break;
    kept.push(text.slice(position, start));
    position = end + 3;
  }
  return [...kept, text.slice(position)].join(" ");
}
function withoutTrailingPunctuation(target) {
  let end = target.length;
  while (end > 0 && "),.:;".includes(target.charAt(end - 1))) end -= 1;
  return target.slice(0, end);
}
function withoutFences(text) {
  let fence = null;
  const kept = [];
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== null) {
      if (marker?.startsWith(fence)) fence = null;
    } else if (marker) {
      fence = marker;
    } else {
      kept.push(line);
    }
  }
  return kept.join("\n");
}

// src/mergerules.ts
import { parse as parse3 } from "yaml";
var dayMilliseconds = 864e5;
function parseMergeRulesContracts(files) {
  const contracts = [];
  const problems = [];
  for (const file of files) {
    const contract = parseContract(file);
    if (typeof contract === "string") problems.push(`${file.path} ${contract}`);
    else contracts.push(contract);
  }
  return { contracts, problems };
}
function parseContract(file) {
  let document;
  try {
    document = parse3(file.text, { maxAliasCount: 50 });
  } catch {
    return "is not valid YAML";
  }
  const root = asRecord(document);
  if (typeof root?.branch !== "string" || root.branch.trim() === "") return "names no branch";
  const checks = root.required_checks;
  if (!Array.isArray(checks) || checks.length === 0 || !checks.every(isCheckName)) {
    return "lists no required checks by name";
  }
  const approvals = root.required_approvals;
  if (typeof approvals !== "number" || !Number.isInteger(approvals) || approvals < 0) {
    return "does not declare required_approvals as a whole number";
  }
  const drift = asRecord(root.drift_check);
  const freshness = drift?.freshness_days;
  return {
    path: file.path,
    branch: root.branch.trim(),
    requiredChecks: sortedUnique(checks),
    requiredApprovals: approvals,
    driftWorkflow: typeof drift?.workflow === "string" ? drift.workflow : null,
    freshnessDays: typeof freshness === "number" && freshness > 0 ? freshness : null
  };
}
function isCheckName(value) {
  return typeof value === "string" && value.trim() !== "";
}
function sortedUnique(values) {
  return [...new Set(values.map((value) => value.trim()))].sort(
    (left, right) => left.localeCompare(right)
  );
}
function evaluateMergeRules(input) {
  const { contracts, problems } = parseMergeRulesContracts(input.contractFiles);
  const unread = input.unread ?? [];
  const references2 = [...contracts.map(({ path }) => path)];
  if (input.records.length === 0) {
    const declared = contracts.length > 0 ? `${references2.join(", ")} declares the merge rules` : "No tracked merge-rules contract was found";
    return {
      status: "unknown",
      summary: withNotes(
        `${declared}, and no active platform record of the live rules was supplied`,
        [...problems, ...unread]
      ),
      references: references2
    };
  }
  const failures = [
    ...problems,
    ...contracts.flatMap((contract) => contractFailures(contract, input))
  ];
  if (unread.length > 0 && failures.length === 0) {
    return {
      status: "unknown",
      summary: withNotes("Not every merge-rules contract could be compared", unread),
      references: references2
    };
  }
  if (contracts.length === 0) {
    return {
      status: "not_met",
      summary: withNotes(
        "The live rules were recorded, but no tracked contract declares the rules they should match",
        problems
      ),
      references: references2
    };
  }
  return {
    status: failures.length === 0 ? "met" : "not_met",
    summary: failures.length === 0 ? `Live rules match ${references2.join(", ")}, and the scheduled drift check last succeeded inside its declared window` : withNotes("Declared and enforced merge rules are not shown to agree", failures),
    references: references2
  };
}
function contractFailures(contract, input) {
  const records = input.records.filter(({ branch }) => branch === contract.branch);
  if (records.length === 0) return [`no active record covers branch ${contract.branch}`];
  return [
    ...new Set(
      records.flatMap((record2) => [
        ...ruleDifferences(contract, record2),
        ...driftCheckFailures(contract, record2, input.now)
      ])
    )
  ];
}
function ruleDifferences(contract, record2) {
  const live = sortedUnique(record2.required_checks);
  const missing = contract.requiredChecks.filter((check) => !live.includes(check));
  const undeclared = live.filter((check) => !contract.requiredChecks.includes(check));
  return [
    ...missing.length > 0 ? [`declared but not required live: ${missing.join(", ")}`] : [],
    ...undeclared.length > 0 ? [`required live but not declared: ${undeclared.join(", ")}`] : [],
    ...contract.requiredApprovals === record2.required_approvals ? [] : [
      `${contract.requiredApprovals} approval(s) declared, ${record2.required_approvals} required live`
    ]
  ];
}
function driftCheckFailures(contract, { drift_check: drift }, now) {
  if (contract.freshnessDays === null) {
    return [`${contract.path} declares no drift check with a freshness window`];
  }
  if (!drift?.enabled) return ["the drift check is not enabled"];
  if (drift.last_success === null) return ["the drift check has never succeeded"];
  const age = now.getTime() - new Date(drift.last_success).getTime();
  if (age < 0) return ["the drift check has a last success dated in the future"];
  if (age <= contract.freshnessDays * dayMilliseconds) return [];
  return [
    `the drift check last succeeded ${Math.floor(age / dayMilliseconds)} day(s) ago, outside its ${contract.freshnessDays}-day window`
  ];
}

// src/toolservers.ts
var commandKeys = /* @__PURE__ */ new Set(["command", "args", "cmd"]);
var variableNameKeys = /* @__PURE__ */ new Set(["bearer_token_env_var", "env_http_headers", "env_vars"]);
var secretWords = /* @__PURE__ */ new Set([
  "apikey",
  "auth",
  "authorization",
  "credential",
  "credentials",
  "passwd",
  "password",
  "pat",
  "secret",
  "token"
]);
var keyQualifiers = /* @__PURE__ */ new Set(["access", "api", "auth", "encryption", "private", "secret"]);
var minSecretLength = 8;
var maxWrappers = 4;
function inspectToolServers(sources, launchers) {
  const report = { servers: 0, issues: [], problems: [] };
  for (const { path, text, definition } of sources) {
    const settings = parseSettings(text, definition.format);
    if (!settings) {
      report.problems.push(`${path} is not valid ${definition.format.toUpperCase()}`);
      continue;
    }
    const listed = settings[definition.servers_key];
    if (listed === void 0) continue;
    const servers = asRecord(listed);
    if (!servers) {
      report.problems.push(`${path} lists its servers in a form this check does not read`);
      continue;
    }
    for (const [name, value] of Object.entries(servers)) {
      const server = asRecord(value);
      const label = `${path} server "${name}"`;
      report.servers += 1;
      if (!server || !readableCommand(server)) {
        report.problems.push(`${label} is defined in a form this check does not read`);
      }
      if (!server) continue;
      const commands = launchedCommands(commandTokens(server), launchers);
      if (commands === null) report.problems.push(`${label} hides the command it runs`);
      const packages = (commands ?? []).flatMap(
        (command) => unpinnedPackage(command, launchers) ?? []
      );
      for (const unpinned of new Set(packages)) report.issues.push(`${label} runs ${unpinned}`);
      const secrets = [...inlineSecretKeys(server), ...scriptSecretKeys(commandTokens(server))];
      for (const key of new Set(secrets)) {
        report.issues.push(`${label} carries an inline secret in ${key}`);
      }
    }
  }
  return report;
}
function readableCommand(server) {
  const isText = (value) => typeof value === "string";
  const isTextList = (value) => Array.isArray(value) && value.every(isText);
  return [server.command, server.cmd].every(
    (command) => command === void 0 || isText(command) || isTextList(command)
  ) && (server.args === void 0 || isTextList(server.args));
}
function commandTokens(server) {
  const command = server.command ?? server.cmd;
  const parts = Array.isArray(command) ? command : [command];
  const args = Array.isArray(server.args) ? server.args : [];
  const tokens = [...parts, ...args].filter((part) => typeof part === "string");
  const [first = "", ...rest] = tokens;
  return /\s/.test(first.trim()) && rest.length === 0 ? first.trim().split(/\s+/) : tokens;
}
function unpinnedPackage(command, launchers) {
  const executable = executableName(command[0] ?? "");
  for (const launcher of launchers) {
    if (launcher.executable !== executable) continue;
    const start = 1 + launcher.subcommands.length;
    const subcommands = command.slice(1, start);
    if (subcommands.join(" ") !== launcher.subcommands.join(" ")) continue;
    const name = [executable, ...launcher.subcommands].join(" ");
    const packages = launchedPackages(command.slice(start), launcher);
    const unpinned = packages.find((spec) => !isPinned(spec, launcher.ecosystem));
    return unpinned === void 0 ? null : `an unpinned package through ${name}`;
  }
  return null;
}
function launchedCommands(tokens, launchers, depth = 0) {
  const isLauncher = (name) => launchers.some(({ executable: executable2 }) => executable2 === name);
  const executable = executableName(tokens[0] ?? "");
  if (isLauncher(executable)) return [tokens];
  if (depth === maxWrappers) return null;
  if (executable === "cmd" && /^\/c$/i.test(tokens[1] ?? "")) {
    return launchedCommands(tokens.slice(2), launchers, depth + 1);
  }
  const flag = tokens.findIndex((token) => /^-[a-z]*c$/.test(token));
  if (inlineShells.test(executable) && flag > 0) {
    const script = parseShell(tokens[flag + 1] ?? "");
    if (!script) return null;
    const commands = liveCommands(script).map(
      ({ words }) => launchedCommands(words, launchers, depth + 1)
    );
    return commands.every((command) => command !== null) ? commands.flat() : null;
  }
  const run = wrappedCommand(tokens, (name) => !isLauncher(name));
  if (run.stopped) return null;
  return run.index === 0 ? [tokens] : launchedCommands(tokens.slice(run.index), launchers, depth + 1);
}
function executableName(token) {
  const name = token.split(/[\\/]/).at(-1) ?? token;
  return name.toLowerCase().replace(/\.(?:cmd|exe)$/, "");
}
function launchedPackages(tokens, launcher) {
  const named = [];
  const extra = [];
  let positional = null;
  for (let index = 0; index < tokens.length && positional === null; index += 1) {
    const token = tokens[index] ?? "";
    const [option, inlineValue] = splitOption(token);
    if (token === "--") {
      positional = tokens[index + 1] ?? null;
    } else if (!token.startsWith("-")) {
      positional = token;
    } else if (launcher.package_options.includes(option)) {
      named.push(inlineValue ?? tokens[index + 1] ?? "");
      if (inlineValue === void 0) index += 1;
    } else if (launcher.extra_package_options.includes(option)) {
      extra.push(...(inlineValue ?? tokens[index + 1] ?? "").split(","));
      if (inlineValue === void 0) index += 1;
    } else if (launcher.options_with_values.includes(option) && inlineValue === void 0) {
      index += 1;
    }
  }
  if (named.length === 0 && positional !== null) named.push(positional);
  return [...named, ...extra];
}
function splitOption(token) {
  const equals = token.startsWith("-") ? token.indexOf("=") : -1;
  return equals < 0 ? [token, void 0] : [token.slice(0, equals), token.slice(equals + 1)];
}
function isPinned(spec, ecosystem) {
  const value = spec.trim();
  if (/^(?:\.{1,2}(?:[\\/]|$)|\/|~|file:)/.test(value)) return true;
  if (/^(?:git\+|github:|https?:|ssh:|git@)/i.test(value)) return /[@#][0-9a-f]{40}\b/i.test(value);
  switch (ecosystem) {
    case "npm":
      return /^(?:@[^/\s]+\/)?[^@\s]+@v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(value);
    case "python":
      return /^[\w.-]+(?:\[[\w,.\s-]*\])?(?:===?|@)\s*\d[-+.\w]*$/.test(value);
    case "container":
      return /@sha256:[0-9a-f]{64}$/i.test(value) || /:v?\d+\.\d+\.\d[\w.-]*$/.test(value);
  }
}
function inlineSecretKeys(server) {
  const keys = [];
  for (const [key, value] of Object.entries(server)) {
    if (variableNameKeys.has(key)) continue;
    if (commandKeys.has(key)) {
      keys.push(...argumentSecretKeys(key, commandTokens(server)));
    } else if (typeof value === "string") {
      if (isInlineSecret(key, value) || urlCarriesSecret(value)) keys.push(key);
    } else {
      keys.push(...nestedSecretKeys(key, asRecord(value) ?? {}));
    }
  }
  return keys;
}
function scriptSecretKeys(tokens) {
  const shell = tokens.findIndex((token) => inlineShells.test(executableName(token)));
  const flag = tokens.findIndex((token, index) => index > shell && /^-[a-z]*c$/.test(token));
  const script = shell < 0 || flag < 0 ? null : parseShell(tokens[flag + 1] ?? "");
  if (!script) return [];
  return liveCommands(script).flatMap(
    ({ assignments, words }) => argumentSecretKeys("args", [...assignments, ...words])
  );
}
function nestedSecretKeys(key, settings) {
  return Object.entries(settings).filter(
    ([name, entry]) => typeof entry === "string" && (isInlineSecret(name, entry) || urlCarriesSecret(entry))
  ).map(([name]) => `${key}.${name}`);
}
function argumentSecretKeys(key, tokens) {
  return tokens.flatMap((token, index) => {
    const [option, inlineValue] = splitOption(token);
    if (token.startsWith("-")) {
      const value = inlineValue ?? tokens[index + 1] ?? "";
      const literal = inlineValue !== void 0 || !value.startsWith("-");
      return literal && isInlineSecret(option, value) ? [option] : [];
    }
    const assignment = /^([A-Za-z_]\w*)=(.+)$/.exec(token);
    if (assignment && isInlineSecret(assignment[1] ?? "", assignment[2] ?? "")) {
      return [assignment[1] ?? key];
    }
    return urlCarriesSecret(token) || isLiteral(token) && hasCredentialPrefix(token) ? [key] : [];
  });
}
function hasCredentialPrefix(value) {
  return looksLikeCredential(value.slice(0, 20)) && !value.includes("/");
}
function isInlineSecret(key, value) {
  if (!isLiteral(value)) return false;
  const secret = value.replace(/^(?:basic|bearer|token)\s+/i, "");
  if (secret.length < minSecretLength) return false;
  return namesSecret(key) || hasCredentialPrefix(secret);
}
function namesSecret(key) {
  const words = key.replace(/([a-z\d])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z\d]+/).filter(Boolean);
  const last = words.at(-1) ?? "";
  if (secretWords.has(last)) return true;
  return last === "key" && keyQualifiers.has(words.at(-2) ?? "");
}
var placeholder = /^(?:your|my|insert|replace|change)(?:(?:[-_ ][a-z]+)+|(?:api|auth|here|it|key|me|password|secret|token|this|value|with)+)$/i;
function isLiteral(value) {
  const text = value.trim();
  if (text === "") return false;
  if (/\$\{?\w|\{\{|\{(?:env|file|input):|%\w+%|<[^<>]+>|\$\(|op:\/\//i.test(text)) return false;
  return !/^(?:x+|\*+|\.{3})$/i.test(text) && !placeholder.test(text);
}
function urlCarriesSecret(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const password = decodeSafely(url.password);
  if (password.length >= minSecretLength && isLiteral(password)) return true;
  return [...url.searchParams].some(([name, entry]) => isInlineSecret(name, entry));
}
function decodeSafely(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// src/findings.ts
function unreadNote({ path, bytes }) {
  if (bytes === null) return `${path} could not be read, so it was not checked`;
  return `${path} (${bytes} bytes) is past the scanner's reading limits, so it was not checked`;
}
var detailLimit = 20;
async function evaluateFindings(rules, read, mergeRules) {
  return Promise.all(
    rules.map(async (rule) => findingResult(rule, await observe(rule, read, mergeRules)))
  );
}
function findingResult(rule, observation) {
  const { id, title, risk, remediation } = rule;
  const issues = [...new Set(observation.issues)];
  const base = { id, title, risk, remediation };
  if (issues.length > 0) {
    const hidden = issues.length - detailLimit;
    return {
      ...base,
      status: "present",
      summary: `${issues.length} occurrence(s)`,
      details: [
        ...issues.slice(0, detailLimit),
        ...hidden > 0 ? [`and ${hidden} more occurrence(s)`] : []
      ],
      references: [...new Set(observation.references)].sort(
        (left, right) => left.localeCompare(right)
      )
    };
  }
  const unresolved = observation.problems.length > 0;
  return {
    ...base,
    status: unresolved ? "unknown" : "absent",
    summary: unresolved ? "The scanner could not tell" : observation.clear,
    details: observation.problems.slice(0, detailLimit),
    references: []
  };
}
async function observe(rule, read, mergeRules) {
  switch (rule.type) {
    case "draft_skipped_check":
      return observeDraftSkips(rule, read, mergeRules);
    case "guidance_load_limit":
      return observeGuidanceLimits(rule, read);
    case "guidance_pointer":
      return observeGuidancePointers(rule, read);
    case "tool_server_definitions":
      return observeToolServers(rule, read);
  }
}
async function observeDraftSkips(rule, read, mergeRules) {
  const [declarations2, workflows] = await Promise.all([
    read.matching(rule.declarations),
    read.matching(rule.ci_files)
  ]);
  const { contracts, problems } = parseMergeRulesContracts(declarations2.files);
  const declared = contracts.flatMap(({ requiredChecks }) => requiredChecks);
  const recorded = mergeRules.flatMap(({ required_checks: checks }) => checks);
  const required = [.../* @__PURE__ */ new Set([...declared, ...recorded])];
  const report = draftSkippedChecks(workflows.files, required);
  const undecided = required.length === 0 && report.others.length > 0 ? [
    `No required checks are declared or recorded, so these jobs could not be judged: ${report.others.join("; ")}`
  ] : [];
  return {
    issues: report.issues,
    references: report.references,
    problems: [
      ...report.problems,
      ...problems,
      ...undecided,
      ...[...declarations2.unread, ...workflows.unread].map(unreadNote)
    ],
    clear: "No workflow job known to produce a required check skips draft pull requests"
  };
}
async function observeGuidanceLimits(rule, read) {
  const names = rule.guidance_limits.flatMap(({ file_names: fileNames }) => fileNames);
  const settingPaths = rule.guidance_limits.flatMap(
    ({ limit_setting: setting }) => setting ? [setting.path] : []
  );
  const [guidance, settings] = await Promise.all([
    readGuidance(read, names),
    read.exactly(settingPaths)
  ]);
  const tooLarge = guidance.unread.flatMap(
    ({ path, bytes }) => bytes === null ? [] : [{ path, bytes, text: "" }]
  );
  const failed = guidance.unread.filter(({ bytes }) => bytes === null);
  const observation = guidanceOverLimit(
    rule.guidance_limits,
    [...guidance.files, ...tooLarge],
    new Map(settings.files.map(({ path, text }) => [path, text]))
  );
  return {
    ...observation,
    problems: [...observation.problems, ...[...settings.unread, ...failed].map(unreadNote)],
    clear: "No always-loaded guidance exceeds a load limit declared by an adapter"
  };
}
async function observeGuidancePointers(rule, read) {
  const names = [
    ...rule.canonical_guidance,
    ...rule.guidance_entries.flatMap(({ entry_files: entryFiles }) => entryFiles)
  ];
  const guidance = await readGuidance(read, names);
  const files = new Map(guidance.files.map((file) => [file.path, file]));
  const problems = guidance.unread.map(unreadNote);
  const depth = Math.max(...rule.guidance_entries.map((entry) => entry.max_import_depth));
  let latest = [...files.values()];
  for (let hop = 0; hop < depth && latest.length > 0; hop += 1) {
    const targets = new Set(latest.flatMap(importedFilePaths).filter((path) => !files.has(path)));
    const imported = await read.exactly([...targets]);
    problems.push(...imported.unread.map(unreadNote));
    latest = guidanceFiles(imported.files);
    for (const file of latest) files.set(file.path, file);
  }
  const observation = proseOnlyPointers(rule.guidance_entries, rule.canonical_guidance, [
    ...files.values()
  ]);
  return {
    ...observation,
    problems: [...observation.problems, ...problems],
    clear: "No harness entry file names canonical guidance without importing it"
  };
}
async function readGuidance(read, names) {
  const { files, unread } = await read.matching(names.map((name) => `**/${name}`));
  return { files: guidanceFiles(files), unread };
}
function guidanceFiles(files) {
  return files.map(({ path, text }) => ({ path, text, bytes: Buffer.byteLength(text) }));
}
async function observeToolServers(rule, read) {
  const sources = [];
  const problems = [];
  for (const definition of rule.tool_server_files) {
    const { files, unread } = await read.matching([definition.pattern]);
    sources.push(...files.map(({ path, text }) => ({ path, text, definition })));
    problems.push(...unread.map(unreadNote));
  }
  const report = inspectToolServers(sources, rule.package_launchers);
  return {
    issues: report.issues,
    references: report.issues.length > 0 ? sources.map(({ path }) => path) : [],
    problems: [...report.problems, ...problems],
    clear: `${report.servers} tracked tool-server definition(s), none with an unpinned package or an inline secret`
  };
}

// src/harness.ts
import { parse as parse4 } from "yaml";

// src/decisions.ts
var silentCommands = /* @__PURE__ */ new Set([
  "",
  ":",
  "[",
  "[[",
  "cd",
  "declare",
  "exit",
  "export",
  "false",
  "local",
  "readonly",
  "set",
  "test",
  "true"
]);
var quietCommands = /* @__PURE__ */ new Set([
  ...silentCommands,
  "break",
  "chmod",
  "continue",
  "cp",
  "kill",
  "let",
  "ln",
  "mapfile",
  "mkdir",
  "mv",
  "read",
  "readarray",
  "return",
  "rm",
  "rmdir",
  "shift",
  "shopt",
  "sleep",
  "touch",
  "trap",
  "typeset",
  "umask",
  "unset",
  "wait"
]);
var computed = /[$`]/u;
var variableReference = /\$(?:\{(\w+)\}|(\w+))/gu;
var maxCombinations = 16;
function decisionOutput(commands, decision, event) {
  const outputs = commands.map((command, position) => {
    const target = outputTarget(command);
    if (silentCommands.has(command.words[0] ?? "") || !["stdout", "pipe"].includes(target)) {
      return "absent";
    }
    const results = new Set(
      expandedCommands(commands, position).map(
        (expanded) => printedDecision(expanded, decision, event)
      )
    );
    if (results.size === 1 && results.has("absent")) return "absent";
    const certain = results.size === 1 && results.has("printed") && target === "stdout";
    return certain && !printsMore(commands, position) ? "printed" : "unclear";
  });
  if (outputs.includes("printed")) return "printed";
  return outputs.includes("unclear") ? "unclear" : "absent";
}
function printsMore(commands, position) {
  const { blocks } = commands[position] ?? { blocks: [] };
  return commands.some((other, index) => {
    if (outputTarget(other) !== "stdout" || printsNothing(other)) return false;
    if (index < position) return relation(commands, index, position) === "certain";
    const sameBlock = other.blocks.length === blocks.length && other.blocks.every(({ id }, level) => id === blocks[level]?.id);
    return index > position && sameBlock && runsUnconditionally(other);
  });
}
function printsNothing(command) {
  const [name = "", ...rest] = command.words;
  if (quietCommands.has(name) || name.startsWith("[[") || name.startsWith("((")) return true;
  if (/^(?:[efz]?grep|rg)$/u.test(name) && rest.some((word) => /^-\w*q|^--quiet$/u.test(word))) {
    return true;
  }
  if (name === "git" && rest.includes("--quiet")) return true;
  return printedText(command)?.trim() === "";
}
function printedDecision(command, { path, value, event_path: eventPath }, event) {
  const text = printedText(command);
  const said = text ?? [...command.words, ...command.hereDocuments].join(" ");
  const field = path.split(".").at(-1) ?? path;
  const mention = String.raw`\b${field}\\?"?\s*:\s*\\?"?(?:${value}\b|[^",}]*[$\x60])`;
  if (!new RegExp(mention, "u").test(said)) return "absent";
  const object = parsedObject(command.words[0] === "jq" ? jqObject(command.words) : text);
  if (!object) return "unclear";
  const checks = [matches(object, path, value)];
  if (eventPath !== void 0) checks.push(matches(object, eventPath, event));
  if (checks.includes("absent")) return "absent";
  return checks.includes("unclear") ? "unclear" : "printed";
}
function matches(object, path, wanted) {
  let value = object;
  for (const key of path.split(".")) {
    const record2 = asRecord(value);
    value = record2 && Object.hasOwn(record2, key) ? record2[key] : void 0;
  }
  if (value === wanted) return "printed";
  return typeof value === "string" && computed.test(value) ? "unclear" : "absent";
}
function parsedObject(text) {
  if (text === null) return null;
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}
var jqFlags = /^(?:-[acnrjS]+|--(?:ascii|compact|raw)-output|--null-input|--sort-keys|--tab)$/u;
var jqValueOptions = /* @__PURE__ */ new Map([
  ["--arg", 2],
  ["--argjson", 2],
  ["--indent", 1],
  ["--rawfile", 2],
  ["--slurpfile", 2]
]);
function jqObject(words) {
  const variables = /* @__PURE__ */ new Map();
  let withoutInput = false;
  let position = 1;
  while (words[position]?.startsWith("-")) {
    const option = words[position] ?? "";
    const values = jqValueOptions.get(option);
    if (values === void 0 && !jqFlags.test(option)) return null;
    withoutInput ||= option === "--null-input" || /^-\w*n/u.test(option);
    if (option === "--arg") variables.set(words[position + 1] ?? "", words[position + 2] ?? "");
    position += 1 + (values ?? 0);
  }
  if (!withoutInput) return null;
  const token = /"(?:[^"\\]|\\[\s\S])*"|\$(\w+)|([A-Za-z_]\w*)(?=\s*:)/gu;
  return (words[position] ?? "").replace(token, (part, variable, key) => {
    if (key !== void 0) return JSON.stringify(key);
    if (variable === void 0) return part;
    const value = variables.get(variable);
    return value === void 0 ? part : JSON.stringify(value);
  });
}
function expandedCommands(commands, position) {
  const command = commands[position];
  if (!command) return [];
  const values = valuesBefore(commands, position);
  const { words, hereDocuments } = command.templates;
  return combinations([...words, ...hereDocuments].join("\n"), values).map((known) => ({
    ...command,
    words: words.map((word) => plainText(expandVariables(word, known))),
    hereDocuments: hereDocuments.map((body) => plainText(expandVariables(body, known)))
  }));
}
function valuesBefore(commands, position) {
  const values = /* @__PURE__ */ new Map();
  commands.slice(0, position).forEach((command, index) => {
    const relationToOutput = relation(commands, index, position);
    if (relationToOutput === "none") return;
    for (const { name, value, append } of variableChanges(command)) {
      const before = values.get(name) ?? [""];
      const own = value ?? `$${name}`;
      const added = combinations(own, values).map((known) => expandVariables(own, known));
      const after = append ? before.flatMap((start) => added.map((end) => start + end)) : added;
      const possible = new Set(relationToOutput === "certain" ? after : [...before, ...after]);
      values.set(name, limited([...possible], `$${name}`));
    }
  });
  return values;
}
function combinations(text, values) {
  const names = [...text.matchAll(variableReference)].map(
    ([, braced, plain]) => braced ?? plain ?? ""
  );
  let known = [/* @__PURE__ */ new Map()];
  for (const name of new Set(names)) {
    const possible = values.get(name);
    if (!possible) continue;
    const next = known.flatMap(
      (earlier) => possible.map((value) => new Map([...earlier, [name, value]]))
    );
    known = limited(next, /* @__PURE__ */ new Map());
  }
  return known;
}
function limited(entries, rest) {
  return entries.length > maxCombinations ? [...entries.slice(0, maxCombinations), rest] : entries;
}
function relation(commands, position, later) {
  const command = commands[position];
  const target = commands[later]?.blocks ?? [];
  if (!command) return "none";
  const { blocks } = command;
  let level = 0;
  while (blocks[level] && blocks[level]?.id === target[level]?.id) level += 1;
  const apart = blocks.slice(level);
  if (apart[0] && apart[0].choice === target[level]?.choice) return "none";
  if (apart.some(({ kind }) => kind === "subshell")) return "none";
  const inList = listStart(commands, later) <= position && commands.slice(position, later).every(({ after }) => after === "&&");
  const runs = runsUnconditionally(command) || inList;
  return runs && apart.every(({ kind }) => kind === "function") ? "certain" : "possible";
}

// src/harness.ts
var describedPreflights = 4;
function parseHarnessHooks(harnesses, hookFiles) {
  const hooks = [];
  const problems = [];
  for (const harness of harnesses) {
    const paths = new Set(harness.hook_files.map(({ path }) => path));
    for (const file of hookFiles.filter(({ path }) => paths.has(path))) {
      const parsed = parseHooksJson(harness, file);
      hooks.push(...parsed.hooks);
      if (parsed.problem) problems.push({ harness: harness.id, text: parsed.problem });
    }
  }
  return { hooks, problems };
}
function parseHooksJson(harness, file) {
  const unsupported = (detail) => ({
    hooks: [],
    problem: `${file.path} has ${detail}, so its ${harness.name} hooks were not read`
  });
  let document;
  try {
    document = JSON.parse(file.text);
  } catch {
    return unsupported("invalid JSON");
  }
  const root = asRecord(document);
  if (!root) return unsupported("a top level that is not an object");
  if (root.hooks === void 0) return { hooks: [], problem: null };
  const events = asRecord(root.hooks);
  if (!events) return unsupported("a hooks value that is not an object");
  const hooks = [];
  for (const [event, groups] of Object.entries(events)) {
    const parsed = parseEventGroups(harness, file.path, event, groups);
    if (parsed === null) return unsupported(`an unsupported ${event} hook shape`);
    hooks.push(...parsed);
  }
  return { hooks, problem: null };
}
function parseEventGroups(harness, file, event, groups) {
  if (!Array.isArray(groups)) return null;
  const hooks = [];
  for (const groupValue of groups) {
    const group = asRecord(groupValue);
    if (!group || !Array.isArray(group.hooks)) return null;
    if (group.matcher !== void 0 && typeof group.matcher !== "string") return null;
    const commands = handlerCommands(group.hooks);
    if (commands === null) return null;
    const matcher = typeof group.matcher === "string" ? group.matcher : null;
    hooks.push(...commands.map((command) => ({ harness, file, event, matcher, command })));
  }
  return hooks;
}
function handlerCommands(handlers) {
  const commands = [];
  for (const handlerValue of handlers) {
    const handler = asRecord(handlerValue);
    if (!handler || typeof handler.type !== "string") return null;
    if (handler.type !== "command") continue;
    if (typeof handler.command !== "string") return null;
    commands.push(handler.command);
  }
  return commands;
}
function unsupportedHookSyntax(harnesses, files) {
  return harnesses.flatMap(
    (harness) => harness.unsupported_hook_files.flatMap(({ path, pattern, reason }) => {
      const file = files.find((candidate) => candidate.path === path);
      if (!file || !new RegExp(pattern, "mu").test(file.text)) return [];
      return [{ harness: harness.id, text: `${path}: ${reason}` }];
    })
  );
}
function hookCommandScript(harness, command) {
  const trimmed = command.trim();
  if (/\|\||&&|[;|&\n`<>]|\$\(/.test(trimmed)) {
    return {
      reason: /\|\|/.test(trimmed) ? "replaces or discards the script exit status" : "is compound or redirects output, so the script exit status may not reach the harness"
    };
  }
  const tokens = shellWords(stripProjectDirPrefix(trimmed, harness.project_dir_variables));
  if (!tokens) return { reason: "has quoting the scanner does not parse" };
  if (tokens.some((token) => token.includes("$"))) {
    return { reason: "uses a variable the scanner cannot resolve" };
  }
  const interpreter = /^(?:\/(?:usr\/)?bin\/)?(?:ba)?sh$/.test(tokens[0] ?? "");
  const otherInterpreter = /^(?:python3?|node|tsx|ruby|perl|pwsh|deno|bun)$/.test(tokens[0] ?? "");
  if (otherInterpreter) {
    const script2 = (tokens[1] ?? "").replace(/^\.\//, "");
    return isRepositoryRelativePath(script2) && !script2.startsWith("-") ? { script: script2, shell: false, args: tokens.slice(2) } : { reason: "does not name a script file" };
  }
  const path = interpreter ? tokens[1] : tokens[0];
  if (!path || path.startsWith("-")) return { reason: "does not name a script file" };
  const script = path.replace(/^\.\//, "");
  if (!isRepositoryRelativePath(script) || !interpreter && !path.includes("/")) {
    return { reason: "does not run a repository-relative script" };
  }
  const args = tokens.slice(interpreter ? 2 : 1);
  return { script, shell: interpreter || /\.(?:ba)?sh$/i.test(script), args };
}
function stripProjectDirPrefix(command, variables) {
  let result2 = command;
  for (const variable of variables) {
    const prefix = new RegExp(String.raw`^"?\$(?:\{${variable}\}|${variable}\b)"?/`, "u");
    result2 = result2.split(/\s+/).map((token) => token.replace(/^"(.*)"$/u, "$1").replace(prefix, "")).join(" ");
  }
  return result2;
}
function shellWords(command) {
  const words = [];
  for (const raw of command.split(/\s+/).filter(Boolean)) {
    const quoted = /^(['"])(.*)\1$/u.exec(raw);
    const word = quoted ? quoted[2] ?? "" : raw;
    if (/['"]/.test(word)) return null;
    words.push(word);
  }
  return words;
}
function isRepositoryRelativePath(path) {
  if (path.length === 0 || path.startsWith("/") || path.startsWith("~")) return false;
  return !path.split(/[\\/]+/).some((segment) => segment === ".." || segment === "");
}
function eventContract(hook) {
  const contract = hook.harness.blocking_events.find(({ event }) => event === hook.event);
  if (!contract) return null;
  if (contract.matcher_must_cover_all && !matcherCoversAll(hook.matcher)) return null;
  return contract;
}
function matcherCoversAll(matcher) {
  return matcher === null || ["", "*", ".*"].includes(matcher.trim());
}
function shellScriptBlocking(harness, contract, text) {
  const script = parseShell(text);
  if (!script) return { unread: "has shell syntax this check does not read" };
  const commands = reachedCommands(inlinedCommands(script));
  const exits = shellExits(commands);
  const code = harness.blocking_exit_code;
  if (exits.some(({ code: exitCode }) => exitCode === null)) {
    return { unread: "exits with a computed status the scanner cannot read" };
  }
  const nonBlocking = exits.find(({ code: exitCode }) => exitCode !== 0 && exitCode !== code);
  if (nonBlocking) {
    return {
      reason: `exits ${nonBlocking.code}, which ${harness.name} treats as a non-blocking error on ${contract.event}`
    };
  }
  const blockingExits = exits.filter(({ code: exitCode }) => exitCode === code);
  if (blockingExits.length === 0) return decisionBlocking(harness, contract, commands);
  if (harness.exit_requires_stderr_reason) {
    const reasons = blockingExits.map((exit) => reasonBefore(commands, exit));
    if (reasons.includes("missing")) {
      return {
        reason: `exits ${code} without writing a reason to stderr, which ${harness.name} does not block on`
      };
    }
    if (reasons.includes("unclear")) {
      return {
        unread: `exits ${code} after a command that may or may not write the reason to stderr that ${harness.name} needs`
      };
    }
  }
  return { method: `exit ${code}${harness.exit_requires_stderr_reason ? " with a reason" : ""}` };
}
function reachedCommands(commands) {
  const last = commands.findIndex(
    ({ words }, position) => words.length === 1 && words[0] === "false" && commandFailsStep(commands, position, false)
  );
  return last < 0 ? commands : commands.slice(0, last + 1);
}
function decisionBlocking(harness, contract, commands) {
  const outputs = contract.json_decisions.map((decision) => ({
    decision: `structured "${decision.path}": "${decision.value}" output`,
    output: decisionOutput(commands, decision, contract.event)
  }));
  const printed = outputs.find(({ output }) => output === "printed");
  if (printed) return { method: `a ${printed.decision}` };
  const unclear = outputs.find(({ output }) => output === "unclear");
  if (unclear) {
    return { unread: `may print a ${unclear.decision} in a form this check does not follow` };
  }
  const code = harness.blocking_exit_code;
  const alternatives = contract.json_decisions.length > 0 ? " or a structured decision" : "";
  return {
    reason: `has no failure path that ${harness.name} blocks on (exit ${code}${alternatives})`
  };
}
function shellExits(commands) {
  return commands.flatMap((command, position) => {
    const [name, status] = command.words;
    const inProcess = command.before !== "|" && command.after !== "|" && command.after !== "&" && command.blocks.every(({ kind }) => kind !== "subshell");
    if (name !== "exit" || !inProcess) return [];
    const code = status !== void 0 && /^\d+$/u.test(status) ? Number(status) : null;
    return [{ command, position, code }];
  });
}
function reasonBefore(commands, { command, position }) {
  const conditional = !runsUnconditionally(command);
  const from = conditional ? listStart(commands, position) : 0;
  const reasons = commands.slice(from, position).filter((candidate) => {
    if (outputTarget(candidate) !== "stderr") return false;
    if (conditional) return candidate.after === "&&";
    return runsUnconditionally(candidate) && sharesPath(candidate, command);
  }).map(writtenReason);
  if (reasons.includes("written")) return "written";
  return reasons.includes("unclear") ? "unclear" : "missing";
}
function writtenReason(command) {
  if (silentCommands.has(command.words[0] ?? "")) return "missing";
  const text = printedText(command);
  if (text === null) return "unclear";
  return text.trim() === "" ? "missing" : "written";
}
function sharesPath(first, second) {
  if (!first.blocks.every(({ id }, level) => second.blocks[level]?.id === id)) return false;
  const inFunction = first.blocks.some(({ kind }) => kind === "function");
  return inFunction || first.blocks.length === second.blocks.length;
}
function entryPathGaps(providers, harnesses, wired) {
  const results = providers.flatMap(
    (provider) => provider.files.map((file) => {
      if (provider.id === "github-actions") {
        return githubEntryPathGaps(file, harnesses, wired);
      }
      const problem = `${file.path} starts an agent through a CI provider this check does not parse`;
      const starts = lineLaunches(file.text, harnesses).length > 0;
      return { gaps: [], problems: starts ? [problem] : [] };
    })
  );
  return {
    gaps: results.flatMap(({ gaps }) => gaps),
    problems: results.flatMap(({ problems }) => problems)
  };
}
function githubEntryPathGaps(file, harnesses, wired) {
  let document;
  try {
    document = parse4(file.text, { maxAliasCount: 50 });
  } catch {
    return { gaps: [], problems: [`${file.path} is not valid YAML`] };
  }
  const result2 = { gaps: [], problems: [] };
  const workflow = asRecord(document) ?? {};
  const invalid = invalidWorkflowPart(workflow);
  for (const [jobId, jobValue] of Object.entries(asRecord(workflow.jobs) ?? {})) {
    const job = asRecord(jobValue) ?? {};
    const steps = Array.isArray(job.steps) ? job.steps.map((step) => asRecord(step) ?? {}) : [];
    const preflights = [];
    steps.forEach((step, index) => {
      const launched = new Set(stepLaunches(step, harnesses).map(({ harness }) => harness));
      if (launched.size > 0 && invalid) {
        result2.problems.push(`${file.path} starts an agent but cannot run: ${invalid}`);
      } else {
        const label = typeof step.name === "string" ? `step "${step.name.trim()}"` : `step ${index + 1}`;
        const where = `${file.path} job ${jobId}, ${label}`;
        for (const harness of launched) {
          judgeEntryStep(where, harness, step, ownPreflights(harness, preflights, wired), result2);
        }
      }
      preflights.push(...githubStepPreflights(step, job, workflow, harnesses, wired));
    });
  }
  return result2;
}
function ownPreflights({ id }, preflights, wired) {
  const hasOwn = wired.some(({ hook }) => hook.harness.id === id);
  return hasOwn ? preflights.filter(({ harness }) => harness === id) : preflights;
}
function judgeEntryStep(where, { name: harness }, step, preflights, result2) {
  const [first] = preflights;
  if (!first) {
    result2.gaps.push(`${where} starts ${harness} without running its preflight first`);
    return;
  }
  const same = preflights.filter(({ doubt }) => doubt === null);
  if (same.length === 0) {
    result2.problems.push(`${where} starts ${harness} after the preflight ran ${first.doubt}`);
    return;
  }
  const afterFailure = same.map((preflight) => conditionAfterFailure(step.if, preflight.step));
  if (afterFailure.includes("skipped")) return;
  if (afterFailure.includes("unknown")) {
    result2.problems.push(
      `${where} starts ${harness} under a condition this check cannot evaluate for a failed preflight`
    );
  } else {
    result2.gaps.push(`${where} starts ${harness} even when the preflight fails`);
  }
}
function conditionAfterFailure(condition, failed) {
  const step = typeof failed.id === "string" ? `steps.${failed.id.toLowerCase()}` : null;
  const results = new Set(step ? [`${step}.outcome`, `${step}.conclusion`] : []);
  return evaluateCondition(condition, {
    outcome: "failure",
    value: (path) => results.has(path) ? "failure" : void 0
  });
}
function githubStepPreflights(step, job, workflow, harnesses, wired) {
  if (step.if !== void 0) return [];
  if (step["continue-on-error"] !== void 0 && step["continue-on-error"] !== false) return [];
  const run = githubStepRun(step, job, workflow);
  if (!run?.script || !run.atRoot) return [];
  const commands = inlinedCommands(run.script);
  return commands.flatMap((command, position) => {
    const matches3 = harnesses.flatMap((harness) => {
      const resolution = hookCommandScript(harness, command.text.replaceAll("\\\n", " "));
      if (!("script" in resolution)) return [];
      const { script, args } = resolution;
      return wired.filter((preflight) => preflight.script === script).map((preflight) => ({
        id: preflight.hook.harness.id,
        sameArguments: preflight.args.join("\n") === args.join("\n")
      }));
    });
    if (matches3.length === 0 || !commandFailsStep(commands, position, run.failFast)) return [];
    const moved = leftDirectory(commands, position);
    return matches3.map(({ id, sameArguments }) => {
      const doubt = sameArguments ? null : "with other arguments than in the hook";
      return { step, harness: id, doubt: moved ? "from another directory" : doubt };
    });
  });
}
function sessionConfirms(session, wired) {
  return session.project_settings_trusted && wired.some(
    ({ hook }) => (session.harness === void 0 || session.harness === hook.harness.id) && session.effective_hooks.some(
      ({ event, command }) => event === hook.event && normalizedCommand(command) === normalizedCommand(hook.command)
    )
  );
}
function normalizedCommand(command) {
  return command.trim().replace(/\s+/g, " ");
}
function wirePreflights(hooks, scripts, unread) {
  const wired = [];
  const notes = [];
  const unsupported = [];
  for (const hook of hooks) {
    const resolution = hookCommandScript(hook.harness, hook.command);
    if (!("script" in resolution)) continue;
    const where = `${hook.event} hook in ${hook.file} runs ${resolution.script}`;
    const contract = eventContract(hook);
    if (!contract) {
      notes.push(`${where}, but ${hook.harness.name} cannot block work on that hook`);
      continue;
    }
    const text = scripts.get(resolution.script);
    if (unread.has(resolution.script)) {
      unsupported.push({
        harness: hook.harness.id,
        text: `${where}, which is too large or cannot be read`
      });
      continue;
    }
    if (text === void 0) {
      notes.push(`${where}, which is not a tracked file`);
      continue;
    }
    if (!resolution.shell) {
      unsupported.push({
        harness: hook.harness.id,
        text: `${where}, a script language this check does not analyse`
      });
      continue;
    }
    const blocking = shellScriptBlocking(hook.harness, contract, text);
    if ("unread" in blocking) {
      unsupported.push({ harness: hook.harness.id, text: `${where}, which ${blocking.unread}` });
      continue;
    }
    if ("reason" in blocking) {
      notes.push(`${where}, which ${blocking.reason}`);
      continue;
    }
    const { script, args } = resolution;
    wired.push({ hook, script, args, method: blocking.method });
  }
  return { wired, notes, unsupported };
}
function neutralisedHookNotes(hooks) {
  return hooks.flatMap((hook) => {
    const resolution = hookCommandScript(hook.harness, hook.command);
    if ("script" in resolution || !/\.(?:ba)?sh\b|scripts?\//u.test(hook.command)) return [];
    return [`${hook.event} hook in ${hook.file} ${resolution.reason}`];
  });
}
function unreadHookFiles({ harnesses, unread }) {
  return harnesses.flatMap(
    ({ id, hook_files: files, unsupported_hook_files: unsupported }) => [...files, ...unsupported].filter(({ path }) => unread?.has(path)).map(({ path }) => ({ harness: id, text: `${path} is too large or cannot be read` }))
  );
}
function evaluateHarnessPreflight(input) {
  const parsed = parseHarnessHooks(input.harnesses, input.hookFiles);
  const { wired, notes, unsupported } = wirePreflights(
    parsed.hooks,
    input.scripts,
    input.unread ?? /* @__PURE__ */ new Set()
  );
  const unreadSettings = [
    ...parsed.problems,
    ...unreadHookFiles(input),
    ...unsupportedHookSyntax(input.harnesses, input.unsupportedFiles)
  ];
  const problems = [...unreadSettings, ...unsupported];
  const references2 = [
    .../* @__PURE__ */ new Set([...input.hookFiles.map(({ path }) => path), ...wired.map(({ script }) => script)])
  ];
  if (wired.length === 0) {
    return {
      status: problems.length > 0 ? "unknown" : "not_met",
      summary: withNotes(
        "No agent-harness hook runs a tracked preflight that can block work before it starts",
        [...problems.map(({ text }) => text), ...neutralisedHookNotes(parsed.hooks), ...notes]
      ),
      references: references2
    };
  }
  const wiredSummary = describeWired(wired);
  const entry = entryPathGaps(input.providers, input.harnesses, wired);
  entry.problems.push(...input.unreadEntryPaths ?? []);
  if (entry.gaps.length > 0 || entry.problems.length > 0) {
    return {
      status: entry.gaps.length > 0 ? "not_met" : "unknown",
      summary: withNotes(`${wiredSummary}, but not every entry path runs it`, [
        ...entry.gaps,
        ...entry.problems
      ]),
      references: [...references2, ...entry.gaps.map((gap) => gap.split(" job ")[0] ?? gap)],
      enforcement: "harness-enforced"
    };
  }
  const unjudged = [
    ...unreadSettings,
    ...unsupported.filter(({ harness }) => !wired.some(({ hook }) => hook.harness.id === harness))
  ].map(({ text }) => text);
  return sessionResult(wired, wiredSummary, references2, unjudged, input);
}
function sessionResult(wired, wiredSummary, references2, unjudged, input) {
  const sessions = input.sessions.filter(
    ({ expires_at: expiresAt }) => new Date(expiresAt) >= input.now
  );
  const failing = sessions.filter((session) => !sessionConfirms(session, wired));
  if (failing.length > 0) {
    const paths = [...new Set(failing.map(({ entry_path: path }) => path))].join(", ");
    return {
      status: "not_met",
      summary: `${wiredSummary}, but the agent-collected session evidence for ${paths} shows it was not trusted or did not run`,
      references: references2,
      enforcement: "harness-enforced"
    };
  }
  if (unjudged.length > 0) {
    return {
      status: "unknown",
      summary: withNotes(`${wiredSummary}, but not all tracked hooks could be read`, unjudged),
      references: references2,
      enforcement: "harness-enforced"
    };
  }
  if (sessions.length > 0) {
    const confirmed = sessions.map(({ entry_path: path, expires_at: expires }) => `${path}, expires ${expires}`).join("; ");
    return {
      status: "met",
      summary: `${wiredSummary}; agent-collected session evidence (${confirmed}) confirms the hook was trusted and ran. Harness-enforced: counts for session-level outcomes only, never as merge-gate or platform enforcement`,
      references: references2,
      enforcement: "harness-enforced",
      confirmed_by: "agent-collected"
    };
  }
  return {
    status: "unknown",
    summary: `${wiredSummary}. This is a declared default: committed project hooks take effect only after a local trust step, so it does not score until unexpired agent-collected session evidence confirms the effective hooks`,
    references: references2,
    enforcement: "harness-enforced"
  };
}
function describeWired(wired) {
  const shown = wired.slice(0, describedPreflights).map(
    ({ hook, script, method }) => `${hook.harness.name} runs ${script} on ${hook.event} (${hook.file}) and blocks on ${method}`
  );
  return shown.join("; ");
}

// src/ownership.ts
import { basename } from "path";
var namedOwnerRolePattern = /^(.{2,80})\s+(?:team|owners?|reviewers?|maintainers?)$/i;
var ownerRoleAssignmentPattern = /^(?:owner|reviewer|maintainer|team)\s*[:=-]\s*(.{2,80})$/i;
var repositoryWideOwnershipTargets = /* @__PURE__ */ new Set([
  "all files",
  "default",
  "entire repository",
  "global",
  "repo",
  "repository",
  "root"
]);
var namedOwnershipTargetPrefixes = /* @__PURE__ */ new Set(["area", "component", "module", "path", "scope"]);
var placeholderOwnerValues = /* @__PURE__ */ new Set([
  "tbd",
  "to be assigned",
  "to be determined",
  "not assigned",
  "unassigned",
  "n/a",
  "na",
  "not applicable",
  "none",
  "no owner",
  "no owners",
  "no designated owner",
  "no designated owners",
  "without owner",
  "without owners",
  "without a owner",
  "without an owner",
  "without a owners",
  "without an owners",
  "nobody",
  "unknown",
  "pending",
  "vacant"
]);
var maintainerListNames = /* @__PURE__ */ new Set(["owners", "owners.md", "maintainers", "maintainers.md"]);
var genericOwnerNames = /* @__PURE__ */ new Set([
  "handle",
  "org",
  "org-name",
  "organisation",
  "organization",
  "orgname",
  "owner",
  "team",
  "team-name",
  "user",
  "user-name",
  "username"
]);
var placeholderHandleNames = /* @__PURE__ */ new Set([
  "change-me",
  "changeme",
  "fixme",
  "nobody",
  "none",
  "placeholder",
  "replace-me",
  "tba",
  "tbd",
  "todo",
  "unassigned"
]);
var reservedEmailDomains = /* @__PURE__ */ new Set(["example.com", "example.net", "example.org"]);
function ownershipEntries(path, text) {
  const name = basename(path).toLowerCase();
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  if (name === "codeowners") {
    return lines.filter((line) => !line.startsWith("#")).filter((line) => {
      const fields = line.split(/\s+/);
      const inlineComment = fields.findIndex(
        (field, index) => index > 0 && field.startsWith("#")
      );
      const ownerFields = fields.slice(1, inlineComment < 0 ? void 0 : inlineComment);
      return ownerFields.length > 0 && isCodeownersTarget(fields[0] ?? "") && ownerFields.every((field) => isOwnerHandle(field) || isExactEmailContact(field));
    }).length;
  }
  if (maintainerListNames.has(name)) {
    return conventionalOwnershipEntries(activeOwnershipLines(lines));
  }
  const contentLines = activeOwnershipLines(lines);
  return markdownOwnershipRows(contentLines) + explicitOwnershipMappings(contentLines);
}
function conventionalOwnershipEntries(lines) {
  const listEntries = lines.filter(isConventionalOwnerListEntry).length;
  return listEntries + markdownOwnershipRows(lines) + explicitOwnershipMappings(lines);
}
function activeOwnershipLines(lines) {
  const active = [];
  let inactiveHeadingLevel = null;
  for (const line of lines) {
    const section = ownershipSectionState(line, inactiveHeadingLevel);
    if (section.handled) {
      inactiveHeadingLevel = section.inactiveHeadingLevel;
      active.push("");
      continue;
    }
    if (inactiveHeadingLevel === null) active.push(line);
  }
  return active;
}
function ownershipSectionState(line, inactiveHeadingLevel) {
  const heading = markdownHeading(line);
  if (heading) {
    if (inactiveHeadingLevel !== null && heading.level > inactiveHeadingLevel) {
      return { handled: true, inactiveHeadingLevel };
    }
    return {
      handled: true,
      inactiveHeadingLevel: inactiveOwnershipTitle(heading.title) ? heading.level : null
    };
  }
  const plainHeading = plainOwnershipHeading(line);
  if (!plainHeading) return { handled: false, inactiveHeadingLevel };
  if (inactiveHeadingLevel !== null && inactiveHeadingLevel <= 6) {
    return { handled: true, inactiveHeadingLevel };
  }
  return {
    handled: true,
    inactiveHeadingLevel: inactiveOwnershipTitle(plainHeading) ? 7 : null
  };
}
function inactiveOwnershipTitle(value) {
  return /\b(?:former|inactive|past|retired)\b/i.test(value);
}
function plainOwnershipHeading(line) {
  if (!line.endsWith(":") || line.includes("@")) return null;
  const title = line.slice(0, -1).trim();
  return /^[a-z][a-z0-9 &/_-]{1,80}$/i.test(title) ? title : null;
}
function markdownHeading(line) {
  let level = 0;
  while (level < 6 && line[level] === "#") level += 1;
  if (level === 0 || !/\s/.test(line[level] ?? "")) return null;
  const title = line.slice(level).trim();
  return title.length > 0 ? { level, title } : null;
}
function markdownOwnershipRows(lines) {
  let entries = 0;
  for (let index = 0; index < lines.length - 2; index += 1) {
    const columns = ownershipTableColumns(lines[index] ?? "", lines[index + 1] ?? "");
    if (!columns) continue;
    entries += countOwnershipTableRows(lines, index + 2, columns);
  }
  return entries;
}
function ownershipTableColumns(headerLine, separatorLine) {
  const header = markdownCells(headerLine);
  const separator = markdownCells(separatorLine);
  if (header.length < 2 || separator.length !== header.length) return null;
  if (!separator.every((cell) => /^:?-{3,}:?$/.test(cell))) return null;
  const scope = header.findIndex(
    (cell) => /\b(path|component|module|area|scope|repository)\b/i.test(cell)
  );
  const owner = header.findIndex((cell) => /\b(owner|reviewer|maintainer|team)\b/i.test(cell));
  return scope < 0 || owner < 0 ? null : { count: header.length, owner, scope };
}
function countOwnershipTableRows(lines, start, columns) {
  let entries = 0;
  for (let index = start; index < lines.length; index += 1) {
    const row = markdownCells(lines[index] ?? "");
    if (row.length !== columns.count) break;
    const scope = row[columns.scope] ?? "";
    const owner = row[columns.owner] ?? "";
    if (isOwnershipTableTarget(scope) && isOwnerReference(owner)) entries += 1;
  }
  return entries;
}
function isOwnershipTableTarget(value) {
  const target = value.trim();
  if (isOwnershipTarget(target)) return true;
  const firstSpace = target.indexOf(" ");
  const prefix = firstSpace > 0 ? target.slice(0, firstSpace).toLowerCase() : "";
  if (namedOwnershipTargetPrefixes.has(prefix)) return false;
  if (/^(?:\.{0,2}\/|\/)/.test(target) || /[/*]/.test(target)) return false;
  return !isPlaceholderOwner(target) && target.length >= 2 && target.length <= 100 && /^[a-z0-9][a-z0-9 _-]*$/i.test(target);
}
function markdownCells(line) {
  if (!line.includes("|")) return [];
  return line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}
function explicitOwnershipMappings(lines) {
  return lines.filter((line) => {
    const mapping = parseOwnershipMapping(line);
    if (!mapping) return false;
    const { owner, target } = mapping;
    return isOwnershipTarget(target) && isOwnerReference(owner);
  }).length;
}
function isOwnershipTarget(value) {
  const target = value.trim();
  if (repositoryWideOwnershipTargets.has(target.toLowerCase())) return true;
  const firstSpace = target.indexOf(" ");
  if (firstSpace > 0) {
    const prefix = target.slice(0, firstSpace).toLowerCase();
    if (namedOwnershipTargetPrefixes.has(prefix)) {
      const namedScope = target.slice(firstSpace + 1);
      return !isPlaceholderOwner(namedScope) && /[a-z0-9_-]/i.test(namedScope);
    }
  }
  if (/^(?:\.{0,2}\/|\/)/.test(target) || /[/*]/.test(target)) {
    return /[a-z0-9_-]/i.test(target.replace(/^\.{0,2}\//, ""));
  }
  return /^[a-z0-9_.-]+\.[a-z0-9]{1,10}$/i.test(target);
}
function isCodeownersTarget(value) {
  const target = value.trim();
  if (["*", "**", "/*", "/**"].includes(target)) return true;
  return target.length > 0 && target.length <= 200 && !target.startsWith("!") && !target.includes("@") && /^[^\s]+$/.test(target) && /[a-z0-9_]/i.test(target);
}
function parseOwnershipMapping(line) {
  const normalized = line.replace(/^[-*]\s*/, "").trim();
  const separators = ["=>", "->", ":"];
  const separator = separators.map((value) => ({ index: normalized.indexOf(value), value })).filter(({ index }) => index > 0).sort((left, right) => left.index - right.index)[0];
  if (!separator) return null;
  const target = normalized.slice(0, separator.index).trim();
  const owner = normalized.slice(separator.index + separator.value.length).trim();
  if (target.length === 0 || target.length > 100 || owner.length === 0 || owner.length > 120) {
    return null;
  }
  return { owner, target };
}
function isOwnerReference(value) {
  const normalized = value.replace(/^[-*]\s*/, "").replace(/[*_`]/g, "").trim();
  if (isPlaceholderOwner(normalized) || hasNegativeOwnerAssignment(normalized)) return false;
  if (isDirectOwnerContact(normalized)) return true;
  const namedRole = namedOwnerRolePattern.exec(normalized);
  if (namedRole) return isNamedOwnerIdentity(namedRole[1] ?? "");
  const roleAssignment = ownerRoleAssignmentPattern.exec(normalized);
  return roleAssignment ? isNamedOwnerIdentity(roleAssignment[1] ?? "") : false;
}
function isConventionalOwnerListEntry(value) {
  const normalized = value.replace(/^[-*]\s*/, "").trim();
  return !hasNegativeOwnerAssignment(normalized) && isDirectOwnerContact(normalized);
}
function isDirectOwnerContact(value) {
  const namedEmail = /^([^<>]+)<([^<>\s]+)>$/.exec(value.trim());
  if (namedEmail) {
    return isNamedOwnerIdentity(namedEmail[1] ?? "") && isExactEmailContact(namedEmail[2] ?? "");
  }
  const contacts = value.replace(/\band\b/gi, " ").split(/[\s,&]+/).filter(Boolean);
  return contacts.length > 0 && contacts.every((contact) => isOwnerHandle(contact) || isExactEmailContact(contact));
}
function isOwnerHandle(value) {
  return /^@[a-z0-9][a-z0-9_/-]*$/i.test(value);
}
function isExactEmailContact(value) {
  if (/\s/.test(value)) return false;
  const at = value.indexOf("@");
  if (at <= 0 || at !== value.lastIndexOf("@")) return false;
  const domain = value.slice(at + 1);
  const dot = domain.indexOf(".");
  return dot > 0 && dot < domain.length - 1 && !domain.endsWith(".");
}
function isNamedOwnerIdentity(value) {
  const normalized = value.trim();
  return !isPlaceholderOwner(normalized) && !hasNegativeOwnerAssignment(normalized) && /^[a-z0-9][a-z0-9 ._/-]{1,79}$/i.test(normalized);
}
function hasNegativeOwnerAssignment(value) {
  const inactiveRole = /\b(?:former|inactive|retired|unassigned|vacant|deprecated)\b/i.test(value);
  const absentRole = /\b(?:no|without)\s+(?:designated\s+)?(?:owner|maintainer|reviewer|team)s?\b/i.test(value);
  return inactiveRole || absentRole;
}
function isPlaceholderOwner(value) {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, " ");
  return placeholderOwnerValues.has(normalized) || normalized.length > 0 && normalized.replaceAll("-", "").length === 0;
}
function ownershipCoverage(files, paths, unread = []) {
  const unreadCodeowners = unread.filter(isCodeownersFile);
  const codeowners = files.filter(({ path }) => isCodeownersFile(path)).map((file) => ({ path: file.path, owns: codeownersOwnership(file.text) })).flatMap(({ path, owns }) => owns ? [{ path, owns }] : []);
  if (codeowners.length > 0) {
    const unowned2 = paths.filter((path) => !codeowners.every(({ owns }) => owns(path)));
    return {
      sources: codeowners.map(({ path }) => path),
      unowned: unowned2,
      // Another map can only take ownership away here, so a path without an owner stays without one.
      undecided: unowned2.length > 0 ? [] : unreadCodeowners
    };
  }
  const documents = files.filter(({ path }) => !isCodeownersFile(path)).map((file) => ({ path: file.path, owns: documentOwnership(file) })).flatMap(({ path, owns }) => owns ? [{ path, owns }] : []);
  const unowned = paths.filter((path) => !documents.some(({ owns }) => owns(path)));
  const unreadDocuments = unowned.length > 0 ? unread.filter((path) => textFile.test(path)) : [];
  return {
    sources: documents.map(({ path }) => path),
    unowned,
    undecided: unreadCodeowners.length > 0 ? unreadCodeowners : unreadDocuments
  };
}
var textFile = /(?:^|\/)[^./]+$|\.(?:json|mdx?|txt|ya?ml)$/iu;
function isCodeownersFile(path) {
  return basename(path).toLowerCase() === "codeowners";
}
function codeownersOwnership(text) {
  const sections = /* @__PURE__ */ new Map();
  let section = "";
  let defaultOwners = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = codeownersSection(line);
    if (header) {
      section = header.name;
      defaultOwners = header.owners;
      continue;
    }
    const [target = "", ...owners] = codeownersFields(line);
    const excluded = target.startsWith("!");
    const effectiveOwners = owners.length > 0 ? owners : defaultOwners;
    const rules = sections.get(section) ?? [];
    sections.set(section, rules);
    rules.push({
      pattern: excluded ? target.slice(1) : target,
      owned: !excluded && hasAccountableOwner(effectiveOwners)
    });
  }
  if (sections.size === 0) return null;
  return (path) => [...sections.values()].some((rules) => {
    const deciding = rules.filter(({ pattern }) => ownsPath(pattern, path)).at(-1);
    return deciding?.owned ?? false;
  });
}
function codeownersSection(line) {
  const open = line.startsWith("^[") ? 1 : 0;
  if (line[open] !== "[") return null;
  const close = line.indexOf("]", open);
  if (close <= open + 1) return null;
  const rest = line.slice(close + 1).replace(/^\[\d{1,3}\]/, "");
  if (rest !== "" && !/^\s/.test(rest)) return null;
  return {
    name: line.slice(open + 1, close).trim().toLowerCase(),
    owners: codeownersFields(rest.trim())
  };
}
function codeownersFields(line) {
  const fields = [];
  let field = "";
  const push = () => {
    if (field !== "") fields.push(field);
    field = "";
  };
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] ?? "";
    if (character === "\\" && index + 1 < line.length) {
      index += 1;
      field += line[index] ?? "";
    } else if (/\s/.test(character)) {
      push();
    } else if (character === "#" && field === "") {
      break;
    } else {
      field += character;
    }
  }
  push();
  return fields;
}
function hasAccountableOwner(owners) {
  return owners.every((owner) => isOwnerHandle(owner) || isExactEmailContact(owner)) && owners.some((owner) => !isPlaceholderContact(owner));
}
function documentOwnership(file) {
  const lines = activeOwnershipLines(file.text.split(/\r?\n/).map((line) => line.trim()));
  const rules = [...documentTableRules(lines), ...documentMappingRules(lines)];
  if (isMaintainerList(file.path)) {
    const maintainers = lines.filter(
      (line) => isConventionalOwnerListEntry(line) && !contactFields(line).every(isPlaceholderContact)
    );
    if (maintainers.length > 0) rules.push({ pattern: "*", owned: true });
  }
  if (rules.length === 0) return null;
  return (path) => {
    const covering = rules.filter(({ pattern }) => ownsPath(pattern, path));
    return covering.length > 0 && covering.every(({ owned }) => owned);
  };
}
function isMaintainerList(path) {
  return maintainerListNames.has(basename(path).toLowerCase());
}
function documentTableRules(lines) {
  const rules = [];
  for (let index = 0; index < lines.length - 2; index += 1) {
    const columns = ownershipTableColumns(lines[index] ?? "", lines[index + 1] ?? "");
    if (!columns) continue;
    for (const line of lines.slice(index + 2)) {
      const row = markdownCells(line);
      if (row.length !== columns.count) break;
      rules.push(...documentRules(row[columns.scope] ?? "", row[columns.owner] ?? ""));
    }
  }
  return rules;
}
function documentMappingRules(lines) {
  return lines.flatMap((line) => {
    const mapping = parseOwnershipMapping(line);
    return mapping ? documentRules(mapping.target, mapping.owner) : [];
  });
}
function documentRules(target, owner) {
  const reference = owner.replaceAll("`", "").trim();
  const unassigned = isPlaceholderOwner(reference) || hasNegativeOwnerAssignment(reference) || isDirectOwnerContact(reference) && contactFields(reference).every(isPlaceholderContact);
  if (!unassigned && !isOwnerReference(reference)) return [];
  return target.replaceAll("`", "").split(",").flatMap((entry) => {
    const pattern = documentPattern(entry.trim());
    return pattern ? [{ pattern, owned: !unassigned }] : [];
  });
}
function documentPattern(target) {
  if (repositoryWideOwnershipTargets.has(target.toLowerCase())) return "*";
  const [prefix = "", ...rest] = target.split(/\s+/);
  const path = prefix.toLowerCase() === "path" && rest.length === 1 ? rest[0] ?? "" : target;
  if (path === "" || /\s/.test(path)) return null;
  return path.startsWith("./") ? path.slice(1) : path;
}
function contactFields(value) {
  return value.split(/[\s,&<>]+/).filter((field) => field.includes("@"));
}
function isPlaceholderContact(value) {
  const normalized = value.trim().toLowerCase();
  if (!normalized.startsWith("@")) {
    const [name = "", domain = ""] = normalized.split("@");
    return reservedEmailDomains.has(domain) || isPlaceholderName(name);
  }
  const names = normalized.slice(1).split("/");
  return genericOwnerNames.has(names[0] ?? "") || names.some(isPlaceholderName);
}
function isPlaceholderName(value) {
  return placeholderHandleNames.has(value) || /^(?:my|your)[-_]?(?:[-_]|name$|org$|organi[sz]ation$|team$|user$|username$)/.test(value);
}
function ownsPath(pattern, path) {
  if (pattern === "*" || pattern === "**" || pattern === "/**") return true;
  const directoryOnly = pattern.endsWith("/");
  const trimmed = directoryOnly ? pattern.slice(0, -1) : pattern;
  const rooted = trimmed.includes("/");
  const segments = trimmed.split("/").filter((segment, index) => segment !== "" || index > 0);
  if (segments.length === 0 || segments.includes("")) return false;
  const coversContents = directoryOnly || segments.at(-1) !== "*";
  return segmentsMatch(rooted ? segments : ["**", ...segments], path.split("/"), {
    coversContents,
    directoryOnly
  });
}
function segmentsMatch(pattern, path, { coversContents, directoryOnly }) {
  let positions = new Set(globstarClosure(pattern, 0));
  for (const [depth, segment] of path.entries()) {
    if (positions.has(pattern.length) && depth > 0 && coversContents) return true;
    positions = new Set(
      [...positions].flatMap((position) => positionsAfter(pattern, position, segment))
    );
  }
  if (pattern.at(-1) === "**" && positions.has(pattern.length - 1)) return true;
  return positions.has(pattern.length) && !directoryOnly;
}
function positionsAfter(pattern, position, segment) {
  const expected = pattern[position];
  if (expected === void 0) return [];
  if (expected === "**") return globstarClosure(pattern, position);
  return wildcardMatch(expected, segment) ? globstarClosure(pattern, position + 1) : [];
}
function globstarClosure(pattern, position) {
  const reachable = [position];
  let current = position;
  while (pattern[current] === "**" && current < pattern.length - 1) {
    current += 1;
    reachable.push(current);
  }
  return reachable;
}

// src/evidence.ts
var maxContentFileBytes = 512e3;
var maxContentFiles = 250;
var maxContentTotalBytes = 5e6;
var semanticPlaceholderQualifiers = [
  "n/a",
  "none",
  "pending",
  "tbd",
  "to be assigned",
  "to be determined",
  "unassigned",
  "unknown",
  "vacant"
];
var supportedGitlabRuleKeys = /* @__PURE__ */ new Set(["allow_failure", "if", "when"]);
var gitlabReservedKeys = /* @__PURE__ */ new Set([
  "after_script",
  "before_script",
  "cache",
  "default",
  "image",
  "include",
  "services",
  "stages",
  "variables",
  "workflow"
]);
var nonExecutingCommandArguments = /* @__PURE__ */ new Set([
  "--co",
  "--collect-only",
  "--help",
  "--list",
  "--list-tests",
  "--listtests",
  "--print-config",
  "--showconfig",
  "--version",
  "-h",
  "-list",
  "help",
  "list",
  "version"
]);
var packageContextOptions = /* @__PURE__ */ new Set([
  "--cwd",
  "--dir",
  "--filter",
  "--prefix",
  "--workspace",
  "-c",
  "-w"
]);
var packageGlobalOptionsWithValues = /* @__PURE__ */ new Set([
  "--cache",
  "--cafile",
  "--color",
  "--config",
  "--https-proxy",
  "--key",
  "--location",
  "--loglevel",
  "--otp",
  "--proxy",
  "--registry",
  "--scope",
  "--tag",
  "--userconfig"
]);
var npmImplicitScripts = /* @__PURE__ */ new Map([
  ["restart", "restart"],
  ["start", "start"],
  ["stop", "stop"],
  ["t", "test"],
  ["test", "test"],
  ["tst", "test"]
]);
var packageManagerDirectToolCommands = /* @__PURE__ */ new Map([
  ["bun", /* @__PURE__ */ new Set(["install"])],
  ["npm", /* @__PURE__ */ new Set(["ci"])],
  ["pnpm", /* @__PURE__ */ new Set(["install"])],
  ["yarn", /* @__PURE__ */ new Set(["install"])]
]);
var matchCache = /* @__PURE__ */ new WeakMap();
var searchableFileCache = /* @__PURE__ */ new WeakMap();
async function matches2(context, patterns) {
  const cache = matchCache.get(context) ?? /* @__PURE__ */ new Map();
  matchCache.set(context, cache);
  const key = JSON.stringify(patterns);
  const cached = cache.get(key);
  if (cached) return cached;
  const scan = fg2(patterns, {
    cwd: context.metadata.root,
    dot: true,
    onlyFiles: true,
    unique: true,
    followSymbolicLinks: false,
    ignore: generatedEvidenceIgnores
  }).then(
    (found) => found.filter((path) => context.includedPaths === null || context.includedPaths.has(path)).filter((path) => !context.excludedPaths.has(path)).sort()
  );
  cache.set(key, scan);
  return scan;
}
async function safeFileSize(root, path) {
  try {
    const requestedPath = resolve3(root, path);
    if ((await lstat(requestedPath)).isSymbolicLink()) return null;
    const canonicalPath = await realpath2(requestedPath);
    if (canonicalPath !== root && !canonicalPath.startsWith(`${root}${sep2}`)) return null;
    const metadata = await stat(canonicalPath);
    return metadata.isFile() ? metadata.size : null;
  } catch {
    return null;
  }
}
async function nonEmptyMatches(context, patterns, minBytes) {
  const found = await matches2(context, patterns);
  const qualifying = await Promise.all(
    found.map(async (path) => ({ path, size: await safeFileSize(context.metadata.root, path) }))
  );
  return qualifying.filter(({ size }) => size !== null && size >= minBytes).map(({ path }) => path);
}
async function evaluatePathAny(context, check) {
  const found = await nonEmptyMatches(context, check.patterns, check.min_bytes);
  return result(
    check.type,
    check.scope,
    found.length > 0 ? "met" : "not_met",
    `${found.length} safe, non-empty matching file(s)`,
    found
  );
}
async function evaluatePathAll(context, check) {
  const groups = await Promise.all(
    check.patterns.map(async (pattern) => nonEmptyMatches(context, [pattern], check.min_bytes))
  );
  const missing = check.patterns.filter((_, index) => groups[index]?.length === 0);
  const found = [...new Set(groups.flat())].sort();
  return result(
    check.type,
    check.scope,
    missing.length === 0 ? "met" : "not_met",
    missing.length === 0 ? "Every required pattern matched a safe, non-empty file" : `Missing non-empty patterns: ${missing.join(", ")}`,
    found
  );
}
async function evaluateOwnershipMap(context, check) {
  if (check.covers) return evaluateOwnershipCoverage(context, check, check.covers);
  const files = await readSearchableFiles(context, check.patterns);
  const inspected = files.map(({ path, text }) => ({
    path,
    entries: ownershipEntries(path, text)
  }));
  const qualifying = inspected.filter(({ entries }) => entries > 0);
  const entryCount = qualifying.reduce((total, { entries }) => total + entries, 0);
  return result(
    check.type,
    check.scope,
    qualifying.length > 0 ? "met" : "not_met",
    `${qualifying.length} ownership mapping file(s) with ${entryCount} structurally identifiable assignment(s) across ${files.length} candidate file(s)`,
    qualifying.map(({ path }) => path)
  );
}
async function evaluateOwnershipCoverage(context, check, covers) {
  const covered = await coveredPaths(context, covers);
  if (covered.length === 0) {
    return result(
      check.type,
      check.scope,
      "not_met",
      "No tracked agent-configuration path was found for the ownership map to cover",
      []
    );
  }
  const { files, unread } = await trackedFiles(context, check.patterns);
  const { sources, unowned, undecided } = ownershipCoverage(
    files,
    covered,
    unread.map(({ path }) => path)
  );
  const decidedBy = sources.length > 0 ? ` under ${sources.join(", ")}` : "";
  const owned = `${covered.length - unowned.length}/${covered.length} tracked agent-configuration path(s) have a named owner${decidedBy}`;
  if (undecided.length > 0) {
    const notes = unread.filter(({ path }) => undecided.includes(path)).map(unreadNote);
    return result(
      check.type,
      check.scope,
      "unknown",
      `${owned}, but not every ownership map was read: ${notes.join("; ")}`,
      undecided
    );
  }
  return result(
    check.type,
    check.scope,
    unowned.length === 0 ? "met" : "not_met",
    unowned.length === 0 ? owned : `${owned}; without an owner: ${limitedList(unowned, 10)}`,
    unowned.length === 0 ? sources : unowned
  );
}
async function coveredPaths(context, patterns) {
  const entries = await fg2(patterns, {
    cwd: context.metadata.root,
    dot: true,
    onlyFiles: false,
    objectMode: true,
    unique: true,
    followSymbolicLinks: false,
    ignore: generatedEvidenceIgnores
  });
  return entries.filter(({ dirent }) => !dirent.isDirectory()).map(({ path }) => path).filter((path) => context.includedPaths === null || context.includedPaths.has(path)).filter((path) => !context.excludedPaths.has(path)).sort();
}
async function readSearchableFiles(context, patterns, maxFilesPerPattern, preserveCase = false) {
  return (await searchableFiles(context, patterns, maxFilesPerPattern, preserveCase)).files;
}
async function searchableFiles(context, patterns, maxFilesPerPattern, preserveCase = false) {
  const cache = searchableFileCache.get(context) ?? /* @__PURE__ */ new Map();
  searchableFileCache.set(context, cache);
  const key = JSON.stringify([patterns, maxFilesPerPattern ?? null, preserveCase]);
  const cached = cache.get(key);
  if (cached) return cached;
  const read = readSearchableFilesUncached(context, patterns, maxFilesPerPattern, preserveCase);
  cache.set(key, read);
  return read;
}
async function trackedFiles(context, patterns) {
  if (patterns.length === 0) return { files: [], unread: [] };
  const { files, unread, overCount } = await searchableFiles(context, patterns, void 0, true);
  const sizes = await Promise.all(
    overCount.map(async (path) => {
      try {
        const file = await readableFile(context.metadata.root, path);
        return file ? [{ path, bytes: file.size }] : [];
      } catch (error) {
        return isMissing(error) ? [] : [{ path, bytes: null }];
      }
    })
  );
  return { files, unread: [...unread, ...sizes.flat()] };
}
function trackedFilesAt(context, paths) {
  return trackedFiles(
    context,
    paths.map((path) => fg2.escapePath(path))
  );
}
function repositoryFileReader(context) {
  return {
    matching: async (patterns) => trackedFiles(context, patterns),
    exactly: async (paths) => trackedFilesAt(context, paths)
  };
}
async function readSearchableFilesUncached(context, patterns, maxFilesPerPattern, preserveCase = false) {
  const root = context.metadata.root;
  const matched = maxFilesPerPattern ? await prioritizedMatches(context, patterns, maxFilesPerPattern) : await matches2(context, patterns);
  const files = [];
  const unread = [];
  const seenCanonicalPaths = /* @__PURE__ */ new Set();
  const readCandidate = (path, remainingBytes) => readSearchableFile(root, path, preserveCase, seenCanonicalPaths, remainingBytes);
  let totalBytes = 0;
  for (const path of matched.slice(0, maxContentFiles)) {
    const candidate = await readCandidate(path, maxContentTotalBytes - totalBytes);
    if (!candidate) continue;
    if (candidate.text === null) {
      unread.push({ path, bytes: candidate.size });
      continue;
    }
    totalBytes += candidate.size;
    files.push({ path, text: candidate.text });
  }
  return { files, unread, overCount: matched.slice(maxContentFiles) };
}
async function readableFile(root, path) {
  const requestedPath = resolve3(root, path);
  if ((await lstat(requestedPath)).isSymbolicLink()) return null;
  const canonicalPath = await realpath2(requestedPath);
  if (canonicalPath !== root && !canonicalPath.startsWith(`${root}${sep2}`)) return null;
  const metadata = await stat(canonicalPath);
  if (!metadata.isFile() || metadata.size === 0) return null;
  return { canonicalPath, size: metadata.size };
}
function isMissing(error) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
async function readSearchableFile(root, path, preserveCase, seenCanonicalPaths, remainingBytes) {
  try {
    const file = await readableFile(root, path);
    if (!file || seenCanonicalPaths.has(file.canonicalPath)) return null;
    const { canonicalPath, size } = file;
    if (size > Math.min(maxContentFileBytes, remainingBytes)) return { size, text: null };
    const rawText = await readFile2(canonicalPath, "utf8");
    if (isGeneratedAssessment(rawText)) return null;
    seenCanonicalPaths.add(canonicalPath);
    return { size, text: preserveCase ? rawText : rawText.toLowerCase() };
  } catch (error) {
    return isMissing(error) ? null : { size: null, text: null };
  }
}
async function prioritizedMatches(context, patterns, maxFilesPerPattern) {
  const selected = [];
  const seen = /* @__PURE__ */ new Set();
  const groups = await Promise.all(
    patterns.map(
      async (pattern) => (await matches2(context, [pattern])).slice(0, maxFilesPerPattern)
    )
  );
  for (let candidateIndex = 0; candidateIndex < maxFilesPerPattern; candidateIndex += 1) {
    for (const group of groups) {
      const path = group[candidateIndex];
      if (!path) continue;
      if (seen.has(path)) continue;
      seen.add(path);
      selected.push(path);
      if (selected.length === maxContentFiles) return selected;
    }
  }
  return selected;
}
function isGeneratedAssessment(text) {
  const normalized = text.trimStart();
  if (normalized.toLowerCase().startsWith("# agentic development readiness assessment")) {
    return true;
  }
  if (!normalized.startsWith("{")) return false;
  try {
    const candidate = JSON.parse(normalized);
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
    const report = candidate;
    const benchmark = report.benchmark;
    return Boolean(benchmark) && typeof benchmark === "object" && !Array.isArray(benchmark) && benchmark.id === "agentic-development-readiness" && typeof report.assessed_at === "string" && Array.isArray(report.controls);
  } catch {
    return false;
  }
}
async function evaluateLegacyContent(context, check) {
  const files = await readSearchableFiles(context, check.files);
  const matchingFiles = files.filter(
    ({ text }) => check.needles.some((needle) => text.includes(needle.toLowerCase()))
  );
  const matchedNeedles = check.needles.filter(
    (needle) => files.some(({ text }) => text.includes(needle.toLowerCase()))
  );
  const passed = check.type === "content_any" ? matchedNeedles.length > 0 : matchedNeedles.length === check.needles.length;
  return result(
    check.type,
    check.scope,
    passed ? "met" : "not_met",
    `Matched ${matchedNeedles.length}/${check.needles.length} term(s) across ${files.length} candidate file(s)`,
    matchingFiles.map(({ path }) => path)
  );
}
async function evaluateContentTerms(context, check) {
  const files = await readSearchableFiles(context, check.files, check.max_files_per_pattern);
  const matchesByFile = files.map(({ path, text }) => ({
    path,
    ...strongestContentMatch(
      text,
      check.terms,
      check.required_any_terms ?? [],
      check.min_terms,
      check.max_span_lines
    )
  }));
  const qualifying = matchesByFile.filter(({ qualifies }) => qualifies);
  const strongest = matchesByFile.reduce((maximum, file) => Math.max(maximum, file.matched), 0);
  const strongestRequired = matchesByFile.reduce(
    (maximum, file) => Math.max(maximum, file.requiredMatched),
    0
  );
  const requiredSummary = check.required_any_terms ? `; strongest required match ${strongestRequired}/${check.required_any_terms.length}` : "";
  const proximitySummary = check.max_span_lines ? ` within ${check.max_span_lines}-line window(s)` : "";
  return result(
    check.type,
    check.scope,
    qualifying.length > 0 ? "met" : "not_met",
    `${qualifying.length} qualifying file(s); strongest co-located match ${strongest}/${check.terms.length} term(s)${requiredSummary}${proximitySummary} across ${files.length} candidate file(s); threshold ${check.min_terms}`,
    qualifying.map(({ path }) => path)
  );
}
async function evaluateContentGroups(context, check) {
  const files = await readSearchableFiles(context, check.files, check.max_files_per_pattern);
  const matchesByFile = files.map(({ path, text }) => ({
    path,
    ...strongestGroupMatch(text, check.groups, check.min_groups, check.max_span_lines)
  }));
  const qualifying = matchesByFile.filter(({ qualifies }) => qualifies);
  const strongest = matchesByFile.reduce(
    (maximum, candidate) => candidate.matchedGroups.length > maximum.matchedGroups.length ? candidate : maximum,
    { path: null, matchedGroups: [], qualifies: false }
  );
  const matched = new Set(strongest.matchedGroups);
  const missing = check.groups.map(({ id }) => id).filter((id) => !matched.has(id));
  const proximitySummary = check.max_span_lines ? ` within ${check.max_span_lines}-line window(s)` : "";
  const partialReferences = qualifying.length > 0 ? qualifying.map(({ path }) => path) : strongest.path && strongest.matchedGroups.length > 0 ? [strongest.path] : [];
  return result(
    check.type,
    check.scope,
    qualifying.length > 0 ? "met" : "not_met",
    `${qualifying.length} qualifying file(s); strongest semantic coverage ${strongest.matchedGroups.length}/${check.groups.length} group(s)${proximitySummary} across ${files.length} candidate file(s); matched: ${strongest.matchedGroups.join(", ") || "none"}; missing: ${missing.join(", ") || "none"}; threshold ${check.min_groups}`,
    partialReferences
  );
}
function lineMatchesGroup(line, group) {
  return group.terms.some(
    (term) => group.allow_negated ? containsStatedTerm(line, term) : containsPositiveTerm(line, term)
  );
}
function strongestGroupMatch(text, groups, minGroups, maxSpanLines) {
  if (!maxSpanLines) {
    const lines2 = text.split(/\r?\n/);
    const matchedGroups = groups.filter((group) => lines2.some((line) => lineMatchesGroup(line, group))).map(({ id }) => id);
    return { matchedGroups, qualifies: matchedGroups.length >= minGroups };
  }
  const groupCounts = groups.map(() => 0);
  const lines = text.split(/\r?\n/);
  let strongestGroups = [];
  const update = (line, direction) => {
    groups.forEach((group, index) => {
      if (lineMatchesGroup(line, group)) {
        groupCounts[index] = (groupCounts[index] ?? 0) + direction;
      }
    });
  };
  for (let index = 0; index < lines.length; index += 1) {
    update(lines[index] ?? "", 1);
    if (index >= maxSpanLines) update(lines[index - maxSpanLines] ?? "", -1);
    const activeGroups = groups.filter((_, groupIndex) => (groupCounts[groupIndex] ?? 0) > 0).map(({ id }) => id);
    if (activeGroups.length > strongestGroups.length) strongestGroups = activeGroups;
  }
  return { matchedGroups: strongestGroups, qualifies: strongestGroups.length >= minGroups };
}
async function evaluateCiCommand(context, declaredCheck, controlId) {
  const declaredScripts = await declaredControlScripts(context, declaredCheck, controlId);
  const check = effectiveCiCommandCheck(declaredCheck, declaredScripts.scripts);
  const bindings = await repositoryCommandBindings(context, check.tools);
  const patterns = check.providers.flatMap(({ files: files2 }) => files2);
  const files = await readSearchableFiles(context, patterns, check.max_files_per_pattern, true);
  const providerPaths = await Promise.all(
    check.providers.map(async (provider) => ({
      id: provider.id,
      paths: new Set(await matches2(context, provider.files))
    }))
  );
  const githubOptions = {
    cacheGuards: check.cache_guards,
    runtimeSetups: check.runtime_setups
  };
  const exclusions = [];
  const countedInvocations = [];
  let ineligibleJobs = 0;
  const inspected = files.map(({ path, text }) => {
    const sink = { path, exclusions };
    const invocations = providerPaths.flatMap(
      ({ id, paths }) => paths.has(path) ? ciIntegrationInvocations(id, text, sink, githubOptions) : []
    );
    countedInvocations.push(...invocations);
    const executions = ciExecutionMatches(invocations, check, bindings);
    const { matchesByExecution } = executions;
    const matchedToolIds2 = new Set(
      [...matchesByExecution.values()].flatMap((identities) => [...identities])
    );
    const { workflowMatches, ineligible } = ciWorkflowMatches(executions, check);
    ineligibleJobs += ineligible;
    return {
      path,
      matchedTools: check.tools.filter(({ id }) => matchedToolIds2.has(id)),
      strongestExecutionMatch: Math.max(
        0,
        ...[...matchesByExecution.values()].map(({ size }) => size)
      ),
      strongestWorkflowMatch: Math.max(0, ...[...workflowMatches.values()].map(({ size }) => size))
    };
  });
  const matchedToolIds = new Set(
    inspected.flatMap(({ matchedTools }) => matchedTools.map(({ id }) => id))
  );
  const contributing = inspected.filter(({ matchedTools }) => matchedTools.length > 0);
  const strongestExecutionMatch = Math.max(
    0,
    ...inspected.map(({ strongestExecutionMatch: strongestExecutionMatch2 }) => strongestExecutionMatch2)
  );
  const strongestWorkflowMatch = Math.max(
    0,
    ...inspected.map(({ strongestWorkflowMatch: strongestWorkflowMatch2 }) => strongestWorkflowMatch2)
  );
  const passed = (() => {
    if (check.tool_match_mode === "same-execution")
      return strongestExecutionMatch >= check.min_tools;
    if (check.tool_match_mode === "same-workflow") {
      return Math.max(strongestExecutionMatch, strongestWorkflowMatch) >= check.min_tools;
    }
    return matchedToolIds.size >= check.min_tools;
  })();
  const matchSummary = (() => {
    if (check.tool_match_mode === "same-execution") {
      return `strongest execution-group command-class match ${strongestExecutionMatch}/${check.tools.length}`;
    }
    if (check.tool_match_mode === "same-workflow") {
      return `strongest execution-group command-class match ${strongestExecutionMatch}/${check.tools.length}; strongest same-workflow command-class match ${strongestWorkflowMatch}/${check.tools.length}`;
    }
    return `aggregate command-class match ${matchedToolIds.size}/${check.tools.length}`;
  })();
  const explanation = passed ? "" : ciNotCountedExplanation(check, bindings, exclusions, countedInvocations, {
    aggregate: matchedToolIds.size,
    strongestExecution: strongestExecutionMatch,
    strongestWorkflow: strongestWorkflowMatch,
    ineligibleJobs
  });
  const bindingSummary = declaredScripts.summary ? `; ${declaredScripts.summary}` : "";
  return result(
    check.type,
    check.scope,
    passed ? "met" : "not_met",
    `${contributing.length} contributing CI configuration file(s) contain enabled integration-triggered recognized commands; ${matchSummary} across ${files.length} candidate file(s); threshold ${check.min_tools}${bindingSummary}${explanation}`,
    [...contributing.map(({ path }) => path), ...declaredScripts.references]
  );
}
function ciExecutionMatches(invocations, check, bindings) {
  const matchesByExecution = /* @__PURE__ */ new Map();
  const pinnedExecutions = /* @__PURE__ */ new Set();
  for (const invocation of invocations) {
    const matches3 = matchesByExecution.get(invocation.executionGroup) ?? /* @__PURE__ */ new Set();
    for (const tool of check.tools) {
      if (invocationMatchesTool(invocation, tool, bindings, check.invocation_grammar)) {
        matches3.add(tool.id);
      }
    }
    matchesByExecution.set(invocation.executionGroup, matches3);
    if (invocationPinsRuntime(invocation, check.runtime_setups)) {
      pinnedExecutions.add(invocation.executionGroup);
    }
  }
  return { matchesByExecution, pinnedExecutions };
}
function ciWorkflowMatches({ matchesByExecution, pinnedExecutions }, check) {
  const workflowMatches = /* @__PURE__ */ new Map();
  let ineligible = 0;
  if (check.tool_match_mode !== "same-workflow") return { workflowMatches, ineligible };
  for (const [executionGroup, identities] of matchesByExecution) {
    if (identities.size === 0) continue;
    const eligible = (!check.job_requires_pinned_runtime || pinnedExecutions.has(executionGroup)) && check.job_required_tools.every((id) => identities.has(id));
    if (!eligible) {
      ineligible += 1;
      continue;
    }
    const partition = ciEventPartition(executionGroup);
    const combined = workflowMatches.get(partition) ?? /* @__PURE__ */ new Set();
    identities.forEach((id) => combined.add(id));
    workflowMatches.set(partition, combined);
  }
  return { workflowMatches, ineligible };
}
var emptyGithubCiOptions = { cacheGuards: [], runtimeSetups: [] };
function ciEventPartition(executionGroup) {
  const marker = executionGroup.lastIndexOf(":event-");
  return marker === -1 ? executionGroup : executionGroup.slice(marker + 1);
}
function actionIdentity(value) {
  const action = /^([^@\s]+)@([^@\s]+)$/.exec(value.trim());
  return action ? action[1]?.toLowerCase() ?? null : null;
}
function invocationPinsRuntime(invocation, setups) {
  if (invocation.kind !== "action" || !invocation.inputs) return false;
  const identity = actionIdentity(invocation.value);
  const setup = setups.find(({ action }) => action.toLowerCase() === identity);
  if (!setup) return false;
  const inputs = invocation.inputs;
  return setup.version_file_inputs.some((input) => isStaticPathInput(inputs[input])) || setup.version_inputs.some((input) => isPinnedVersionInput(inputs[input]));
}
function isStaticPathInput(value) {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("${{");
}
function isPinnedVersionInput(value) {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "string") return false;
  const version = value.trim();
  return /^v?\d/.test(version) && !version.includes("${{") && !/[*^~<>|]/.test(version);
}
var ControlBindingFileSchema = z2.object({
  bindings: z2.array(
    z2.object({
      control: z2.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/),
      script: z2.string().min(1)
    }).strict()
  ).default([])
}).strict();
async function declaredControlScripts(context, check, controlId) {
  const none = { references: [], scripts: [], summary: "" };
  if (check.binding_declarations.length === 0) return none;
  const files = await readSearchableFiles(context, check.binding_declarations, void 0, true);
  const references2 = [];
  const scripts = [];
  const rejected = [];
  for (const { path, text } of files) {
    const found = fileControlBindings(path, text, controlId);
    rejected.push(...found.rejected);
    if (found.scripts.length > 0 && !references2.includes(path)) references2.push(path);
    for (const script of found.scripts) {
      if (!scripts.includes(script)) scripts.push(script);
    }
  }
  const notes = [
    ...scripts.length > 0 ? [`declared binding(s) for ${controlId}: ${limitedList(scripts, ciMissingScriptLimit)}`] : [],
    ...rejected
  ];
  return { references: references2, scripts, summary: notes.join("; ") };
}
function fileControlBindings(path, text, controlId) {
  let parsed;
  try {
    parsed = ControlBindingFileSchema.parse(parse5(text, { maxAliasCount: 50 }) ?? {});
  } catch {
    return { scripts: [], rejected: [`${path} is not a valid control-binding file`] };
  }
  const scripts = [];
  const rejected = [];
  for (const binding of parsed.bindings) {
    if (binding.control !== controlId) continue;
    const script = binding.script.trim().replace(/^\.\//, "");
    if (isRepositoryRelativeScript(script)) {
      scripts.push(script);
    } else {
      rejected.push(`${path} binds ${controlId} to an unsupported script path ${binding.script}`);
    }
  }
  return { scripts, rejected };
}
function isRepositoryRelativeScript(path) {
  if (path.length === 0 || path.includes("${{") || /\s/.test(path)) return false;
  if (path.startsWith("/") || path.startsWith("~") || /^[a-z]:[\\/]/i.test(path)) return false;
  return !path.split(/[\\/]+/).some((segment) => segment === ".." || segment === "");
}
function scriptLanguage(path) {
  if (/\.[cm]?[jt]sx?$/i.test(path)) return "javascript";
  if (/\.py$/i.test(path)) return "python";
  if (/\.(?:ba)?sh$/i.test(path)) return "shell";
  return null;
}
function effectiveCiCommandCheck(check, declaredScripts) {
  if (declaredScripts.length === 0 && !check.resolve_computed_exit_codes) return check;
  return {
    ...check,
    tools: check.tools.map((tool) => ({
      ...tool,
      commands: tool.commands.map((signature) => {
        const scriptGroupIndex = signature.argument_groups.findIndex(
          (group) => group.some(isRepositoryCommandPath)
        );
        const languages = new Set(
          (signature.argument_groups[scriptGroupIndex] ?? []).filter(isRepositoryCommandPath).map(scriptLanguage)
        );
        const additions = declaredScripts.filter((script) => languages.has(scriptLanguage(script))).map((script) => `./${script}`);
        return {
          ...signature,
          resolve_computed_exit_codes: signature.resolve_computed_exit_codes || check.resolve_computed_exit_codes,
          argument_groups: additions.length === 0 ? signature.argument_groups : signature.argument_groups.map(
            (group, index) => index === scriptGroupIndex ? [.../* @__PURE__ */ new Set([...group, ...additions])] : group
          )
        };
      })
    }))
  };
}
var ciExclusionDescriptions = {
  "integration-trigger": "workflow does not run on every pull-request update (pull_request with opened, synchronize and reopened, or merge_group, without path filters)",
  "run-defaults": "workflow or job run defaults have an unsupported shape",
  "job-disabled": "job is disabled or allowed to fail",
  "job-condition": "job condition is not statically known to run on pull requests",
  "job-shape": "job has no runner or no steps",
  "step-disabled": "step is disabled or allowed to fail",
  "step-condition": "step condition is not statically known to run on pull requests, for example a cache-hit guard",
  "cache-guard": "step is skipped on a cache hit, and that cache does not restore the installed dependency tree keyed on both the lockfile and the runtime",
  checkout: "step runs without a preceding checkout of the change under review",
  "working-directory": "step runs outside the repository root",
  shell: "runner label is dynamic or names no Linux or macOS image, so the default shell is unknown; set shell: bash on the step or defaults.run.shell: bash",
  "explicit-shell": "configured shell is not bash or sh, so a failing command may not fail the step; change that shell setting to bash (a step-level shell overrides defaults.run.shell)"
};
var ciExclusionLocationLimit = 3;
var ciMissingScriptLimit = 5;
function ciNotCountedExplanation(check, bindings, exclusions, countedInvocations, matches3) {
  const notes = [];
  const relevant = /* @__PURE__ */ new Map();
  for (const exclusion of exclusions) {
    const matchesTool = exclusion.invocations.some(
      (invocation) => check.tools.some(
        (tool) => invocationMatchesTool(invocation, tool, bindings, check.invocation_grammar)
      )
    );
    if (!matchesTool) continue;
    const locations = relevant.get(exclusion.reason) ?? [];
    if (!locations.includes(exclusion.location)) locations.push(exclusion.location);
    relevant.set(exclusion.reason, locations);
  }
  for (const [reason, locations] of relevant) {
    notes.push(
      `${locations.length} recognized candidate(s) excluded because the ${ciExclusionDescriptions[reason]} (${limitedList(locations, ciExclusionLocationLimit)})`
    );
  }
  const splitNote = ciSplitMatchNote(check, matches3);
  if (splitNote) notes.push(splitNote);
  const rootInvocations = exclusions.filter(({ reason }) => reason !== "working-directory").flatMap(({ invocations }) => invocations);
  const missingScripts = missingPackageScripts(
    [...countedInvocations, ...rootInvocations],
    bindings,
    check.invocation_grammar
  );
  if (missingScripts.length > 0) {
    notes.push(
      `package script(s) invoked in CI but not found in the root package.json, so their commands could not be inspected: ${limitedList(missingScripts, ciMissingScriptLimit)}`
    );
  }
  return notes.length > 0 ? `. Not counted: ${notes.join("; ")}` : "";
}
function ciSplitMatchNote(check, matches3) {
  if (matches3.aggregate < check.min_tools) return null;
  if (check.tool_match_mode === "same-execution") {
    if (matches3.strongestExecution >= check.min_tools) return null;
    return `recognized command classes are split across separate jobs or trigger events (aggregate ${matches3.aggregate}/${check.tools.length}); this benchmark version requires ${check.min_tools} in one job for one event`;
  }
  if (check.tool_match_mode !== "same-workflow") return null;
  if (Math.max(matches3.strongestExecution, matches3.strongestWorkflow ?? 0) >= check.min_tools) {
    return null;
  }
  const requirements = [
    ...check.job_required_tools,
    ...check.job_requires_pinned_runtime ? ["a pinned runtime"] : []
  ];
  const ineligible = (matches3.ineligibleJobs ?? 0) > 0 ? `; ${matches3.ineligibleJobs} job(s) could not contribute because they do not each prove ${requirements.join(", ")}` : "";
  return `recognized command classes are split across separate workflow files, trigger events or jobs that cannot combine (aggregate ${matches3.aggregate}/${check.tools.length})${ineligible}`;
}
function limitedList(items, limit) {
  const shown = items.slice(0, limit).join(", ");
  return items.length > limit ? `${shown} and ${items.length - limit} more` : shown;
}
function missingPackageScripts(invocations, bindings, grammar) {
  const missing = /* @__PURE__ */ new Set();
  for (const invocation of invocations) {
    if (invocation.kind !== "command") continue;
    const statements = shellStatements(invocation.value, false, true);
    for (const fragment of statements.flatMap((statement) => statement.split(/&&|\|\|/))) {
      const tokens = fragment.trim().replace(/^(?:[a-z_][a-z0-9_]*=[^\s]+\s+)*/i, "").split(/\s+/).filter(Boolean);
      if (["cd", "pushd"].includes(tokens[0] ?? "")) break;
      if (tokens.some(isPackageContextSwitch)) continue;
      tokens.forEach((token, executableIndex) => {
        if (!["bun", "npm", "pnpm", "yarn"].includes(executableIdentity(token))) return;
        if (!isSupportedExecutablePosition(tokens, executableIndex, grammar)) return;
        const command = tokens.slice(executableIndex);
        if (isBunNativeTest(command)) return;
        const packageInvocation = packageScriptInvocation(command);
        if (packageInvocation && !bindings.packageScripts.has(packageInvocation.task)) {
          missing.add(packageInvocation.task);
        }
      });
    }
  }
  return [...missing].sort((left, right) => left.localeCompare(right));
}
var packageContextSwitches = /* @__PURE__ */ new Set([
  "-c",
  "-f",
  "-r",
  "-w",
  "-ws",
  "--cwd",
  "--dir",
  "--filter",
  "--prefix",
  "--recursive",
  "--workspace",
  "--workspaces",
  "workspace",
  "workspaces"
]);
function isBunNativeTest(tokens) {
  if (executableIdentity(tokens[0] ?? "") !== "bun") return false;
  return tokens.slice(1).find((token) => !token.startsWith("-"))?.toLowerCase() === "test";
}
function isPackageContextSwitch(token) {
  const option = token.toLowerCase().split("=")[0] ?? "";
  return packageContextSwitches.has(option);
}
function recordCiExclusion(sink, reason, location, invocations) {
  if (!sink || invocations.length === 0) return;
  sink.exclusions.push({ reason, location: `${sink.path}: ${location}`, invocations });
}
function githubPotentialStepInvocations(stepValue, executionGroup) {
  const step = asRecord2(stepValue);
  if (!step || githubCheckoutDisposition(step)) return [];
  const invocations = [];
  if (typeof step.uses === "string") {
    invocations.push({ kind: "action", value: step.uses, executionGroup });
  }
  if (typeof step.run === "string") {
    invocations.push({ kind: "command", value: step.run, executionGroup, failFast: true });
  }
  return invocations;
}
function githubPotentialJobInvocations(jobValue, executionGroup) {
  const job = asRecord2(jobValue);
  if (!job) return [];
  return asArray(job.steps).flatMap((step) => githubPotentialStepInvocations(step, executionGroup));
}
function githubStepLabel(step, index) {
  return typeof step.name === "string" && step.name.trim().length > 0 ? `step "${step.name.trim().replace(/\s+/g, " ")}"` : `step ${index + 1}`;
}
async function repositoryCommandBindings(context, tools) {
  const commandPaths = [
    ...new Set(
      tools.flatMap(
        ({ commands }) => commands.flatMap(({ argument_groups, repository_executables }) => [
          ...repository_executables.map(normalizeCommandPath),
          ...argument_groups.flatMap(
            (arguments_) => arguments_.filter(isRepositoryCommandPath).map(normalizeCommandPath)
          )
        ])
      )
    )
  ];
  const commandSources = new Map(
    (await readSearchableFiles(context, commandPaths, void 0, true)).map(({ path, text }) => [
      normalizeCommandPath(path),
      text
    ])
  );
  const availableCommandPaths = new Set(commandSources.keys());
  const packageFile = (await readSearchableFiles(context, ["package.json"], void 0, true)).find(
    ({ path }) => path === "package.json"
  );
  if (!packageFile) return { availableCommandPaths, commandSources, packageScripts: /* @__PURE__ */ new Map() };
  try {
    const document = asRecord2(JSON.parse(packageFile.text));
    const scripts = asRecord2(document?.scripts);
    return {
      availableCommandPaths,
      commandSources,
      packageScripts: new Map(
        Object.entries(scripts ?? {}).filter((entry) => typeof entry[1] === "string").map(([name, command]) => [name, command])
      )
    };
  } catch {
    return { availableCommandPaths, commandSources, packageScripts: /* @__PURE__ */ new Map() };
  }
}
function isRepositoryCommandPath(value) {
  return /(?:^|\/)scripts?\/|^\.{1,2}\/.+/i.test(value);
}
function normalizeCommandPath(value) {
  return value.replace(/^\.\//, "");
}
function ciIntegrationInvocations(provider, text, sink, githubOptions = emptyGithubCiOptions) {
  try {
    const document = asRecord2(parse5(text, { maxAliasCount: 50 }));
    if (!document) return [];
    if (provider === "github-actions") {
      return githubIntegrationInvocations(document, sink, githubOptions);
    }
    if (provider === "gitlab-ci") return gitlabIntegrationInvocations(document);
    return azureIntegrationInvocations(document);
  } catch {
    return [];
  }
}
function githubIntegrationInvocations(document, sink, options = emptyGithubCiOptions) {
  const jobs = asRecord2(document.jobs);
  const potentialWorkflowInvocations = () => Object.entries(jobs ?? {}).flatMap(
    ([name, job]) => githubPotentialJobInvocations(job, `github:${name}`)
  );
  const events = githubIntegrationTriggers(document.on);
  if (events.size === 0) {
    recordCiExclusion(sink, "integration-trigger", "workflow", potentialWorkflowInvocations());
    return [];
  }
  if (!jobs) return [];
  const workflowDefaults = githubRunDefaults(document.defaults);
  if (!workflowDefaults.valid) {
    recordCiExclusion(sink, "run-defaults", "workflow", potentialWorkflowInvocations());
    return [];
  }
  return Object.entries(jobs).flatMap(
    ([name, job]) => githubJobInvocations(job, events, workflowDefaults, `github:${name}`, sink, name, options)
  );
}
function githubJobInvocations(value, parentEvents, workflowDefaults, executionGroup, sink, jobName = executionGroup, options = emptyGithubCiOptions) {
  const job = asRecord2(value);
  if (!job) return [];
  const jobLocation = `job ${jobName}`;
  const excludeJob = (reason) => {
    recordCiExclusion(
      sink,
      reason,
      jobLocation,
      githubPotentialJobInvocations(job, executionGroup)
    );
    return [];
  };
  if (isDisabledCiNode(job)) return excludeJob("job-disabled");
  const jobCondition = githubConditionEvents(job.if, parentEvents);
  if (!jobCondition.certain || jobCondition.events.size === 0) return excludeJob("job-condition");
  const events = jobCondition.events;
  const steps = asArray(job.steps);
  if (steps.length === 0 || !hasGithubRunner(job["runs-on"])) return excludeJob("job-shape");
  const jobDefaults = githubRunDefaults(job.defaults);
  if (!jobDefaults.valid) return excludeJob("run-defaults");
  const runDefaults = mergeGithubRunDefaults(workflowDefaults, jobDefaults);
  const checkoutEvents = /* @__PURE__ */ new Set();
  const priorSteps = [];
  return steps.flatMap((stepValue, stepIndex) => {
    const step = asRecord2(stepValue);
    if (!step) return [];
    const cacheGuard = githubCacheMissGuard(step.if, priorSteps, options, events);
    const condition = cacheGuard === "qualified" ? { certain: true, events: new Set(events) } : githubConditionEvents(step.if, events);
    priorSteps.push({
      step,
      unconditional: !isDisabledCiNode(step) && condition.certain && [...events].every((event) => condition.events.has(event))
    });
    const checkout = githubCheckoutDisposition(step);
    if (checkout) {
      if (checkout === "preserve") return [];
      const affectedEvents = condition.certain ? condition.events : events;
      affectedEvents.forEach((event) => {
        if (condition.certain && !isDisabledCiNode(step) && checkout === "target") {
          checkoutEvents.add(event);
        } else checkoutEvents.delete(event);
      });
      return [];
    }
    const stepLocation = `${jobLocation}, ${githubStepLabel(step, stepIndex)}`;
    const excludeStep = (reason) => {
      recordCiExclusion(
        sink,
        reason,
        stepLocation,
        githubPotentialStepInvocations(step, executionGroup)
      );
      return [];
    };
    if (isDisabledCiNode(step)) return excludeStep("step-disabled");
    if (cacheGuard === "unqualified") return excludeStep("cache-guard");
    if (!condition.certain) return excludeStep("step-condition");
    const stepEvents = condition.events;
    if (stepEvents.size === 0) return excludeStep("step-condition");
    const executableEvents = new Set([...stepEvents].filter((event) => checkoutEvents.has(event)));
    if (executableEvents.size === 0) return excludeStep("checkout");
    return githubStepInvocations(
      step,
      runDefaults.workingDirectory,
      runDefaults.shell,
      job["runs-on"],
      executionGroup,
      executableEvents,
      (reason) => {
        recordCiExclusion(
          sink,
          reason,
          stepLocation,
          githubPotentialStepInvocations(step, executionGroup).filter(
            ({ kind }) => kind === "command"
          )
        );
      }
    );
  });
}
function hasGithubRunner(value) {
  if (typeof value === "string") return value.trim().length > 0;
  return Array.isArray(value) && value.some((entry) => typeof entry === "string" && entry.length > 0);
}
function githubCheckoutDisposition(step) {
  if (typeof step.uses !== "string") return null;
  if (!/^actions\/checkout@[^@\s]+$/i.test(step.uses.trim())) return null;
  if (step.run !== void 0) return "replace";
  if (step.with === void 0) return "target";
  const inputs = asRecord2(step.with);
  if (!inputs) return "replace";
  if (Object.hasOwn(inputs, "path")) {
    return githubCheckoutPathIsSeparate(inputs.path) ? "preserve" : "replace";
  }
  return ["filter", "path", "ref", "repository", "sparse-checkout"].some(
    (field) => Object.hasOwn(inputs, field)
  ) ? "replace" : "target";
}
function githubCheckoutPathIsSeparate(value) {
  if (typeof value !== "string") return false;
  const normalized = value.trim();
  if (normalized.length === 0 || githubWorkingDirectoryIsRoot(normalized) || normalized.includes("${{") || normalized.startsWith("/") || /^[a-z]:[\\/]/i.test(normalized)) {
    return false;
  }
  return !normalized.split(/[\\/]+/).includes("..");
}
function githubStepInvocations(value, defaultWorkingDirectory, defaultShell, runner, executionGroup, events, excludeCommand) {
  const step = asRecord2(value);
  if (!step || isDisabledCiNode(step)) return [];
  if (step.uses !== void 0 && step.run !== void 0) return [];
  const baseAction = invocationFromField(step, "uses", "action", executionGroup);
  const actionInputs = asRecord2(step.with);
  const action = baseAction && actionInputs ? { ...baseAction, inputs: actionInputs } : baseAction;
  const shell = githubShellSemantics(step.shell ?? defaultShell, runner);
  const atRoot = githubWorkingDirectoryIsRoot(step["working-directory"] ?? defaultWorkingDirectory);
  const command = atRoot && shell.supported ? invocationFromField(step, "run", "command", executionGroup, shell.failFast) : null;
  if (!command && typeof step.run === "string") {
    const configuredShell = step.shell ?? defaultShell;
    const shellReason = configuredShell === void 0 ? "shell" : "explicit-shell";
    excludeCommand?.(atRoot ? shellReason : "working-directory");
  }
  const invocations = [action, command].filter(
    (invocation) => invocation !== null
  );
  return [...events].flatMap(
    (event) => invocations.map((invocation) => ({
      ...invocation,
      executionGroup: `${executionGroup}:event-${event}`
    }))
  );
}
function invocationFromField(node, field, kind, executionGroup, failFast) {
  const value = node[field];
  return typeof value === "string" ? {
    kind,
    value,
    executionGroup,
    ...kind === "command" && failFast !== void 0 ? { failFast } : {}
  } : null;
}
function gitlabIntegrationInvocations(document) {
  if (document.include !== void 0) return [];
  if (document.before_script !== void 0) return [];
  if (!validGitlabWorkflowShape(document.workflow)) return [];
  const workflow = asRecord2(document.workflow);
  const hasWorkflowRules = asArray(workflow?.rules).length > 0;
  const workflowAllowsMergeRequests = hasGitlabMergeRequestRule(workflow?.rules);
  if (hasWorkflowRules && !workflowAllowsMergeRequests) return [];
  if (hasRiskyGitlabDefaults(document.default)) return [];
  return Object.entries(document).flatMap(
    ([name, value]) => gitlabJobInvocations(name, value, workflowAllowsMergeRequests, document.variables)
  );
}
function validGitlabWorkflowShape(value) {
  if (value === void 0) return true;
  const workflow = asRecord2(value);
  return workflow !== null && (workflow.rules === void 0 || Array.isArray(workflow.rules));
}
function gitlabJobInvocations(name, value, workflowAllowsMergeRequests, globalVariables) {
  if (name.startsWith(".") || gitlabReservedKeys.has(name)) return [];
  const job = asRecord2(value);
  if (!job || isDisabledCiNode(job)) return [];
  if (job.rules !== void 0 && !Array.isArray(job.rules)) return [];
  if (job.before_script !== void 0 || job.extends !== void 0 || job.inherit !== void 0 || job.except !== void 0) {
    return [];
  }
  if (!isSupportedBlockingGitlabWhen(job.when)) return [];
  if (!gitlabRepositoryAvailable(globalVariables, job.variables)) return [];
  const hasJobTriggerRules = asArray(job.rules).length > 0 || job.only !== void 0;
  const jobAllowsMergeRequests = hasGitlabMergeRequestRule(job.rules) || hasUnconditionallyNamedTrigger(job.only, ["merge_requests"]);
  if (hasJobTriggerRules ? !jobAllowsMergeRequests : !workflowAllowsMergeRequests) return [];
  return stringValues(job.script).map((command) => ({
    executionGroup: `gitlab:${name}`,
    kind: "command",
    value: command
  }));
}
function isSupportedBlockingGitlabWhen(value) {
  return value === void 0 || typeof value === "string" && ["always", "on_success"].includes(value.toLowerCase());
}
function gitlabRepositoryAvailable(globalValue, jobValue) {
  const globalVariables = asRecord2(globalValue);
  const jobVariables = asRecord2(jobValue);
  const strategy = effectiveCiVariable(jobVariables, globalVariables, "GIT_STRATEGY");
  const checkout = effectiveCiVariable(jobVariables, globalVariables, "GIT_CHECKOUT");
  if (checkout === false || typeof checkout === "string" && checkout.toLowerCase() === "false") {
    return false;
  }
  return strategy === void 0 || typeof strategy === "string" && ["clone", "fetch"].includes(strategy.toLowerCase());
}
function effectiveCiVariable(primary, fallback, name) {
  const keys = [name, name.toLowerCase()];
  for (const source of [primary, fallback]) {
    if (!source) continue;
    for (const key of keys) {
      if (Object.hasOwn(source, key)) return source[key];
    }
  }
  return void 0;
}
function hasRiskyGitlabDefaults(value) {
  if (value === void 0) return false;
  const defaults = asRecord2(value);
  if (!defaults) return true;
  if (Object.hasOwn(defaults, "allow_failure") && defaults.allow_failure !== false) return true;
  return ["before_script", "except", "only", "rules", "script", "when"].some(
    (key) => Object.hasOwn(defaults, key)
  );
}
function azureIntegrationInvocations(document) {
  if (!hasAzurePullRequestTrigger(document.pr)) return [];
  return collectAzureInvocations(document, "root", "azure:root");
}
function collectAzureInvocations(node, kind, executionGroup) {
  if (isDisabledCiNode(node) || azurePullRequestCondition(node.condition) !== "allow") return [];
  if (kind === "step") return azureStepInvocations(node, executionGroup);
  if (kind === "stage") return azureChildInvocations(node.jobs, "job", executionGroup);
  if (kind === "job") return azureStepsInvocations(node.steps, executionGroup);
  const rootCollections = [
    { kind: "stage", value: node.stages },
    { kind: "job", value: node.jobs },
    { kind: "step", value: node.steps }
  ].filter((collection2) => collection2.value !== void 0);
  if (rootCollections.length !== 1) return [];
  const collection = rootCollections[0];
  if (!collection) return [];
  return collection.kind === "step" ? azureStepsInvocations(collection.value, executionGroup) : azureChildInvocations(collection.value, collection.kind, executionGroup);
}
function azureChildInvocations(value, kind, parentGroup) {
  return asArray(value).flatMap((childValue, index) => {
    const child = asRecord2(childValue);
    return child ? collectAzureInvocations(child, kind, `${parentGroup}:${kind}-${index}`) : [];
  });
}
function azureStepInvocations(node, executionGroup) {
  const commandFields = ["script", "bash", "pwsh", "powershell"].filter(
    (field) => typeof node[field] === "string"
  );
  if (commandFields.length !== 1 || !azureWorkingDirectoryIsRoot(node.workingDirectory)) return [];
  const commandField = commandFields[0] ?? "";
  const value = node[commandField];
  return [
    {
      executionGroup,
      kind: "command",
      value,
      failFast: azureScriptIsFailFast(value, commandField)
    }
  ];
}
function azureScriptIsFailFast(value, commandField) {
  if (["pwsh", "powershell"].includes(commandField)) {
    return value.split(/\r?\n/).some((line) => /^\s*\$erroractionpreference\s*=\s*['"]stop['"]\s*$/i.test(line));
  }
  return value.split(/\r?\n/).some((line) => /^\s*set\s+(?:-e(?:o\s+pipefail)?|-o\s+errexit)\s*$/i.test(line));
}
function azureWorkingDirectoryIsRoot(value) {
  if (value === void 0) return true;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase().replace(/\s+/g, "");
  return [
    ".",
    "./",
    "$(build.repository.localpath)",
    "$(build.sourcesdirectory)",
    "$(pipeline.workspace)/s",
    "$(system.defaultworkingdirectory)"
  ].includes(normalized);
}
function azureStepsInvocations(value, executionGroup) {
  const steps = asArray(value);
  let repositoryAvailable = !steps.some((stepValue) => {
    const step = asRecord2(stepValue);
    return step !== null && Object.hasOwn(step, "checkout");
  });
  return steps.flatMap((stepValue) => {
    const step = asRecord2(stepValue);
    if (!step) return [];
    const condition = azurePullRequestCondition(step.condition);
    if (Object.hasOwn(step, "checkout")) {
      if (condition === "unknown") repositoryAvailable = false;
      else if (condition === "allow") {
        repositoryAvailable = !isDisabledCiNode(step) && typeof step.checkout === "string" && step.checkout.toLowerCase() === "self";
      }
      return [];
    }
    if (condition !== "allow" || isDisabledCiNode(step)) return [];
    return repositoryAvailable ? azureStepInvocations(step, executionGroup) : [];
  });
}
function hasNamedTrigger(value, names) {
  if (typeof value === "string") return names.includes(value.toLowerCase());
  if (Array.isArray(value)) {
    return value.some((entry) => typeof entry === "string" && names.includes(entry.toLowerCase()));
  }
  const record2 = asRecord2(value);
  if (!record2) return false;
  if (names.some((name) => Object.hasOwn(record2, name))) return true;
  return Object.hasOwn(record2, "refs") && hasNamedTrigger(record2.refs, names);
}
function hasUnconditionallyNamedTrigger(value, names) {
  if (typeof value === "string" || Array.isArray(value)) return hasNamedTrigger(value, names);
  const record2 = asRecord2(value);
  if (!record2 || Object.keys(record2).some((key) => key !== "refs")) return false;
  return hasNamedTrigger(record2.refs, names);
}
function githubIntegrationTriggers(value) {
  return new Set(
    ["pull_request", "merge_group"].filter((name) => githubTriggerAllowsIntegration(value, name))
  );
}
function githubTriggerAllowsIntegration(value, name) {
  if (typeof value === "string" || Array.isArray(value)) return hasNamedTrigger(value, [name]);
  const triggers = asRecord2(value);
  if (!triggers || !Object.hasOwn(triggers, name)) return false;
  const configuration = triggers[name];
  if (configuration === null || configuration === void 0) return true;
  const trigger = asRecord2(configuration);
  if (!trigger) return false;
  if (["paths", "paths-ignore"].some((key) => Object.hasOwn(trigger, key))) return false;
  if (trigger.types === void 0) return true;
  const types = new Set(stringValues(trigger.types).map((type) => type.toLowerCase()));
  const requiredTypes = name === "pull_request" ? ["opened", "reopened", "synchronize"] : ["checks_requested"];
  return requiredTypes.every((type) => types.has(type));
}
function stepIndexById(steps, id) {
  return steps.findIndex(({ step }) => typeof step.id === "string" && step.id.trim() === id);
}
function githubCacheMissGuard(value, priorSteps, options, events) {
  if (options.cacheGuards.length === 0 || typeof value !== "string" || events.size === 0) {
    return null;
  }
  const expression = /^\s*(?:\$\{\{\s*)?steps\.([a-z0-9_-]+)\.outputs\.([a-z0-9_-]+)\s*!=\s*(['"])true\3\s*(?:\}\}\s*)?$/i.exec(
    value
  );
  if (!expression) return null;
  const [, stepId = "", output = ""] = expression;
  const cacheIndex = stepIndexById(priorSteps, stepId);
  const prior = priorSteps[cacheIndex];
  if (!prior?.unconditional || typeof prior.step.uses !== "string") return "unqualified";
  const identity = actionIdentity(prior.step.uses);
  const inputs = asRecord2(prior.step.with);
  if (!inputs) return "unqualified";
  const qualifies = options.cacheGuards.filter(
    ({ action, hit_output: hitOutput }) => action.toLowerCase() === identity && hitOutput.toLowerCase() === output.toLowerCase()
  ).some((guard) => githubCacheStepQualifies(guard, inputs, cacheIndex, priorSteps, options));
  return qualifies ? "qualified" : "unqualified";
}
function githubCacheStepQualifies(guard, inputs, cacheIndex, priorSteps, options) {
  if (guard.lookup_only_input && githubInputIsEnabled(inputs[guard.lookup_only_input])) {
    return false;
  }
  const paths = inputs[guard.path_input];
  const key = inputs[guard.key_input];
  if (typeof paths !== "string" || typeof key !== "string") return false;
  const restoresInstalledTree = paths.split(/\r?\n/).map((entry) => trimTrailingSlashes(entry.trim().replace(/^\.\//, ""))).some(
    (entry) => guard.installed_paths.some((installed) => entry === installed || entry === `**/${installed}`)
  );
  const hashedFiles = githubHashedFiles(key);
  const keyedOnLockfile = hashedFiles.some((file) => guard.lockfiles.includes(file));
  const keyedOnRuntime = hashedFiles.some(
    (file) => guard.runtime_files.includes(file) && priorSteps.some((prior) => setsUpRuntimeFrom(prior, file, options))
  ) || githubStepOutputReferences(key).some(({ stepId: setupId, output: setupOutput }) => {
    const setupIndex = stepIndexById(priorSteps, setupId);
    if (setupIndex < 0 || setupIndex >= cacheIndex) return false;
    return runtimeSetup(priorSteps[setupIndex], options)?.version_outputs.some(
      (candidate) => candidate.toLowerCase() === setupOutput
    );
  });
  return restoresInstalledTree && keyedOnLockfile && keyedOnRuntime;
}
function runtimeSetup(prior, options) {
  if (!prior?.unconditional || typeof prior.step.uses !== "string") return void 0;
  const identity = actionIdentity(prior.step.uses);
  return options.runtimeSetups.find(({ action }) => action.toLowerCase() === identity);
}
function setsUpRuntimeFrom(prior, file, options) {
  const setup = runtimeSetup(prior, options);
  const inputs = asRecord2(prior.step.with);
  if (!setup || !inputs || setup.version_inputs.some((input) => inputs[input] !== void 0)) {
    return false;
  }
  return setup.version_file_inputs.some((input) => {
    const value = inputs[input];
    return typeof value === "string" && value.trim().replace(/^\.\//, "") === file;
  });
}
function githubInputIsEnabled(value) {
  if (value === true) return true;
  return typeof value === "string" && value.trim().toLowerCase() !== "false";
}
var githubLiteral = `'(?:[^']|'')*'`;
function githubExpressions(value) {
  const expression = new RegExp(String.raw`\$\{\{((?:${githubLiteral}|[^'}])*)\}\}`, "g");
  return [...value.matchAll(expression)].map((match) => match[1] ?? "").filter((body) => !/[&|!=<>]/.test(body.replace(new RegExp(githubLiteral, "g"), "")));
}
function githubExpressionMatches(value, pattern) {
  return githubExpressions(value).flatMap(
    (body) => [...body.matchAll(new RegExp(`${githubLiteral}|${pattern}`, "gi"))].filter(
      ([text]) => !text.startsWith("'")
    )
  );
}
function githubHashedFiles(key) {
  const calls = githubExpressionMatches(
    key,
    String.raw`\bhashfiles\s*\(((?:${githubLiteral}|[^')])*)\)`
  );
  return calls.flatMap(
    ([, files = ""]) => (files.match(new RegExp(githubLiteral, "g")) ?? []).map((literal) => literal.slice(1, -1)).map((file) => file.replace(/^(?:\*\*\/)+/, "").replace(/^\.\//, "")).filter((file) => file.length > 0 && !/[*?[\]{}]/.test(file))
  );
}
function githubStepOutputReferences(key) {
  return githubExpressionMatches(
    key,
    String.raw`\bsteps\.([a-z0-9_-]+)\.outputs\.([a-z0-9_-]+)`
  ).map(([, stepId = "", output = ""]) => ({ stepId, output: output.toLowerCase() }));
}
function githubConditionEvents(value, parentEvents) {
  if (value === void 0 || value === true) {
    return { certain: true, events: new Set(parentEvents) };
  }
  if (value === false) return { certain: true, events: /* @__PURE__ */ new Set() };
  if (typeof value !== "string") return { certain: false, events: /* @__PURE__ */ new Set() };
  return githubStringConditionEvents(value, parentEvents);
}
function githubStringConditionEvents(value, parentEvents) {
  const condition = value.toLowerCase();
  const normalized = condition.replace(/[\s${}]/g, "");
  if (!condition.includes("github.event_name")) {
    return githubStatusConditionEvents(normalized, parentEvents);
  }
  const equals = [...condition.matchAll(/github\.event_name\s*==\s*['"]([^'"]+)['"]/g)].map(
    (match) => match[1] ?? ""
  );
  const excludes = [...condition.matchAll(/github\.event_name\s*!=\s*['"]([^'"]+)['"]/g)].map(
    (match) => match[1] ?? ""
  );
  if (equals.length === 0 && excludes.length === 0) {
    return { certain: false, events: /* @__PURE__ */ new Set() };
  }
  const unsupported = condition.replace(/github\.event_name\s*(?:==|!=)\s*['"][^'"]+['"]/g, "").replaceAll("!cancelled()", "").replace(/\b(?:always|success)\(\)/g, "").replace(/[\s${}()&|]/g, "");
  if (unsupported.length > 0) return { certain: false, events: /* @__PURE__ */ new Set() };
  const hasConjunction = condition.includes("&&");
  const hasDisjunction = condition.includes("||");
  if (hasConjunction && hasDisjunction) return { certain: false, events: /* @__PURE__ */ new Set() };
  if (new Set(equals).size > 1 && !hasDisjunction) {
    return { certain: true, events: /* @__PURE__ */ new Set() };
  }
  const candidates = equals.length > 0 ? equals.filter((event) => parentEvents.has(event)) : [...parentEvents];
  return {
    certain: true,
    events: new Set(candidates.filter((event) => !excludes.includes(event)))
  };
}
function githubStatusConditionEvents(normalized, parentEvents) {
  if (["true", "always()", "success()", "!cancelled()"].includes(normalized)) {
    return { certain: true, events: new Set(parentEvents) };
  }
  if (["false", "never"].includes(normalized)) return { certain: true, events: /* @__PURE__ */ new Set() };
  return { certain: false, events: /* @__PURE__ */ new Set() };
}
function hasGitlabMergeRequestRule(value) {
  for (const ruleValue of asArray(value)) {
    const disposition = gitlabMergeRequestRuleDisposition(ruleValue);
    if (disposition === "unsupported") return false;
    if (disposition === "skip") continue;
    return disposition === "allow";
  }
  return false;
}
function gitlabMergeRequestRuleDisposition(value) {
  const rule = asRecord2(value);
  if (!rule || Object.keys(rule).some((key) => !supportedGitlabRuleKeys.has(key))) {
    return "unsupported";
  }
  const applies = gitlabRuleAppliesToMergeRequest(rule.if);
  if (applies === null) return "unsupported";
  if (!applies) return "skip";
  if (!isSupportedBlockingGitlabRule(rule)) return "deny";
  return "allow";
}
function gitlabRuleAppliesToMergeRequest(value) {
  if (value === void 0) return true;
  if (typeof value !== "string") return null;
  const comparison = /^\s*\$?ci_pipeline_source\s*(==|!=)\s*['"]([^'"]+)['"]\s*$/i.exec(value);
  if (!comparison) return null;
  const event = comparison[2]?.toLowerCase();
  return comparison[1] === "==" ? event === "merge_request_event" : event !== "merge_request_event";
}
function isSupportedBlockingGitlabRule(rule) {
  if (isDisabledCiNode(rule)) return false;
  if (rule.when === void 0) return true;
  return typeof rule.when === "string" && ["always", "on_success"].includes(rule.when.toLowerCase());
}
function hasAzurePullRequestTrigger(value) {
  if (value === false || value === null || value === void 0) return false;
  if (typeof value === "string") return !["none", "false"].includes(value.toLowerCase());
  if (Array.isArray(value)) return value.length > 0;
  const trigger = asRecord2(value);
  if (!trigger) return false;
  if (Object.hasOwn(trigger, "paths")) return false;
  const branches = asRecord2(trigger.branches);
  if (!branches) return true;
  const include = stringValues(branches.include).map((branch) => branch.toLowerCase());
  const exclude = stringValues(branches.exclude).map((branch) => branch.toLowerCase());
  if (exclude.includes("*")) return false;
  if (include.length > 0) return include.some((branch) => !["none", "false"].includes(branch));
  return true;
}
function azurePullRequestCondition(value) {
  if (value === void 0 || value === true) return "allow";
  if (value === false) return "deny";
  if (typeof value !== "string") return "unknown";
  const condition = value.toLowerCase().replace(/\s+/g, "");
  if (["always()", "succeeded()", "succeededorfailed()"].includes(condition)) return "allow";
  const direct = azureReasonComparison(condition);
  if (direct !== null) return direct ? "allow" : "deny";
  const conjunction = /^and\((?:always|succeeded|succeededorfailed)\(\),(.+)\)$/.exec(condition);
  if (!conjunction) return "unknown";
  const nested = azureReasonComparison(conjunction[1] ?? "");
  if (nested === null) return "unknown";
  return nested ? "allow" : "deny";
}
function azureReasonComparison(condition) {
  const comparison = /^(eq|ne)\(variables\[['"]build\.reason['"]\],['"]([^'"]+)['"]\)$/.exec(
    condition
  );
  if (!comparison) return null;
  const equalsPullRequest = comparison[2] === "pullrequest";
  return comparison[1] === "eq" ? equalsPullRequest : !equalsPullRequest;
}
function isDisabledCiNode(node) {
  if (node.enabled === false || configuredNonBlocking(node, ["allow_failure"]) || configuredNonBlocking(node, ["continue-on-error", "continueonerror", "continueOnError"])) {
    return true;
  }
  if (typeof node.when === "string" && ["never", "manual"].includes(node.when.toLowerCase())) {
    return true;
  }
  return [node.if, node.condition].some((condition) => {
    if (condition === false) return true;
    if (typeof condition !== "string") return false;
    const normalized = condition.toLowerCase().replace(/[\s${}]/g, "");
    return normalized === "false" || normalized === "0" || normalized === "never";
  });
}
function configuredNonBlocking(node, fields) {
  return fields.some((field) => Object.hasOwn(node, field) && node[field] !== false);
}
function invocationMatchesTool(invocation, tool, bindings, grammar) {
  if (invocation.kind === "action") {
    const action = /^([^@\s]+)@([^@\s]+)$/.exec(invocation.value.trim());
    if (!action) return false;
    const identity = action[1]?.toLowerCase() ?? "";
    return tool.actions.some((action2) => action2.toLowerCase() === identity);
  }
  return commandTextMatchesTool(
    invocation.value,
    tool,
    bindings,
    /* @__PURE__ */ new Set(),
    grammar,
    invocation.failFast ?? false
  );
}
function commandTextMatchesTool(value, tool, bindings, visitedScripts, grammar, failFast = false) {
  return shellStatements(value, tool.requires_final_exit_status, failFast).some((statement) => {
    if (statement.includes("||") || /(^|[^|])\|(?!\|)/.test(statement) || /(^|[^&])&(?!&)/.test(statement)) {
      return false;
    }
    const commands = statement.split("&&").map((command) => command.trim());
    for (const rawCommand of commands) {
      const command = rawCommand.replace(/^(?:[a-z_][a-z0-9_]*=[^\s]+\s+)*/i, "").trim();
      if (/^(?:false|exit)(?:\s|$)/i.test(command)) return false;
      if (/^(?:cd|chdir|pushd|popd|set-location)\b/i.test(command)) return false;
      if (missingPackageTaskPreventsContinuation(command, bindings, grammar)) return false;
      if (commandMatchesTool(command, tool, bindings, visitedScripts, grammar)) return true;
    }
    return false;
  });
}
function missingPackageTaskPreventsContinuation(command, bindings, grammar) {
  const tokens = command.split(/\s+/).filter(Boolean);
  return tokens.some((token, executableIndex) => {
    if (!["bun", "npm", "pnpm", "yarn"].includes(executableIdentity(token))) return false;
    if (!isSupportedExecutablePosition(tokens, executableIndex, grammar)) return false;
    const invocation = packageScriptInvocation(tokens.slice(executableIndex));
    return invocation !== null && !bindings.packageScripts.has(invocation.task);
  });
}
function commandMatchesTool(command, tool, bindings, visitedScripts, grammar) {
  if (!command || /^(?:echo|printf|write-host|write-output|cat|grep|rg|sed|awk)\b/i.test(command)) {
    return false;
  }
  const tokens = command.split(/\s+/).filter(Boolean);
  if (tokens.some(isNonExecutingCommandArgument)) return false;
  const packageMatch = packageScriptMatchesTool(tokens, tool, bindings, visitedScripts, grammar);
  if (packageMatch !== null) return packageMatch;
  return tokens.some(
    (token, executableIndex) => (tool.standalone_executables.some(
      (executable) => unqualifiedExecutableTokenMatches(token, executable)
    ) || tool.commands.some(
      (signature) => commandExecutableTokenMatches(token, signature, bindings)
    )) && executablePositionMatchesTool(
      tokens,
      executableIndex,
      tool,
      bindings,
      visitedScripts,
      grammar
    )
  );
}
function commandExecutableTokenMatches(token, signature, bindings) {
  if (!/[\\/]/.test(token) && !token.startsWith(".")) {
    return signature.executables.some(
      (executable) => unqualifiedExecutableTokenMatches(token, executable)
    );
  }
  const path = normalizeCommandPath(token);
  if (!bindings.availableCommandPaths.has(path)) return false;
  return signature.repository_executables.some(
    (candidate) => normalizeCommandPath(candidate) === path
  );
}
function unqualifiedExecutableTokenMatches(token, executable) {
  if (/[\\/]/.test(token) || token.startsWith(".")) return false;
  return executableIdentity(token) === executable.toLowerCase();
}
function executablePositionMatchesTool(tokens, executableIndex, tool, bindings, visitedScripts, grammar) {
  if (!isSupportedExecutablePosition(tokens, executableIndex, grammar)) return false;
  const wrappedPackageMatch = packageScriptMatchesTool(
    tokens.slice(executableIndex),
    tool,
    bindings,
    visitedScripts,
    grammar
  );
  if (wrappedPackageMatch !== null) return wrappedPackageMatch;
  const arguments_ = tokens.slice(executableIndex + 1).map(normalizeCommandArgument);
  const executableToken = tokens[executableIndex] ?? "";
  if (hasProhibitedArguments(tool, arguments_)) return false;
  if (tool.standalone_executables.some(
    (standalone) => unqualifiedExecutableTokenMatches(executableToken, standalone)
  ))
    return true;
  return tool.commands.filter((signature) => commandExecutableTokenMatches(executableToken, signature, bindings)).some((signature) => commandSignatureMatches(signature, arguments_, bindings));
}
function isNonExecutingCommandArgument(value) {
  const normalized = value.toLowerCase();
  return nonExecutingCommandArguments.has(normalized) || normalized.startsWith("--help=") || normalized.startsWith("--version=");
}
function packageScriptMatchesTool(tokens, tool, bindings, visitedScripts, grammar) {
  const managerToken = tokens[0] ?? "";
  if (/[\\/]/.test(managerToken) || managerToken.startsWith(".")) return null;
  const manager = executableIdentity(managerToken);
  if (!["bun", "npm", "pnpm", "yarn"].includes(manager)) return null;
  if (tokens.slice(1).some(isPackageContextOption)) return false;
  const invocation = packageScriptInvocation(tokens);
  if (!invocation) {
    if (manager !== "npm" || isPackageExecutionWrapper(tokens)) return null;
    const arguments_ = tokens.slice(1);
    const subcommand = arguments_[skipPackageOptions(arguments_, 0)]?.toLowerCase() ?? "";
    return packageManagerDirectToolCommands.get(manager)?.has(subcommand) ? null : false;
  }
  if (invocation.manager === "bun" && invocation.task === "test") return null;
  if (invocation.hasForwardedArguments) return false;
  if (visitedScripts.has(invocation.task) || visitedScripts.size >= 4) return false;
  const script = bindings.packageScripts.get(invocation.task);
  if (!script) return false;
  return commandTextMatchesTool(
    script,
    tool,
    bindings,
    new Set(visitedScripts).add(invocation.task),
    grammar
  );
}
function isPackageExecutionWrapper(tokens) {
  const arguments_ = tokens.slice(1);
  const index = skipPackageOptions(arguments_, 0);
  return ["dlx", "exec", "x"].includes(arguments_[index]?.toLowerCase() ?? "");
}
function isPackageContextOption(value) {
  return packageContextOptions.has(value.toLowerCase().split("=")[0] ?? "");
}
function isSupportedExecutablePosition(tokens, executableIndex, grammar) {
  if (executableIndex === 0) return true;
  const wrapper = tokens[0] ?? "";
  const definition = grammar.wrappers.find(
    ({ executable_patterns }) => executable_patterns.some((pattern) => new RegExp(pattern, "iu").test(wrapper))
  );
  if (!definition) return false;
  const prefixIndex = wrapperCommandPrefixIndex(tokens, grammar.wrapper_options_with_values);
  return definition.command_prefixes.some(
    (prefix) => executableIndex === prefixIndex + prefix.length && prefix.every(
      (argument, offset) => normalizeCommandArgument(tokens[prefixIndex + offset] ?? "") === argument.toLowerCase()
    )
  );
}
function wrapperCommandPrefixIndex(tokens, optionsWithValues) {
  const valueOptions = new Set(optionsWithValues.map((option) => option.toLowerCase()));
  let index = 1;
  while (index < tokens.length) {
    const argument = tokens[index]?.toLowerCase() ?? "";
    if (argument === "--") return index + 1;
    if (!argument.startsWith("-")) return index;
    const option = argument.split("=")[0] ?? "";
    index += 1;
    if (!argument.includes("=") && valueOptions.has(option)) index += 1;
  }
  return index;
}
function commandSignatureMatches(signature, arguments_, bindings) {
  if (hasProhibitedArguments(signature, arguments_)) return false;
  if (signature.max_arguments !== void 0 && arguments_.length > signature.max_arguments) {
    return false;
  }
  if (signature.required_argument_prefixes.length > 0 && !signature.required_argument_prefixes.some(
    (prefix) => startsWithArgumentSequence(
      arguments_,
      prefix.map((argument) => argument.toLowerCase())
    )
  )) {
    return false;
  }
  const argumentsMatch = signature.argument_groups.every(
    (group) => group.some((argument) => commandArgumentMatches(argument, arguments_, bindings))
  );
  return argumentsMatch && commandSourceMatches(signature, arguments_, bindings);
}
function hasProhibitedArguments(configuration, arguments_) {
  return configuration.prohibited_arguments.some((argument) => {
    const prohibited = argument.toLowerCase();
    return arguments_.some(
      (actual) => actual === prohibited || actual.startsWith(`${prohibited}=`)
    );
  }) || configuration.prohibited_argument_sequences.some(
    (sequence) => containsArgumentSequence(
      arguments_,
      sequence.map((argument) => argument.toLowerCase())
    )
  );
}
function commandSourceMatches(signature, arguments_, bindings) {
  if (signature.source_content_groups.length === 0 && signature.source_pattern_groups.length === 0) {
    return true;
  }
  const sourcePaths = signature.argument_groups.flat().filter(isRepositoryCommandPath).map(normalizeCommandPath).filter(
    (path) => arguments_.some(
      (argument) => normalizeCommandPath(argument).toLowerCase() === path.toLowerCase()
    )
  );
  return sourcePaths.some((path) => {
    const source = bindings.commandSources.get(path);
    if (source === void 0) return false;
    const uncommented = stripSourceComments(source, path);
    if (hasUnresolvedJavascriptCallable(uncommented, path)) return false;
    if (hasObviouslyUnreachableBranch(uncommented, path)) return false;
    const reachableSource = executableValidationSource(uncommented, path);
    const executableSource = signature.resolve_computed_exit_codes ? resolveComputedExitCodes(reachableSource, path) : reachableSource;
    return sourceGroupsAreCoLocated(
      executableSource,
      signature.source_content_groups,
      signature.source_max_span_lines
    ) && sourcePatternGroupsAreCoLocated(
      executableSource,
      signature.source_pattern_groups,
      signature.source_max_span_lines
    );
  });
}
function resolveComputedExitCodes(source, path) {
  const lines = source.split(/\r?\n/);
  const blocks = sourceFunctionBlocks(lines, path);
  const python = /\.py$/i.test(path);
  const javascript = /\.[cm]?[jt]sx?$/i.test(path);
  if (!python && !javascript) return source;
  const returnsNonZero = (name) => blocks.filter((block) => block.name === name).some(
    (block) => lines.slice(block.start, block.end + 1).some((line, offset) => {
      const index = block.start + offset;
      const nested = blocks.some(
        (other) => other !== block && other.start > block.start && other.end <= block.end && index >= other.start && index <= other.end
      );
      return !nested && returnsNonZeroLiteral(line);
    })
  );
  const calls = javascript ? [
    {
      pattern: /\bprocess\.exit\s*\(\s*(?:await\s+)?([a-z_$][\w$]*)\s*\(\s*\)\s*\)/gi,
      replacement: "process.exit(1)"
    },
    {
      pattern: /\bprocess\.exitcode\s*=\s*(?:await\s+)?([a-z_$][\w$]*)\s*\(\s*\)/gi,
      replacement: "process.exitCode = 1"
    }
  ] : [
    {
      pattern: /\bsys\.exit\s*\(\s*([a-z_]\w*)\s*\(\s*\)\s*\)/gi,
      replacement: "sys.exit(1)"
    },
    {
      pattern: /\braise\s+systemexit\s*\(\s*([a-z_]\w*)\s*\(\s*\)\s*\)/gi,
      replacement: "sys.exit(1)"
    }
  ];
  return lines.map(
    (line) => calls.reduce(
      (current, { pattern, replacement }) => current.replace(
        pattern,
        (match, name) => returnsNonZero(name) ? replacement : match
      ),
      line
    )
  ).join("\n");
}
function returnsNonZeroLiteral(line) {
  return /\breturn\s[\s(]*[-+]?[1-9]\d*[\s)]*;?$/.test(line.trim());
}
function trimTrailingSlashes(path) {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end -= 1;
  return path.slice(0, end);
}
function executableValidationSource(source, path) {
  const lines = source.split(/\r?\n/);
  const blocks = sourceFunctionBlocks(lines, path);
  const reachable = reachableSourceFunctionNames(lines, blocks, path);
  return lines.filter((_, index) => sourceLineIsExecutable(index, blocks, reachable)).join("\n");
}
function sourceLineIsExecutable(index, blocks, reachable) {
  const containingBlocks = blocks.filter((block) => index >= block.start && index <= block.end);
  return containingBlocks.every((block) => reachable.has(block.name));
}
function reachableSourceFunctionNames(lines, blocks, path) {
  const topLevelLines = topLevelSourceLines(lines, blocks);
  const reachable = new Set(
    blocks.filter((block) => sourceFunctionIsCalled(topLevelLines, block.name, path)).map(({ name }) => name)
  );
  const pending = [...reachable];
  while (pending.length > 0) {
    const callerName = pending.shift();
    const caller = blocks.find(({ name }) => name === callerName);
    if (!caller) continue;
    const body = sourceFunctionExecutionLines(lines, caller, blocks);
    for (const candidate of blocks) {
      if (reachable.has(candidate.name)) continue;
      if (!sourceFunctionIsCalled(body, candidate.name, path)) continue;
      reachable.add(candidate.name);
      pending.push(candidate.name);
    }
  }
  return reachable;
}
function sourceFunctionExecutionLines(lines, caller, blocks) {
  return lines.filter(
    (_, index) => index >= caller.start && index <= caller.end && blocks.every(
      (block) => block === caller || index < block.start || index > block.end || block.start < caller.start || block.end > caller.end
    )
  );
}
function topLevelSourceLines(lines, blocks) {
  return lines.filter(
    (_, index) => blocks.every((block) => index < block.start || index > block.end)
  );
}
function sourceFunctionBlocks(lines, path) {
  if (/\.py$/i.test(path)) return pythonFunctionBlocks(lines);
  return braceDelimitedFunctionBlocks(lines, /\.[cm]?[jt]sx?$/i.test(path));
}
function hasUnresolvedJavascriptCallable(source, path) {
  if (!/\.[cm]?[jt]sx?$/i.test(path)) return false;
  const method = String.raw`(?:^|[;{}])\s*(?:(?:abstract|async|get|override|private|protected|public|set|static)\s+)*(?!(?:catch|for|if|switch|while|with)\b)#?[a-z_$][a-z0-9_$]*\s*\([^)]*\)\s*\{`;
  const propertyArrow = String.raw`(?:^|[,;{}])\s*[a-z_$][a-z0-9_$]*\s*:\s*(?:async\s*)?(?:\([^)]*\)|[a-z_$][a-z0-9_$]*)\s*=>`;
  return source.split(/\r?\n/).some(
    (line) => executableSourcePatternMatches(line, method) || executableSourcePatternMatches(line, propertyArrow)
  );
}
function braceDelimitedFunctionBlocks(lines, javascript) {
  const blocks = [];
  for (let start = 0; start < lines.length; start += 1) {
    const name = sourceFunctionName(lines[start] ?? "", javascript);
    if (!name) continue;
    let depth = unquotedBraceDelta(lines[start] ?? "");
    if (depth <= 0) {
      blocks.push({ end: start, name, start });
      continue;
    }
    for (let end = start + 1; end < lines.length; end += 1) {
      depth += unquotedBraceDelta(lines[end] ?? "");
      if (depth > 0) continue;
      blocks.push({ end, name, start });
      break;
    }
  }
  return blocks.filter(({ name }) => name.length > 0);
}
function sourceFunctionName(line, javascript) {
  if (!javascript) return line.includes("{") ? shellFunctionName(line) : null;
  const declaration = /\bfunction\s+([a-z_$][a-z0-9_$]*)\s*\(/i.exec(line);
  if (declaration && line.includes("{")) return declaration[1] ?? null;
  const assignment = /\b(?:const|let|var)\s+([a-z_$][a-z0-9_$]*)\s*=/i.exec(line);
  if (!assignment) return null;
  const remainder = line.slice(assignment.index + assignment[0].length);
  return remainder.includes("=>") ? assignment[1] ?? null : null;
}
function shellFunctionName(line) {
  let declaration = line.trim();
  if (declaration.startsWith("function ")) declaration = declaration.slice("function ".length);
  const parentheses = declaration.indexOf("()");
  if (parentheses < 1 || !declaration.slice(parentheses + 2).trimStart().startsWith("{")) {
    return null;
  }
  const name = declaration.slice(0, parentheses).trim();
  return /^[a-z_][a-z0-9_]*$/i.test(name) ? name : null;
}
function unquotedBraceDelta(line) {
  const quoted = sourceQuotedIndices(line);
  let delta = 0;
  for (let index = 0; index < line.length; index += 1) {
    if (quoted[index] === 1) continue;
    if (line[index] === "{") delta += 1;
    else if (line[index] === "}") delta -= 1;
  }
  return delta;
}
function pythonFunctionBlocks(lines) {
  const blocks = [];
  for (let start = 0; start < lines.length; start += 1) {
    const declaration = /^(\s*)def\s+([a-z_]\w*)\s*\(/i.exec(lines[start] ?? "");
    if (!declaration) continue;
    const indentation = (declaration[1] ?? "").length;
    let end = start;
    while (end + 1 < lines.length) {
      const next = lines[end + 1] ?? "";
      if (next.trim().length > 0 && leadingWhitespace(next) <= indentation) break;
      end += 1;
    }
    blocks.push({ end, name: declaration[2] ?? "", start });
  }
  return blocks.filter(({ name }) => name.length > 0);
}
function leadingWhitespace(value) {
  return /^\s*/.exec(value)?.[0].length ?? 0;
}
function sourceFunctionIsCalled(lines, functionName, path) {
  const name = functionName.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const callPattern = /\.py$|\.[cm]?[jt]sx?$/i.test(path) ? String.raw`(?:^|[^\w$])${name}\s*\(` : String.raw`^\s*${name}(?:\s|$)`;
  return lines.some((line) => executableSourcePatternMatches(line, callPattern));
}
function hasObviouslyUnreachableBranch(source, path) {
  let pattern = String.raw`^\s*if\s+(?:false|\[\s+(?:false|0)\s+\])\s*;?\s*then\b`;
  if (/\.[cm]?[jt]sx?$/i.test(path)) pattern = String.raw`\bif\s*\(\s*(?:false|0)\s*\)`;
  else if (/\.py$/i.test(path)) pattern = String.raw`^\s*if\s+(?:false|0)\s*:`;
  return source.split(/\r?\n/).some((line) => executableSourcePatternMatches(line, pattern));
}
function stripSourceComments(source, path) {
  return /\.[cm]?[jt]sx?$/i.test(path) ? stripCStyleComments(source) : stripHashComments(source);
}
function stripCStyleComments(source) {
  let output = "";
  let quote = "";
  let lineComment = false;
  let blockComment = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] ?? "";
    const next = source[index + 1] ?? "";
    if (lineComment) {
      const update2 = cLineCommentUpdate(character);
      lineComment = update2.active;
      output += update2.output;
      continue;
    }
    if (blockComment) {
      const update2 = cBlockCommentUpdate(character, next);
      blockComment = update2.active;
      output += update2.output;
      index += update2.advance;
      continue;
    }
    if (quote) {
      const update2 = quotedSourceUpdate(character, quote, escaped);
      output += quote === "`" && character !== "\n" && update2.quote !== "" ? " " : character;
      quote = update2.quote;
      escaped = update2.escaped;
      continue;
    }
    const update = cCodeUpdate(character, next);
    lineComment = update.lineComment;
    blockComment = update.blockComment;
    quote = update.quote;
    output += update.output;
    index += update.advance;
  }
  return output;
}
function cCodeUpdate(character, next) {
  if (character === "/" && next === "/") {
    return { advance: 1, blockComment: false, lineComment: true, output: "", quote: "" };
  }
  if (character === "/" && next === "*") {
    return { advance: 1, blockComment: true, lineComment: false, output: "", quote: "" };
  }
  return {
    advance: 0,
    blockComment: false,
    lineComment: false,
    output: character,
    quote: ['"', "'", "`"].includes(character) ? character : ""
  };
}
function cLineCommentUpdate(character) {
  return character === "\n" ? { active: false, advance: 0, output: character } : { active: true, advance: 0, output: "" };
}
function cBlockCommentUpdate(character, next) {
  if (character === "*" && next === "/") return { active: false, advance: 1, output: "" };
  return { active: true, advance: 0, output: character === "\n" ? character : "" };
}
function quotedSourceUpdate(character, quote, escaped) {
  if (escaped) return { escaped: false, quote };
  if (character === "\\") return { escaped: true, quote };
  return { escaped: false, quote: character === quote ? "" : quote };
}
function stripHashComments(source) {
  return source.split(/\r?\n/).map(stripHashComment).join("\n");
}
function stripHashComment(line) {
  let quote = "";
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] ?? "";
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (['"', "'", "`"].includes(character)) quote = character;
    else if (character === "#") return line.slice(0, index);
  }
  return line;
}
function sourceGroupsAreCoLocated(source, groups, maxSpanLines) {
  const counts = groups.map(() => 0);
  const lines = source.split(/\r?\n/);
  const update = (line, direction) => {
    const normalizedLine = line.toLowerCase();
    groups.forEach((terms, index) => {
      if (terms.some((term) => normalizedLine.includes(term.toLowerCase()))) {
        counts[index] = (counts[index] ?? 0) + direction;
      }
    });
  };
  for (let index = 0; index < lines.length; index += 1) {
    update(lines[index] ?? "", 1);
    if (index >= maxSpanLines) update(lines[index - maxSpanLines] ?? "", -1);
    if (counts.every((count) => count > 0)) return true;
  }
  return false;
}
function sourcePatternGroupsAreCoLocated(source, groups, maxSpanLines) {
  if (groups.length === 0) return true;
  const counts = groups.map(() => 0);
  const lines = source.split(/\r?\n/);
  const update = (line, direction) => {
    groups.forEach((patterns, index) => {
      if (patterns.some((pattern) => executableSourcePatternMatches(line, pattern))) {
        counts[index] = (counts[index] ?? 0) + direction;
      }
    });
  };
  for (let index = 0; index < lines.length; index += 1) {
    update(lines[index] ?? "", 1);
    if (index >= maxSpanLines) update(lines[index - maxSpanLines] ?? "", -1);
    if (counts.every((count) => count > 0)) return true;
  }
  return false;
}
function executableSourcePatternMatches(line, pattern) {
  const expression = new RegExp(pattern, "giu");
  const quoted = sourceQuotedIndices(line);
  for (const match of line.matchAll(expression)) {
    if (quoted[match.index] !== 1) return true;
  }
  return false;
}
function sourceQuotedIndices(line) {
  const quoted = new Uint8Array(line.length);
  let quote = "";
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] ?? "";
    if (quote) quoted[index] = 1;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = "";
    } else if (['"', "'", "`"].includes(character)) {
      quote = character;
      quoted[index] = 1;
    }
  }
  return quoted;
}
function commandArgumentMatches(argument, actualArguments, bindings) {
  const normalizedArgument = argument.toLowerCase();
  const matchesArgument = isRepositoryCommandPath(argument) ? actualArguments.some(
    (candidate) => normalizeCommandPath(candidate) === normalizeCommandPath(normalizedArgument)
  ) : actualArguments.includes(normalizedArgument);
  if (!matchesArgument) return false;
  return !isRepositoryCommandPath(argument) || bindings.availableCommandPaths.has(normalizeCommandPath(argument));
}
function containsArgumentSequence(arguments_, sequence) {
  return arguments_.some(
    (_, index) => sequence.every((argument, offset) => arguments_[index + offset] === argument)
  );
}
function startsWithArgumentSequence(arguments_, sequence) {
  return sequence.every((argument, index) => arguments_[index] === argument);
}
function normalizeCommandArgument(value) {
  let normalized = value.toLowerCase();
  const enclosingQuote = normalized[0];
  if (normalized.length >= 2 && (enclosingQuote === '"' || enclosingQuote === "'") && normalized.at(-1) === enclosingQuote) {
    normalized = normalized.slice(1, -1);
  }
  return normalized.replace(/=(["'])([^"']*)\1$/, "=$2");
}
function packageScriptInvocation(tokens) {
  const manager = executableIdentity(tokens[0] ?? "");
  if (!["bun", "npm", "pnpm", "yarn"].includes(manager)) return null;
  const arguments_ = tokens.slice(1);
  let index = skipPackageOptions(arguments_, 0);
  const subcommand = arguments_[index]?.toLowerCase() ?? "";
  if (["dlx", "exec", "x"].includes(subcommand)) return null;
  if (packageManagerDirectToolCommands.get(manager)?.has(subcommand)) return null;
  if (["run", "run-script"].includes(subcommand)) {
    index = skipPackageOptions(arguments_, index + 1);
  } else if (manager === "npm") {
    const implicitTask = npmImplicitScripts.get(subcommand);
    return implicitTask ? {
      hasForwardedArguments: hasForwardedPackageArguments(arguments_, index),
      manager,
      task: implicitTask
    } : null;
  }
  const task = packageTaskName(arguments_[index]);
  return task ? { hasForwardedArguments: hasForwardedPackageArguments(arguments_, index), manager, task } : null;
}
function packageTaskName(value) {
  if (!value) return null;
  const quote = value[0];
  if (value.length >= 2 && ['"', "'"].includes(quote ?? "") && value.at(-1) === quote) {
    return value.slice(1, -1);
  }
  return value;
}
function hasForwardedPackageArguments(arguments_, taskIndex) {
  return arguments_.slice(taskIndex + 1).some((argument) => argument !== "--");
}
function skipPackageOptions(arguments_, start) {
  let index = start;
  while (index < arguments_.length) {
    const argument = arguments_[index]?.toLowerCase() ?? "";
    if (argument === "--") {
      index += 1;
      break;
    }
    if (!argument.startsWith("-")) break;
    const option = argument.split("=")[0] ?? "";
    index += 1;
    if (!argument.includes("=") && packageGlobalOptionsWithValues.has(option)) index += 1;
  }
  return index;
}
function executableIdentity(value) {
  return value.split("/").at(-1)?.replace(/\.exe$/i, "").toLowerCase() ?? "";
}
function shellStatements(value, requiresFinalExitStatus, failFast = false) {
  if (value.includes(";") || hasUnsupportedShellStructure(value)) return [];
  const statements = value.split(/\r?\n/).map((statement) => statement.trim()).filter((statement) => statement.length > 0 && !statement.startsWith("#"));
  const terminatingIndex = statements.findIndex(hasUnconditionalShellTermination);
  const reachable = terminatingIndex < 0 ? statements : statements.slice(0, terminatingIndex + 1);
  if (failFast) return reachable;
  if (!requiresFinalExitStatus && reachable.length <= 1) return reachable;
  return reachable.length > 0 ? [reachable.at(-1) ?? ""] : [];
}
function hasUnconditionalShellTermination(value) {
  return value.split("&&").some(
    (command) => /^(?:[a-z_][a-z0-9_]*=[^\s]+\s+)*(?:exit|return)(?:\s|$)/i.test(command.trim())
  );
}
function hasUnsupportedShellStructure(value) {
  if (value.includes("<<")) return true;
  return value.split(/\r?\n/).some((line) => {
    const trimmed = line.trimEnd();
    return trimmed.endsWith("\\") || trimmed.endsWith("`");
  });
}
function stringValues(value) {
  if (typeof value === "string") return [value];
  return asArray(value).filter((entry) => typeof entry === "string");
}
function asRecord2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function asArray(value) {
  return Array.isArray(value) ? value : [];
}
function strongestContentMatch(text, terms, requiredTerms, minTerms, maxSpanLines) {
  if (!maxSpanLines) {
    const matched = terms.filter((term) => containsTerm(text, term)).length;
    const requiredMatched = requiredTerms.filter((term) => containsTerm(text, term)).length;
    return {
      matched,
      requiredMatched,
      qualifies: matched >= minTerms && (requiredTerms.length === 0 || requiredMatched > 0)
    };
  }
  const termCounts = terms.map(() => 0);
  const requiredCounts = requiredTerms.map(() => 0);
  const lines = text.split(/\r?\n/);
  let strongest = 0;
  let strongestRequired = 0;
  let qualifies = false;
  const update = (line, direction) => {
    terms.forEach((term, index) => {
      if (containsTerm(line, term)) termCounts[index] = (termCounts[index] ?? 0) + direction;
    });
    requiredTerms.forEach((term, index) => {
      if (containsTerm(line, term)) {
        requiredCounts[index] = (requiredCounts[index] ?? 0) + direction;
      }
    });
  };
  for (let index = 0; index < lines.length; index += 1) {
    update(lines[index] ?? "", 1);
    if (index >= maxSpanLines) update(lines[index - maxSpanLines] ?? "", -1);
    const matched = termCounts.filter((count) => count > 0).length;
    const requiredMatched = requiredCounts.filter((count) => count > 0).length;
    strongest = Math.max(strongest, matched);
    strongestRequired = Math.max(strongestRequired, requiredMatched);
    if (matched >= minTerms && (requiredTerms.length === 0 || requiredMatched > 0)) {
      qualifies = true;
    }
  }
  return { matched: strongest, requiredMatched: strongestRequired, qualifies };
}
function containsTerm(text, term) {
  const pattern = termPattern(term);
  return new RegExp(`(^|[^a-z0-9])${pattern}(?=$|[^a-z0-9])`, "i").test(text);
}
function containsPositiveTerm(text, term) {
  return termOccurrences(text, term).some(
    ({ prefix, suffix }) => !hasNegativePrefix(prefix) && !hasNegativeSuffix(suffix) && !hasExplicitlyUnboundedQualifier(prefix, suffix) && !hasPlaceholderQualifier(prefix, suffix) && !hasNonHumanAuthorityPrefix(prefix, term)
  );
}
function containsStatedTerm(text, term) {
  return termOccurrences(text, term).some(
    ({ prefix, suffix }) => !hasPlaceholderQualifier(prefix, suffix)
  );
}
function termOccurrences(text, term) {
  const pattern = termPattern(term);
  const expression = new RegExp(`(^|[^a-z0-9])(${pattern})(?=$|[^a-z0-9])`, "gi");
  return [...text.matchAll(expression)].map((match) => {
    const termStart = match.index + (match[1]?.length ?? 0);
    return {
      prefix: containingClausePrefix(text, termStart),
      suffix: containingClauseSuffix(text, termStart + (match[2]?.length ?? 0))
    };
  });
}
function hasExplicitlyUnboundedQualifier(prefix, suffix) {
  const precedingQualifier = /\b(?:unbounded|unlimited)(?:\s+[a-z0-9_-]+){0,2}\s*$/i.test(prefix);
  const followingQualifier = /^\s*(?:(?:is|are|remains?|stays?|=|:)\s*)?(?:explicitly\s+)?(?:unbounded|unlimited)\b/i.test(
    suffix
  );
  return precedingQualifier || followingQualifier;
}
function hasPlaceholderQualifier(prefix, suffix) {
  return hasPrecedingPlaceholder(prefix) || hasFollowingPlaceholder(suffix);
}
function normalizedQualifierPhrase(value) {
  return value.trim().toLowerCase().replace(/\s+/g, " ").replaceAll(" / ", "/").replaceAll("/ ", "/").replaceAll(" /", "/");
}
function hasPrecedingPlaceholder(prefix) {
  const normalized = normalizedQualifierPhrase(prefix);
  for (const placeholder2 of semanticPlaceholderQualifiers) {
    const index = normalized.lastIndexOf(placeholder2);
    if (index < 0) continue;
    const preceding = normalized[index - 1] ?? "";
    if (/[a-z0-9_]/i.test(preceding)) continue;
    const trailingWords = normalized.slice(index + placeholder2.length).trim().split(/\s+/);
    if (trailingWords.length <= 2 && trailingWords.every(isQualifierBridgeWord)) return true;
  }
  return false;
}
function isQualifierBridgeWord(value) {
  return value.length === 0 || /^[a-z0-9_-]+$/i.test(value);
}
function hasFollowingPlaceholder(suffix) {
  let normalized = normalizedQualifierPhrase(suffix);
  for (const link of [
    "remains ",
    "remain ",
    "stays ",
    "stay ",
    "are ",
    "is ",
    "= ",
    "=",
    ": ",
    ":"
  ]) {
    if (!normalized.startsWith(link)) continue;
    normalized = normalized.slice(link.length).trimStart();
    break;
  }
  if (normalized.startsWith("explicitly ")) normalized = normalized.slice("explicitly ".length);
  return semanticPlaceholderQualifiers.some(
    (placeholder2) => normalized === placeholder2 || normalized.startsWith(`${placeholder2} `)
  );
}
function hasNonHumanAuthorityPrefix(prefix, term) {
  if (!/\b(?:maintainers?|owners?|reviewers?)\b/i.test(term)) return false;
  return /\b(?:ai|agents?|bots?|automated|automation)\s+$/i.test(prefix);
}
function hasNegativePrefix(value) {
  const normalized = withoutRestrictiveUpperBound(value);
  const negativeWord = /\b(?:cannot|forbidden|lacks?|lacking|missing|never|no|not|prohibited|without)\b/i.test(
    normalized
  );
  const negativeModal = /\b(?:can|do|does|may|must)\s+not\b/i.test(normalized);
  return negativeWord || negativeModal;
}
function hasNegativeSuffix(value) {
  const normalized = withoutRestrictiveUpperBound(value);
  const negativeWord = /\b(?:absent|cannot|forbidden|lacking|missing|never|not|prohibited|unavailable|without)\b/i.test(
    normalized
  );
  return negativeWord || /:\s*none\b/i.test(normalized);
}
function withoutRestrictiveUpperBound(value) {
  return value.replace(/\b(?:cannot|may not|must not|shall not|should not)\s+exceed\b/gi, "");
}
function containingClausePrefix(text, end) {
  const before = text.slice(0, end);
  const boundaries = [...before.matchAll(/[.;\n]|\bbut\b/gi)];
  const lastBoundary = boundaries.at(-1);
  return before.slice(lastBoundary ? lastBoundary.index + lastBoundary[0].length : 0);
}
function containingClauseSuffix(text, start) {
  const after = text.slice(start);
  const boundary = /[.;\n]|\bbut\b/i.exec(after);
  return after.slice(0, boundary?.index ?? after.length);
}
function termPattern(term) {
  return term.trim().split(/\s+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s_-]+");
}
async function evaluateMaxBytes(context, check) {
  const paths = await matches2(context, check.patterns);
  const sizes = await Promise.all(paths.map((path) => safeFileSize(context.metadata.root, path)));
  let total = 0;
  const inspected = [];
  paths.forEach((path, index) => {
    const size = sizes[index];
    if (size === null || size === void 0) return;
    total += size;
    inspected.push(path);
  });
  const passed = inspected.length > 0 && total <= check.max_bytes;
  return result(
    check.type,
    check.scope,
    passed ? "met" : "not_met",
    `${total} byte(s) across ${inspected.length} safe matching file(s); maximum ${check.max_bytes}`,
    inspected
  );
}
function result(type, scope, status, summary, references2) {
  return { type, scope, status, summary, references: references2 };
}
var noPlatformRecords = {
  mergeRules: { records: [], source: null, references: [] },
  containment: { records: [], source: null, references: [] }
};
async function evaluateMergeRulesCheck(context, check, { records, now }) {
  const { files, unread } = await trackedFiles(context, check.declarations);
  const outcome = evaluateMergeRules({
    contractFiles: files,
    unread: unread.map(unreadNote),
    records: records.mergeRules.records,
    now
  });
  return recordResult(check, outcome, records.mergeRules);
}
async function evaluateContainmentCheck(context, check, { records }) {
  const paths = check.harnesses.flatMap(
    ({ settings_files: files }) => files.map(({ path }) => fg2.escapePath(path))
  );
  const outcome = evaluateContainment({
    records: records.containment.records,
    gaps: await undocumentedEnvironments(context, check, records.containment.records),
    harnesses: check.harnesses,
    settingsFiles: paths.length > 0 ? await readSearchableFiles(context, paths, void 0, true) : []
  });
  return recordResult(check, outcome, records.containment);
}
async function undocumentedEnvironments(context, { environments: environments2 }, records) {
  const declaration = environments2?.declaration;
  if (!environments2 || !declaration) return [];
  const { files, unread } = await searchableFiles(
    context,
    declaration.files,
    declaration.max_files_per_pattern
  );
  const passages = files.map(({ path, text }) => ({
    path,
    lines: unwrapped2(passageLines(text, declaration))
  }));
  const missing = environments2.kinds.flatMap(({ name, terms }) => {
    const named = (text) => terms.some((term) => namesEnvironment(text, term));
    if (records.some(({ environment }) => named(environment))) return [];
    const source = passages.find(({ lines }) => lines.some(named));
    return source ? [`no active record names the ${name} that ${source.path} declares`] : [];
  });
  const unknown = unread.filter(({ path }) => /\.(?:adoc|mdx?|rst|txt)$/iu.test(path)).map((file) => `${unreadNote(file)}, so it may declare more environments`);
  return [...missing, ...unknown];
}
var agentsDoNotRunThere = [
  {
    before: /^[^a-z]*(?:the\s+)?(?:(?:ai|coding)\s+)?(?:agents?\s+)?(?:(?:can|do|may|must|should|will)\s+)?(?:cannot|never|not)\s+(?:execute|operate|run|start|use|work)\s+(?:(?:an?|any|from|in|inside|on|the|within)\s+)*$/i,
    after: /^[^a-z]*$/i
  },
  {
    before: /^[^a-z]*(?:there\s+(?:is|are)|(?:the|this)\s+(?:project|repository)\s+has|we\s+have)\s+no\s+$/i,
    after: /^[^a-z]*$/i
  },
  {
    before: /^[^a-z]*(?:(?:an?|any|the)\s+)?$/i,
    after: /^\s+(?:is|are)\s+(?:(?:not|never)\s+(?:allowed|available|permitted|supported|used)|forbidden|prohibited|unavailable|unsupported)(?:\s+(?:by|for|to)\s+(?:the\s+)?(?:(?:ai|coding)\s+)?agents?)?[^a-z]*$/i
  }
];
function namesEnvironment(text, term) {
  return termOccurrences(text, term).some(
    ({ prefix, suffix }) => !agentsDoNotRunThere.some(({ before, after }) => before.test(prefix) && after.test(suffix)) && !hasPlaceholderQualifier(prefix, suffix)
  );
}
var continuesSentence = /^[ \t]*[a-z(]/;
function unwrapped2(lines) {
  const sentences = [];
  for (const line of lines) {
    const last = sentences.at(-1);
    if (last?.at(-1)?.trim() && continuesSentence.test(line)) last.push(line.trim());
    else sentences.push([line]);
  }
  return sentences.map((parts) => parts.join(" "));
}
function passageLines(text, {
  groups,
  min_groups: minGroups,
  max_span_lines: maxSpanLines
}) {
  const lines = text.split(/\r?\n/);
  const span = maxSpanLines ?? lines.length;
  const lastMatch = groups.map(() => Number.NEGATIVE_INFINITY);
  const inside = [];
  let next = 0;
  lines.forEach((line, index) => {
    groups.forEach((group, position) => {
      if (lineMatchesGroup(line, group)) lastMatch[position] = index;
    });
    const from = index - span + 1;
    if (lastMatch.filter((match) => match >= from).length < minGroups) return;
    let end = Math.max(next, index + 1);
    while (continuesSentence.test(lines[end] ?? "")) end += 1;
    inside.push(...lines.slice(Math.max(next, from, 0), end));
    next = end;
  });
  return inside;
}
function recordResult(check, outcome, { source, references: references2 }) {
  const summary = outcome.status === "unknown" ? `${outcome.summary}. ${check.prompt}` : outcome.summary;
  const cited = [.../* @__PURE__ */ new Set([...outcome.references, ...references2])];
  return {
    ...result(check.type, check.scope, outcome.status, summary, cited),
    ...source && outcome.status !== "unknown" ? { confirmed_by: source } : {}
  };
}
async function evaluateHarnessConfig(context, check, supplement) {
  if (check.facet === "permission-rules") {
    return result(
      "harness_config",
      check.scope,
      "unknown",
      "Harness permission rules are judged with the authority matrix of the same control",
      []
    );
  }
  const unreadProviderFiles = [];
  const providers = await Promise.all(
    check.providers.map(async ({ id, files: patterns }) => {
      const { files, unread } = await trackedFiles(context, patterns);
      unreadProviderFiles.push(...unread);
      return { id, files };
    })
  );
  const unreadEntryPaths = unreadProviderFiles.map(unreadNote);
  if (check.facet === "run-caps") {
    const scriptPaths2 = runCapScriptPaths(providers, check.run_cap_harnesses);
    const scripts2 = await trackedFilesAt(context, scriptPaths2);
    const outcome2 = evaluateRunCaps({
      harnesses: check.run_cap_harnesses,
      providers,
      scripts: new Map(scripts2.files.map(({ path, text }) => [path, text])),
      unread: [...unreadEntryPaths, ...scripts2.unread.map(unreadNote)],
      roundTerms: check.round_terms,
      decisionTerms: check.decision_terms
    });
    return {
      ...result("harness_config", check.scope, outcome2.status, outcome2.summary, outcome2.references),
      ...outcome2.enforcement ? { enforcement: outcome2.enforcement } : {}
    };
  }
  const hookFiles = await trackedFilesAt(
    context,
    check.harnesses.flatMap(({ hook_files: files }) => files.map(({ path }) => path))
  );
  const unsupportedFiles = await trackedFilesAt(
    context,
    check.harnesses.flatMap(({ unsupported_hook_files: files }) => files.map(({ path }) => path))
  );
  const scriptPaths = parseHarnessHooks(check.harnesses, hookFiles.files).hooks.flatMap((hook) => {
    const resolution = hookCommandScript(hook.harness, hook.command);
    return "script" in resolution ? [resolution.script] : [];
  });
  const scripts = await trackedFilesAt(context, [...new Set(scriptPaths)]);
  const outcome = evaluateHarnessPreflight({
    harnesses: check.harnesses,
    hookFiles: hookFiles.files,
    unsupportedFiles: unsupportedFiles.files,
    scripts: new Map(scripts.files.map(({ path, text }) => [path, text])),
    providers,
    unread: new Set(
      [hookFiles, unsupportedFiles, scripts].flatMap(({ unread }) => unread).map(({ path }) => path)
    ),
    unreadEntryPaths,
    sessions: supplement.sessions,
    now: supplement.now
  });
  return {
    ...result("harness_config", check.scope, outcome.status, outcome.summary, outcome.references),
    ...outcome.enforcement ? { enforcement: outcome.enforcement } : {},
    ...outcome.confirmed_by ? { confirmed_by: outcome.confirmed_by } : {}
  };
}
async function evaluateCheck(context, check, controlId, supplement) {
  switch (check.type) {
    case "path_any":
      return evaluatePathAny(context, check);
    case "path_all":
      return evaluatePathAll(context, check);
    case "ownership_map":
      return evaluateOwnershipMap(context, check);
    case "content_any":
    case "content_all":
      return evaluateLegacyContent(context, check);
    case "content_terms":
      return evaluateContentTerms(context, check);
    case "content_groups":
      return evaluateContentGroups(context, check);
    case "ci_command":
      return evaluateCiCommand(context, check, controlId);
    case "harness_config":
      return evaluateHarnessConfig(context, check, supplement);
    case "max_bytes":
      return evaluateMaxBytes(context, check);
    case "merge_rules":
      return evaluateMergeRulesCheck(context, check, supplement);
    case "containment":
      return evaluateContainmentCheck(context, check, supplement);
    case "authority_matrix":
    case "manual":
      return result(check.type, check.scope, "unknown", check.prompt, []);
  }
}
async function readPermissionRuleFiles(context, check) {
  const files = await Promise.all(
    check.permission_harnesses.flatMap(
      (harness) => harness.rule_files.map(async ({ pattern, format }) => {
        const matching = await trackedFiles(context, [pattern]);
        return [
          ...matching.files.map(({ path, text }) => ({ harness, format, path, text })),
          ...matching.unread.map(({ path }) => ({ harness, format, path, text: null }))
        ];
      })
    )
  );
  return files.flat();
}
async function evaluateAuthorityControl(context, control, authority, supplement) {
  if (!authority) {
    throw new Error(`${control.id} is profile-bound and needs the benchmark's authority actions`);
  }
  const permissionChecks = control.evidence.filter(
    (check) => check.type === "harness_config" && check.facet === "permission-rules"
  );
  const ruleFiles = (await Promise.all(
    permissionChecks.map(async (check) => readPermissionRuleFiles(context, check))
  )).flat();
  const actionCommands = {};
  for (const check of permissionChecks) {
    for (const [action, commands] of Object.entries(check.action_commands)) {
      actionCommands[action] = [.../* @__PURE__ */ new Set([...actionCommands[action] ?? [], ...commands])];
    }
  }
  const outcome = evaluateAuthority({
    ...authority,
    ruleFiles,
    actionCommands,
    sessions: supplement.sessions,
    now: supplement.now
  });
  const evidence = control.evidence.map((check) => {
    const side = check.type === "authority_matrix" ? outcome.matrix : outcome.harness;
    return {
      ...result(check.type, check.scope, side.status, side.summary, side.references),
      ...side.enforcement ? { enforcement: side.enforcement } : {},
      ...side.confirmed_by ? { confirmed_by: side.confirmed_by } : {}
    };
  });
  return {
    id: control.id,
    dimension: control.dimension,
    level: control.level,
    title: control.title,
    outcome: control.outcome,
    risk: control.risk,
    status: outcome.status,
    confidence: outcome.confidence,
    evidence,
    agent_evidence: null,
    attestation: null,
    authority: outcome.result,
    remediation: control.remediation
  };
}
function activeAttestation(control, attestations, now) {
  if (!control.allow_attestation) return null;
  const attestation = attestations?.attestations[control.id];
  if (!attestation) return null;
  if (attestation.expires_at && new Date(attestation.expires_at) < now) return null;
  if (attestation.status === "not_applicable" && !control.allow_not_applicable) return null;
  return attestation;
}
function activeAgentEvidence(control, claim, now) {
  if (!claim || !control.allow_agent_evidence) return null;
  if (new Date(claim.expires_at) < now) return null;
  return claim;
}
function lacksMethod(control, claim) {
  return control.requires_method === true && claim?.status === "met" && !claim.method;
}
function measuredClaim(control, claim) {
  return claim && lacksMethod(control, claim) ? { ...claim, status: "unknown" } : claim;
}
function lacksSession(control, evidence, claim, { sessions, now }) {
  const preflight = control.evidence.findIndex(
    (check) => check.type === "harness_config" && check.facet === "blocking-preflight"
  );
  const judged = evidence[preflight];
  if (!judged || claim?.status !== "met") return false;
  const active = sessions.filter(({ expires_at: expiry }) => new Date(expiry) >= now);
  const shown = active.every(
    ({ project_settings_trusted: trusted, effective_hooks: hooks }) => trusted && hooks.length > 0
  );
  const refuted = judged.status === "not_met" && judged.references.length > 0;
  return active.length === 0 || !shown || refuted;
}
function withMissingSessionNote(evidence) {
  if (evidence.type !== "harness_config") return evidence;
  return {
    ...evidence,
    summary: `The supplied claim does not count without session records that show a trusted, blocking preflight. ${evidence.summary}`
  };
}
function withMissingMethodNote(evidence) {
  if (evidence.type !== "manual") return evidence;
  return {
    ...evidence,
    summary: `The supplied claim cites no measurement method, so the trend stays unknown. ${evidence.summary}`
  };
}
function evidenceChecksPass(control, evidence) {
  return control.evidence_mode === "any" ? evidence.some(({ status }) => status === "met") : evidence.every(({ status }) => status === "met");
}
function repositoryEvidencePasses(control, evidence, checksPassed) {
  const hasRepositoryMatch = evidence.some(
    ({ confirmed_by: confirmedBy, scope, status }) => scope === "repository" && status === "met" && confirmedBy === void 0
  );
  const hasManualCheck = control.evidence.some(({ type }) => type === "manual");
  return checksPassed && hasRepositoryMatch && (!hasManualCheck || control.evidence_mode === "any");
}
function sessionConfirmedEvidencePasses(control, evidence, checksPassed) {
  if (!checksPassed || control.evidence_mode === "any") return false;
  if (control.evidence.some(({ type }) => type === "manual")) return false;
  return evidence.some(
    ({ confirmed_by: confirmedBy, status }) => status === "met" && confirmedBy === "agent-collected"
  );
}
function externalEvidenceConflicts(attestation, agentEvidence) {
  const attestationStatus = attestation?.status === "unknown" ? null : attestation?.status ?? null;
  return agentEvidence !== null && agentEvidence.status !== "unknown" && attestationStatus !== null && agentEvidence.status !== attestationStatus;
}
function supplementalResolution(attestation, agentEvidence) {
  if (externalEvidenceConflicts(attestation, agentEvidence)) {
    return { confidence: "none", status: "unknown" };
  }
  if (agentEvidence && agentEvidence.status !== "unknown") {
    return { confidence: "agent-collected", status: agentEvidence.status };
  }
  if (attestation && attestation.status !== "unknown") {
    return { confidence: "attested", status: attestation.status };
  }
  if (agentEvidence?.status === "unknown" || attestation?.status === "unknown") {
    return { confidence: "none", status: "unknown" };
  }
  return null;
}
function alternativeSupplementalResolution(evidence, attestation, agentEvidence) {
  if (attestation?.status === "not_applicable") {
    return { confidence: "attested", status: "not_applicable" };
  }
  const statuses = evidence.map(({ status }) => status);
  const sources = evidence.map(() => null);
  const agentIndexes = matchingAlternativeIndexes(evidence, agentEvidence?.scope ?? null);
  const attestationIndexes = manualAlternativeIndexes(evidence);
  if (alternativeSupplementalEvidenceConflicts(
    evidence,
    attestationIndexes,
    attestation,
    agentEvidence
  )) {
    return { confidence: "none", status: "unknown" };
  }
  applyAlternativeStatus(
    statuses,
    sources,
    agentIndexes,
    agentEvidence?.status ?? null,
    "agent-collected"
  );
  applyAlternativeStatus(
    statuses,
    sources,
    attestationIndexes,
    attestation?.status ?? null,
    "attested"
  );
  if (statuses.includes("met")) {
    return { confidence: decisiveAlternativeConfidence(statuses, sources, "met"), status: "met" };
  }
  if (statuses.every((status) => status === "not_met")) {
    return {
      confidence: decisiveAlternativeConfidence(statuses, sources, "not_met"),
      status: "not_met"
    };
  }
  return { confidence: "none", status: "unknown" };
}
function matchingAlternativeIndexes(evidence, scope) {
  if (scope === null) return [];
  return evidence.flatMap(({ scope: candidate }, index) => candidate === scope ? [index] : []);
}
function manualAlternativeIndexes(evidence) {
  return evidence.flatMap(({ type }, index) => type === "manual" ? [index] : []);
}
function alternativeSupplementalEvidenceConflicts(evidence, attestationIndexes, attestation, agentEvidence) {
  if (!agentEvidence || agentEvidence.status === "unknown") return false;
  if (!attestation || ["not_applicable", "unknown"].includes(attestation.status)) return false;
  const sameAlternative = attestationIndexes.some(
    (index) => evidence[index]?.scope === agentEvidence.scope
  );
  return sameAlternative && agentEvidence.status !== attestation.status;
}
function applyAlternativeStatus(statuses, sources, indexes, status, source) {
  if (status === null || status === "not_applicable") return;
  for (const index of indexes) {
    statuses[index] = status;
    sources[index] = source;
  }
}
function decisiveAlternativeConfidence(statuses, sources, decisiveStatus) {
  const decisiveSources = sources.filter(
    (source, index) => statuses[index] === decisiveStatus && source !== null
  );
  if (decisiveSources.includes("agent-collected")) return "agent-collected";
  if (decisiveSources.includes("attested")) return "attested";
  return "none";
}
function platformRecordResolution(control, evidence, attestation, agentEvidence) {
  const record2 = evidence.find(({ type }) => type === "merge_rules" || type === "containment");
  if (!record2) return null;
  if (record2.status === "unknown") return { confidence: "none", status: "unknown" };
  const confidence = record2.confirmed_by ?? "none";
  if (record2.status === "not_met") return { confidence, status: "not_met" };
  if (control.evidence.length === 1) return { confidence, status: "met" };
  const claimed = supplementalResolution(attestation, agentEvidence);
  if (claimed?.status !== "met") return claimed ?? { confidence: "none", status: "unknown" };
  return confidence === "attested" ? { confidence, status: "met" } : claimed;
}
function resolveControl(control, evidence, attestation, agentEvidence) {
  const recorded = platformRecordResolution(control, evidence, attestation, agentEvidence);
  if (recorded) return recorded;
  const checksPassed = evidenceChecksPass(control, evidence);
  if (repositoryEvidencePasses(control, evidence, checksPassed)) {
    return { confidence: "repository-detected", status: "met" };
  }
  if (sessionConfirmedEvidencePasses(control, evidence, checksPassed)) {
    return { confidence: "agent-collected", status: "met" };
  }
  if (control.evidence_mode === "any") {
    return alternativeSupplementalResolution(evidence, attestation, agentEvidence);
  }
  const supplemental = supplementalResolution(attestation, agentEvidence);
  if (supplemental) return supplemental;
  const hasUnknownCheck = evidence.some(({ status }) => status === "unknown");
  if (hasUnknownCheck) return { confidence: "none", status: "unknown" };
  return { confidence: "none", status: checksPassed ? "met" : "not_met" };
}
async function evaluateControl(context, control, attestations, agentClaim, now = /* @__PURE__ */ new Date(), { sessions = [], authority = null, records = noPlatformRecords } = {}) {
  const supplement = { sessions, records, now };
  if (control.evidence.some(({ type }) => type === "authority_matrix")) {
    return evaluateAuthorityControl(context, control, authority, supplement);
  }
  const attestation = activeAttestation(control, attestations, now);
  const agentEvidence = activeAgentEvidence(control, agentClaim, now);
  const unmeasured = [attestation, agentEvidence].some((claim) => lacksMethod(control, claim));
  const checked = await Promise.all(
    control.evidence.map(async (check) => evaluateCheck(context, check, control.id, supplement))
  );
  const unshown = lacksSession(control, checked, agentEvidence, supplement);
  const noted = unshown ? checked.map(withMissingSessionNote) : checked;
  const evidence = unmeasured ? noted.map(withMissingMethodNote) : noted;
  const { confidence, status } = resolveControl(
    control,
    evidence,
    measuredClaim(control, attestation),
    unshown ? null : measuredClaim(control, agentEvidence)
  );
  return {
    id: control.id,
    dimension: control.dimension,
    level: control.level,
    title: control.title,
    outcome: control.outcome,
    risk: control.risk,
    status,
    confidence,
    ...control.evidence_mode === "any" ? { evidence_mode: "any" } : {},
    evidence,
    agent_evidence: agentEvidence,
    attestation,
    remediation: control.remediation
  };
}

// src/score.ts
function controlPasses(control) {
  return control.status === "met" || control.status === "not_applicable";
}
function usesModernEvidence(version) {
  return version === "0.3.0" || version === "0.4.0" || version === "0.5.0";
}
function usesTargetedAttestations(version) {
  return version === "0.4.0" || version === "0.5.0";
}
function reportSchemaVersion(version) {
  if (usesModernEvidence(version)) {
    return version;
  }
  return "0.2.0";
}
function dimensionScore(controls, dimension) {
  let score = 0;
  for (const level of [1, 2, 3, 4]) {
    const atLevel = controls.filter(
      (control) => control.dimension === dimension && control.level === level
    );
    if (atLevel.length === 0 || !atLevel.every(controlPasses)) break;
    score = level;
  }
  return score;
}
function scoresFromTrackedFiles(check) {
  const needsSession = check.type === "harness_config" && check.facet !== "run-caps";
  return check.scope === "repository" && !needsSession;
}
function isRepositoryDetectable(control) {
  const repositoryChecks = control.evidence.filter(scoresFromTrackedFiles);
  return control.evidence_mode === "any" ? repositoryChecks.length > 0 : repositoryChecks.length === control.evidence.length;
}
function repositoryScore(catalog, results, dimensions) {
  let achieved = 0;
  let ceiling = 0;
  const resultsById = new Map(results.map((result2) => [result2.id, result2]));
  for (const { id: dimension } of dimensions) {
    let dimensionAchieved = 0;
    let dimensionCeiling = 0;
    let achievedOpen = true;
    let ceilingOpen = true;
    for (const level of [1, 2, 3, 4]) {
      const controlsAtLevel = catalog.filter(
        (control) => control.dimension === dimension && control.level === level
      );
      const repositoryDetectable = controlsAtLevel.every(isRepositoryDetectable);
      if (ceilingOpen && repositoryDetectable) {
        dimensionCeiling = level;
      } else {
        ceilingOpen = false;
      }
      const repositoryEstablished = controlsAtLevel.every((control) => {
        const result2 = resultsById.get(control.id);
        return result2?.status === "met" && result2.confidence === "repository-detected";
      });
      if (achievedOpen && repositoryDetectable && repositoryEstablished) {
        dimensionAchieved = level;
      } else {
        achievedOpen = false;
      }
    }
    achieved += dimensionAchieved;
    ceiling += dimensionCeiling;
  }
  return {
    achieved,
    ceiling,
    percentage: ceiling === 0 ? 0 : Math.round(achieved / ceiling * 100)
  };
}
function profileControls(controls, profileId) {
  return controls.map((control) => {
    const bound = control.authority?.profiles.find(({ id }) => id === profileId);
    return bound ? { ...control, status: bound.status, confidence: bound.confidence } : control;
  });
}
function assessProfiles(benchmark, allControls) {
  return benchmark.readiness_profiles.map((profile) => {
    const controls = profileControls(allControls, profile.id);
    const blockers = benchmark.dimensions.flatMap(({ id }) => {
      const actual = dimensionScore(controls, id);
      const required = profile.floors[id];
      if (actual >= required) return [];
      return [
        {
          dimension: id,
          actual,
          required,
          control_ids: controls.filter(
            (control) => control.dimension === id && control.level <= required && !controlPasses(control)
          ).map(({ id: controlId }) => controlId)
        }
      ];
    });
    const requiredControls = controls.filter(
      (control) => control.level <= profile.floors[control.dimension] && controlPasses(control)
    );
    return {
      id: profile.id,
      title: profile.title,
      passed: blockers.length === 0,
      blockers,
      ...usesModernEvidence(benchmark.version) ? {
        evidence_dependencies: {
          agent_collected: requiredControls.filter(
            ({ confidence }) => confidence === "agent-collected"
          ).length,
          attested: requiredControls.filter(({ confidence }) => confidence === "attested").length
        }
      } : {}
    };
  });
}
function evidenceWarnings(context, scope, { controls, authority, records }) {
  const warnings = [];
  if (scope === "tracked" && context.metadata.tracked_tree_dirty) {
    warnings.push(
      "Tracked assessment includes uncommitted tracked-file contents, so the result is not reproducible from git_head alone. Use a clean worktree before comparing scores or collecting agent evidence."
    );
  }
  if (isRepositoryOnlyBaseline(controls, authority, records)) {
    warnings.push(
      "Repository-only baseline: no active agent-collected or human-attested evidence was supplied. Platform, organization, and outcome evidence remains unresolved until authorized evidence is collected with init-evidence or supplied by accountable owners."
    );
  }
  return warnings;
}
async function assess(repo, benchmark, catalog, profileId, options = {}) {
  const profile = benchmark.readiness_profiles.find(({ id }) => id === profileId);
  if (!profile) {
    throw new Error(
      `Unknown profile ${profileId}. Choose: ${benchmark.readiness_profiles.map(({ id }) => id).join(", ")}`
    );
  }
  const scope = options.scope ?? "tracked";
  const now = options.now ?? /* @__PURE__ */ new Date();
  const modernEvidence = usesModernEvidence(benchmark.version);
  const schemaVersion = reportSchemaVersion(benchmark.version);
  const context = await createRepositoryContext(repo, scope, options.excludedPaths);
  validateAttestations(benchmark, catalog, context, options.attestations ?? null, now);
  await validateAgentEvidence(benchmark, catalog, context, options.agentEvidence ?? null, now);
  const authority = authorityContext(benchmark, profileId, options);
  const records = platformRecords(options, now);
  const controls = await Promise.all(
    catalog.map(
      async (control) => evaluateControl(
        context,
        control,
        options.attestations ?? null,
        options.agentEvidence?.claims[control.id] ?? null,
        now,
        { sessions: harnessSessions2(options.agentEvidence ?? null), authority, records }
      )
    )
  );
  const findings = benchmark.findings ? await evaluateFindings(
    benchmark.findings,
    repositoryFileReader(context),
    records.mergeRules.records
  ) : void 0;
  const warnings = [...options.warnings ?? []];
  if (modernEvidence) {
    warnings.push(...evidenceWarnings(context, scope, { controls, authority, records }));
  }
  const dimensions = benchmark.dimensions.map(({ id, title }) => {
    const dimensionControls = controls.filter((control) => control.dimension === id);
    return {
      id,
      title,
      score: dimensionScore(controls, id),
      controls_met: dimensionControls.filter(controlPasses).length,
      controls_total: dimensionControls.length
    };
  });
  const profiles = assessProfiles(benchmark, controls);
  const total = dimensions.reduce((sum, { score }) => sum + score, 0);
  const repository = modernEvidence ? repositoryScore(catalog, controls, benchmark.dimensions) : void 0;
  const highestProfile = [...profiles].reverse().find(({ passed }) => passed)?.id ?? null;
  const targetPassed = profiles.find(({ id }) => id === profileId)?.passed ?? false;
  return {
    schema_version: schemaVersion,
    benchmark: { id: benchmark.id, version: benchmark.version },
    target: {
      repository: repo,
      profile: profileId,
      scope,
      git_head: context.metadata.git_head,
      git_remote: context.metadata.git_remote,
      working_tree_dirty: context.metadata.working_tree_dirty
    },
    assessed_at: now.toISOString(),
    ...modernEvidence ? { warnings } : {},
    score: {
      total,
      maximum: 40,
      percentage: Math.round(total / 40 * 100),
      ...repository ? { repository } : {}
    },
    evidence_summary: {
      repository_detected: controls.filter(
        ({ confidence, status }) => confidence === "repository-detected" && status === "met"
      ).length,
      agent_collected: controls.filter(
        ({ confidence, status }) => confidence === "agent-collected" && status === "met"
      ).length,
      attested: controls.filter(
        ({ confidence, status }) => confidence === "attested" && status === "met"
      ).length,
      unmet: controls.filter(({ status }) => status === "not_met").length,
      unknown: controls.filter(({ status }) => status === "unknown").length,
      ...modernEvidence ? {
        resolved: controls.filter(({ status }) => status !== "unknown").length,
        total: controls.length
      } : {}
    },
    dimensions,
    controls,
    ...findings ? { findings } : {},
    profiles,
    readiness: { highest_profile: highestProfile, target_passed: targetPassed },
    limitations: [
      scope === "tracked" ? "Tracked mode considers only Git-tracked paths, using current working-tree contents; uncommitted edits to tracked files can affect the result." : "Workspace mode includes untracked local files and is provisional; do not compare it directly with tracked-mode reports.",
      "Repository-detected evidence proves a qualifying artifact match, not consistent practice or external enforcement.",
      ...modernEvidence ? [
        "Repository-detected progress uses only deterministic offline evidence and its attainable ceiling; it is explanatory and does not replace the normative score or readiness floors.",
        "Agent-collected repository evidence is semantic, target-bound, and source-backed but is not independently verified or relabelled as repository-detected."
      ] : [],
      "Agent-collected evidence and human attestations are reported separately and are not independently verified.",
      ...findings ? [
        "Report-only findings are observations from tracked files. They never change a control, the score or a readiness floor."
      ] : [],
      "This assessment does not grant production access, deployment authority, or certification."
    ]
  };
}
function validateAttestations(benchmark, catalog, context, attestations, now) {
  if (!attestations || !usesTargetedAttestations(benchmark.version)) return;
  if (attestations.benchmark_version !== benchmark.version) {
    throw new Error(
      `Attestation benchmark ${attestations.benchmark_version} does not match ${benchmark.version}`
    );
  }
  const expectedTarget = normalizeRepositoryTarget(
    repositoryEvidenceTarget(context.metadata).repository
  );
  if (!attestations.target) {
    throw new Error(`ADRB v${benchmark.version} attestations require a repository target`);
  }
  if (normalizeRepositoryTarget(attestations.target.repository) !== expectedTarget) {
    throw new Error("Attestation target does not match the assessed repository");
  }
  if (attestations.authority) validateAttestedAuthority(benchmark, attestations.authority, now);
  validateAttestedRecords(attestations, now);
  rejectRecordOnlyAttestations(catalog, attestations);
  const controlIds = new Set(catalog.map(({ id }) => id));
  for (const [controlId, attestation] of Object.entries(attestations.attestations)) {
    if (!/^ADRB-[A-Z]{3}-\d{3}$/.test(controlId)) {
      throw new Error(`Attestation uses malformed control ID ${controlId}`);
    }
    if (!controlIds.has(controlId)) {
      throw new Error(`Attestation references unknown control ${controlId}`);
    }
    if (/* @__PURE__ */ new Date(`${attestation.reviewed_at}T00:00:00.000Z`) > now) {
      throw new Error(`${controlId} has a future review date`);
    }
    if (attestation.status !== "unknown" && [attestation.owner, attestation.evidence].some((value) => /^\s*TODO(?:\b|:)/i.test(value))) {
      throw new Error(`${controlId} contains unresolved TODO attestation evidence`);
    }
  }
}
function isRepositoryOnlyBaseline(controls, authority, records) {
  const hasActiveSupplementalEvidence = authority?.collected != null || authority?.attested != null || records.mergeRules.source !== null || records.containment.source !== null || controls.some(
    ({ agent_evidence: agentEvidence, attestation, evidence }) => agentEvidence !== null || attestation !== null || evidence.some(({ confirmed_by: confirmedBy }) => confirmedBy !== void 0)
  );
  if (hasActiveSupplementalEvidence) return false;
  return controls.some(
    ({ evidence, status }) => (status === "unknown" || status === "not_met") && evidence.some(({ scope }) => ["platform", "organization", "outcome"].includes(scope))
  );
}
function harnessSessions2(evidence) {
  return evidence && "sessions" in evidence ? evidence.sessions : [];
}
function collectedAuthority(evidence) {
  return evidence && "authority" in evidence ? evidence.authority ?? null : null;
}
function collectedRecords(evidence) {
  if (!("sessions" in evidence)) return [];
  return [...evidence.merge_rules ?? [], ...evidence.containment ?? []];
}
function authorityContext(benchmark, profileId, options) {
  if (!benchmark.authority_actions) return null;
  return {
    actions: benchmark.authority_actions,
    profiles: benchmark.readiness_profiles,
    targetProfile: profileId,
    collected: collectedAuthority(options.agentEvidence ?? null),
    attested: options.attestations?.authority ?? null
  };
}
function activeRecords2(collected, attested, now) {
  const active = ({ expires_at: expiry }) => new Date(expiry) >= now;
  const fromCollector = (collected ?? []).filter(active);
  const fromOwner = (attested ?? []).filter(active);
  const collectedOnly = fromCollector.length > 0 ? "agent-collected" : null;
  return {
    records: [...fromCollector, ...fromOwner],
    // A result that rests partly on an owner's statement is no stronger than that statement.
    source: fromOwner.length > 0 ? "attested" : collectedOnly,
    references: [
      ...fromCollector.flatMap(({ references: references2 }) => references2),
      ...fromOwner.map(({ evidence }) => evidence)
    ]
  };
}
function platformRecords(options, now) {
  const evidence = options.agentEvidence ?? null;
  const collected = evidence && "sessions" in evidence ? evidence : null;
  return {
    mergeRules: activeRecords2(
      collected?.merge_rules,
      options.attestations?.merge_rules,
      now
    ),
    containment: activeRecords2(
      collected?.containment,
      options.attestations?.containment,
      now
    )
  };
}
function validateAttestedRecords(attestations, now) {
  const records = [...attestations.merge_rules ?? [], ...attestations.containment ?? []];
  for (const record2 of records) {
    const label = `The attested ${recordLabel(record2)}`;
    refuseCredentials(label, record2);
    if (/* @__PURE__ */ new Date(`${record2.reviewed_at}T00:00:00.000Z`) > now) {
      throw new Error(`${label} has a future review date`);
    }
    if ([record2.owner, record2.evidence].some((value) => /^\s*TODO(?:\b|:)/i.test(value))) {
      throw new Error(`${label} contains unresolved TODO evidence`);
    }
  }
}
function validateCollectedRecords(records, now) {
  for (const record2 of records) {
    const label = `The agent-collected ${recordLabel(record2)}`;
    refuseCredentials(label, record2);
    if (new Date(record2.collected_at) > new Date(record2.expires_at)) {
      throw new Error(`${label} expires before it was collected`);
    }
    if (new Date(record2.collected_at) > now) {
      throw new Error(`${label} has a future collection timestamp`);
    }
    if (record2.references.some((reference) => reference.startsWith("TODO"))) {
      throw new Error(`${label} contains unresolved TODO evidence`);
    }
  }
}
function validateSessions(sessions, now) {
  for (const session of sessions) {
    if (looksLikeCredential(session.entry_path)) {
      throw new Error("A session record must name its entry path, never a credential value");
    }
    const label = `The session record for ${session.entry_path}`;
    if (new Date(session.collected_at) > new Date(session.expires_at)) {
      throw new Error(`${label} expires before it was collected`);
    }
    if (new Date(session.collected_at) > now) {
      throw new Error(`${label} has a future collection timestamp`);
    }
  }
}
function recordLabel(record2) {
  if ("branch" in record2) {
    const name2 = hasTokenPrefix(record2.branch) ? "" : ` for ${record2.branch}`;
    return `merge-rules record${name2}`;
  }
  const name = looksLikeCredential(record2.environment) ? "" : ` for ${record2.environment}`;
  return `containment record${name}`;
}
function refuseCredentials(label, record2) {
  if ("branch" in record2) {
    if ([record2.branch, ...record2.required_checks].some(hasTokenPrefix)) {
      throw new Error(`${label} must name branches and checks, never a credential value`);
    }
    return;
  }
  if (looksLikeCredential(record2.environment)) {
    throw new Error(`${label} must name the environment, never a credential value`);
  }
  const stated = Object.values(record2.components).flatMap(({ enforced_by: name, detail }) => [
    name,
    detail ?? ""
  ]);
  if (stated.flatMap((text) => text.split(/\s+/)).some(looksLikeCredential)) {
    throw new Error(`${label} must describe containment, never carry a credential value`);
  }
}
function rejectRecordOnlyAttestations(catalog, attestations) {
  const profileBound = catalog.find(
    ({ id, evidence }) => id in attestations.attestations && evidence.some(({ type }) => type === "authority_matrix")
  );
  if (profileBound) {
    throw new Error(
      `${profileBound.id} is judged per profile from the authority record; attest the authority record instead of a status`
    );
  }
  const recordOnly = catalog.find(
    ({ id, evidence }) => id in attestations.attestations && evidence.every(({ type }) => type === "containment")
  );
  if (recordOnly) {
    throw new Error(
      `${recordOnly.id} is judged from containment records; attest a containment record instead of a status`
    );
  }
}
function validateAttestedAuthority(benchmark, authority, now) {
  validateAuthorityRecord(benchmark, "The attested authority record", authority);
  if (/* @__PURE__ */ new Date(`${authority.reviewed_at}T00:00:00.000Z`) > now) {
    throw new Error("The attested authority record has a future review date");
  }
  if ([authority.owner, authority.evidence].some((value) => /^\s*TODO(?:\b|:)/i.test(value))) {
    throw new Error("The attested authority record contains unresolved TODO evidence");
  }
}
function validateCollectedAuthority(benchmark, authority, now) {
  validateAuthorityRecord(benchmark, "The agent-collected authority record", authority);
  if (new Date(authority.collected_at) > new Date(authority.expires_at)) {
    throw new Error("The agent-collected authority record expires before it was collected");
  }
  if (new Date(authority.collected_at) > now) {
    throw new Error("The agent-collected authority record has a future collection timestamp");
  }
  if (authority.references.some((reference) => reference.startsWith("TODO"))) {
    throw new Error("The agent-collected authority record contains unresolved TODO evidence");
  }
}
function validateAuthorityRecord(benchmark, label, record2) {
  const actions = new Set((benchmark.authority_actions ?? []).map(({ id }) => id));
  if (actions.size === 0) {
    throw new Error(`ADRB v${benchmark.version} does not define authority actions for ${label}`);
  }
  const unknown = Object.keys(record2.actions).find((action) => !actions.has(action));
  if (unknown) throw new Error(`${label} names unknown authority action ${unknown}`);
  if (looksLikeCredential(record2.agent_identity)) {
    throw new Error(`${label} must name the agent identity, never a credential value`);
  }
}
async function validateAgentEvidence(benchmark, catalog, context, evidence, now) {
  if (!evidence) return;
  if (evidence.benchmark_version !== benchmark.version) {
    throw new Error(
      `Agent evidence benchmark ${evidence.benchmark_version} does not match ${benchmark.version}`
    );
  }
  const expectedTarget = repositoryEvidenceTarget(context.metadata);
  if (evidence.target.repository !== expectedTarget.repository) {
    throw new Error("Agent evidence target does not match the assessed repository");
  }
  if (evidence.target.git_head !== expectedTarget.git_head) {
    throw new Error(
      `Agent evidence commit ${evidence.target.git_head ?? "unavailable"} does not match ${expectedTarget.git_head ?? "an unavailable Git commit"}`
    );
  }
  if (usesModernEvidence(benchmark.version) && context.metadata.tracked_tree_dirty) {
    throw new Error(
      `ADRB v${benchmark.version} agent evidence requires tracked files to match the bound commit`
    );
  }
  const controls = new Map(catalog.map((control) => [control.id, control]));
  const authority = collectedAuthority(evidence);
  if (authority) validateCollectedAuthority(benchmark, authority, now);
  const records = collectedRecords(evidence);
  validateCollectedRecords(records, now);
  validateSessions(harnessSessions2(evidence), now);
  if ((Object.keys(evidence.claims).length > 0 || harnessSessions2(evidence).length > 0 || records.length > 0 || authority !== null) && (evidence.collector.name.startsWith("TODO") || evidence.collector.version.startsWith("TODO"))) {
    throw new Error(
      "Agent evidence with claims, sessions or records must identify the collector name and version"
    );
  }
  for (const [controlId, claim] of Object.entries(evidence.claims)) {
    const control = controls.get(controlId);
    if (!control) throw new Error(`Agent evidence references unknown control ${controlId}`);
    if (!control.allow_agent_evidence) {
      throw new Error(`${controlId} does not permit agent-collected evidence`);
    }
    const manualScopes = control.evidence.filter(({ type }) => type === "manual").map(({ scope: evidenceScope }) => evidenceScope);
    const allowedScopes = control.agent_evidence_scopes.length > 0 ? control.agent_evidence_scopes : manualScopes;
    if (!allowedScopes.includes(claim.scope)) {
      throw new Error(`${controlId} does not accept ${claim.scope} evidence`);
    }
    if (claim.scope === "repository") {
      if (context.includedPaths === null) {
        throw new Error(
          `${controlId} uses repository-scoped agent evidence, which requires --scope tracked`
        );
      }
      for (const reference of claim.references) {
        const parsedReference = repositoryReference(reference);
        if (!parsedReference || !context.includedPaths.has(parsedReference.path) || context.excludedPaths.has(parsedReference.path)) {
          throw new Error(`${controlId} references an unavailable tracked path: ${reference}`);
        }
        if (parsedReference.lines) {
          const contents = await readFile3(
            join2(context.metadata.root, parsedReference.path),
            "utf8"
          );
          const lineCount = countLines(contents);
          if (parsedReference.lines.start < 1 || parsedReference.lines.end < parsedReference.lines.start) {
            throw new Error(`${controlId} references an invalid line range: ${reference}`);
          }
          if (parsedReference.lines.end > lineCount) {
            throw new Error(
              `${controlId} references lines beyond ${parsedReference.path}'s ${lineCount} lines: ${reference}`
            );
          }
        }
      }
    }
    if (new Date(claim.collected_at) > new Date(claim.expires_at)) {
      throw new Error(`${controlId} expires before it was collected`);
    }
    if (new Date(claim.collected_at) > now) {
      throw new Error(`${controlId} has a future collection timestamp`);
    }
    if (claim.summary.startsWith("TODO") || claim.references.some((reference) => reference.startsWith("TODO"))) {
      throw new Error(`${controlId} contains unresolved TODO evidence`);
    }
  }
}
function repositoryReference(reference) {
  if (!reference.startsWith("repo:")) return null;
  const withoutPrefix = reference.slice("repo:".length);
  const lineMatch = withoutPrefix.match(/#L(\d+)(?:-L?(\d+))?$/);
  const path = lineMatch ? withoutPrefix.slice(0, lineMatch.index) : withoutPrefix;
  if (path.length === 0 || path.startsWith("/") || path.includes("#") || path.includes("\\") || path.split("/").some((part) => part === ".." || part === ".")) {
    return null;
  }
  const start = lineMatch ? Number(lineMatch[1]) : null;
  const end = lineMatch ? Number(lineMatch[2] ?? lineMatch[1]) : null;
  return {
    path,
    lines: start === null || end === null ? null : { start, end }
  };
}
function countLines(contents) {
  if (contents.length === 0) return 0;
  const lines = contents.split("\n").length;
  return contents.endsWith("\n") ? lines - 1 : lines;
}

// src/cli.ts
var program = new Command();
program.name("agentic-scorecard").description("Evidence-backed readiness assessment for agentic software development harnesses").version("0.5.0");
program.command("validate").description("Validate the bundled benchmark catalog").action(async () => {
  const { benchmark, controls } = await loadBenchmark();
  process.stdout.write(
    `Valid ${benchmark.id} v${benchmark.version}: ${controls.length} controls across ${benchmark.dimensions.length} dimensions.
`
  );
});
program.command("explain").argument("<control-id>", "ADRB control id").description("Explain one control and its evidence rules").action(async (controlId) => {
  const { controls } = await loadBenchmark();
  const control = controls.find(({ id }) => id === controlId.toUpperCase());
  if (!control) throw new Error(`Unknown control: ${controlId}`);
  process.stdout.write(
    `${control.id} \u2014 ${control.title}
Dimension: ${control.dimension}; level: ${control.level}

Outcome: ${control.outcome}
Risk: ${control.risk}
Remediation: ${control.remediation}

Evidence:
${control.evidence.map((check) => `- ${stringify2(check).trim().replaceAll("\n", "\n  ")}`).join("\n")}
`
  );
});
program.command("init").argument("[repository]", "repository to initialize", ".").option("--force", "replace an existing attestation file", false).description("Create a manual-attestation template").action(async (repository, options) => {
  const repo = resolve4(repository);
  const path = join3(repo, ".agentic", "attestations.yaml");
  if (!options.force) {
    try {
      await readFile4(path, "utf8");
      throw new Error(`${path} already exists; use --force to replace it`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const { benchmark, controls } = await loadBenchmark();
  const context = await createRepositoryContext(repo, "workspace");
  const target = {
    repository: normalizeRepositoryTarget(repositoryEvidenceTarget(context.metadata).repository)
  };
  const reviewedAt = /* @__PURE__ */ new Date();
  const expiresAt = new Date(reviewedAt);
  expiresAt.setDate(expiresAt.getDate() + 90);
  const attestations = Object.fromEntries(
    controls.filter(
      (control) => control.allow_attestation && control.evidence.some(({ type }) => type === "manual")
    ).map((control) => [
      control.id,
      {
        status: "unknown",
        evidence: `TODO: ${manualCheckOf(control)?.prompt ?? control.outcome}`,
        owner: "TODO",
        reviewed_at: reviewedAt.toISOString().slice(0, 10),
        expires_at: expiresAt.toISOString().slice(0, 10)
      }
    ])
  );
  await mkdir(dirname2(path), { recursive: true });
  await writeFile(
    path,
    `# Claims are visibly human-attested. Link durable evidence; do not paste secrets.
${stringify2({ benchmark_version: benchmark.version, target, attestations })}${attestationNotes(benchmark, controls, { collectedAt: reviewedAt, expiresAt })}`,
    "utf8"
  );
  process.stdout.write(`Created ${path}
`);
});
program.command("init-evidence").argument("[repository]", "repository to prepare external evidence for", ".").option("--output <path>", "agent evidence bundle path").option("--request-output <path>", "human-readable evidence request path").option("--force", "replace an existing agent evidence bundle", false).description("Create a target-bound template for unresolved agent-collected evidence").action(
  async (repository, options) => {
    const repo = resolve4(repository);
    const path = resolve4(options.output ?? join3(repo, ".agentic", "agent-evidence.yaml"));
    const requestPath = resolve4(
      options.requestOutput ?? join3(repo, ".agentic", "evidence-request.md")
    );
    if (path === requestPath) {
      throw new Error("Agent evidence bundle and request paths must be different");
    }
    if (!options.force) {
      for (const candidate of [path, requestPath]) {
        try {
          await readFile4(candidate, "utf8");
          throw new Error(`${candidate} already exists; use --force to replace it`);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    }
    const { benchmark, controls } = await loadBenchmark();
    const context = await createRepositoryContext(repo, "tracked").catch((error) => {
      if (error instanceof Error && error.message.startsWith("Tracked assessment requires a Git worktree")) {
        throw new Error(
          "init-evidence requires a Git worktree with a commit so the bundle can be target-bound."
        );
      }
      throw error;
    });
    if (!context.metadata.git_head) {
      throw new Error(
        "init-evidence requires a Git commit so the bundle can be target-bound. Commit the assessed state and try again."
      );
    }
    if (context.metadata.tracked_tree_dirty) {
      throw new Error(
        "init-evidence requires tracked files to match HEAD so every claim binds to the exact assessed commit."
      );
    }
    const baseline = await assess(repo, benchmark, controls, "read-only-analysis", {
      scope: "tracked"
    });
    const collectedAt = /* @__PURE__ */ new Date();
    const expiresAt = new Date(collectedAt);
    expiresAt.setDate(expiresAt.getDate() + 30);
    const bundle = {
      schema_version: benchmark.version,
      benchmark_version: benchmark.version,
      target: repositoryEvidenceTarget(context.metadata),
      collector: { name: "TODO: agent or adapter name", version: "TODO" },
      claims: {}
    };
    await mkdir(dirname2(path), { recursive: true });
    await writeFile(
      path,
      `# Use authorized read-only tools. Do not paste secrets or raw sensitive content.
${stringify2(bundle)}`,
      "utf8"
    );
    await mkdir(dirname2(requestPath), { recursive: true });
    await writeFile(
      requestPath,
      evidenceRequest(benchmark, controls, baseline, bundle.target, {
        collectedAt,
        expiresAt
      }),
      "utf8"
    );
    process.stdout.write(`Created ${path}
Created ${requestPath}
`);
  }
);
program.command("assess").argument("[repository]", "repository to assess", ".").option("--profile <profile>", "target autonomy profile", "pr-creation").option("--format <format>", "json or markdown", "markdown").option("--output <path>", "write the report to a file").option("--attestations <path>", "manual attestation file").option("--agent-evidence <path>", "agent-collected repository or external evidence bundle").option("--scope <scope>", "tracked or workspace", "tracked").option("--enforce", "exit non-zero when the target profile fails", false).option("--github-output", "append summary values to $GITHUB_OUTPUT", false).description("Assess a repository using local, read-only evidence collection").action(
  async (repository, options) => {
    if (!["json", "markdown"].includes(options.format)) {
      throw new Error("--format must be json or markdown");
    }
    if (!["tracked", "workspace"].includes(options.scope)) {
      throw new Error("--scope must be tracked or workspace");
    }
    const repo = resolve4(repository);
    const { benchmark, controls } = await loadBenchmark();
    const warnings = [];
    const attestationPath = resolve4(
      options.attestations ?? join3(repo, ".agentic", "attestations.yaml")
    );
    const attestations = await loadAttestations(attestationPath, benchmark.version, {
      ignoreVersionMismatch: options.attestations === void 0,
      onWarning: (warning) => warnings.push(warning)
    });
    const agentEvidencePath = resolve4(
      options.agentEvidence ?? join3(repo, ".agentic", "agent-evidence.yaml")
    );
    const agentEvidence = await loadAgentEvidence(agentEvidencePath, benchmark.version, {
      ignoreVersionMismatch: options.agentEvidence === void 0,
      onWarning: (warning) => warnings.push(warning)
    });
    const reportPath = options.output ? resolve4(options.output) : null;
    const report = await assess(repo, benchmark, controls, options.profile, {
      scope: options.scope,
      attestations,
      agentEvidence,
      warnings,
      excludedPaths: [attestationPath, agentEvidencePath, ...reportPath ? [reportPath] : []]
    });
    const output = options.format === "json" ? `${JSON.stringify(report, null, 2)}
` : toMarkdown(report);
    if (reportPath) {
      await mkdir(dirname2(reportPath), { recursive: true });
      await writeFile(reportPath, output, "utf8");
      process.stdout.write(`Wrote ${reportPath}
`);
    } else {
      process.stdout.write(output);
    }
    if (options.githubOutput) {
      const githubOutput = process.env.GITHUB_OUTPUT;
      if (!githubOutput) throw new Error("$GITHUB_OUTPUT is unavailable");
      await appendFile(
        githubOutput,
        `score=${report.score.total}
percentage=${report.score.percentage}
repository_score=${report.score.repository?.achieved ?? ""}
repository_ceiling=${report.score.repository?.ceiling ?? ""}
repository_percentage=${report.score.repository?.percentage ?? ""}
highest_profile=${report.readiness.highest_profile ?? "none"}
target_passed=${String(report.readiness.target_passed)}
report_path=${reportPath ?? ""}
`,
        "utf8"
      );
    }
    if (options.enforce && !report.readiness.target_passed) process.exitCode = 2;
  }
);
await program.parseAsync();
