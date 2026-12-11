import enCommon from './locales/en/common.json';
import enOverview from './locales/en/overview.json';
import enCatalog from './locales/en/catalog.json';
import enProduct from './locales/en/product.json';
import enArchitecture from './locales/en/architecture.json';
import enSettings from './locales/en/settings.json';
import enIssues from './locales/en/issues.json';
import enErrors from './locales/en/errors.json';
import enTemplates from './locales/en/templates.json';
import enAttributes from './locales/en/attributes.json';
import enInstructions from './locales/en/instructions.json';
import enEnrichment from './locales/en/enrichment.json';
import enWorkflow from './locales/en/workflow.json';
import enShortcuts from './locales/en/shortcuts.json';
import enReview from './locales/en/review.json';
import enImages from './locales/en/images.json';
import enRuns from './locales/en/runs.json';
import enRules from './locales/en/rules.json';
import enTeam from './locales/en/team.json';
import enAudit from './locales/en/audit.json';
import enBatch from './locales/en/batch.json';
import ptCommon from './locales/pt-BR/common.json';
import ptOverview from './locales/pt-BR/overview.json';
import ptCatalog from './locales/pt-BR/catalog.json';
import ptProduct from './locales/pt-BR/product.json';
import ptArchitecture from './locales/pt-BR/architecture.json';
import ptSettings from './locales/pt-BR/settings.json';
import ptIssues from './locales/pt-BR/issues.json';
import ptErrors from './locales/pt-BR/errors.json';
import ptTemplates from './locales/pt-BR/templates.json';
import ptAttributes from './locales/pt-BR/attributes.json';
import ptInstructions from './locales/pt-BR/instructions.json';
import ptEnrichment from './locales/pt-BR/enrichment.json';
import ptWorkflow from './locales/pt-BR/workflow.json';
import ptShortcuts from './locales/pt-BR/shortcuts.json';
import ptReview from './locales/pt-BR/review.json';
import ptImages from './locales/pt-BR/images.json';
import ptRuns from './locales/pt-BR/runs.json';
import ptRules from './locales/pt-BR/rules.json';
import ptTeam from './locales/pt-BR/team.json';
import ptAudit from './locales/pt-BR/audit.json';
import ptBatch from './locales/pt-BR/batch.json';
import esCommon from './locales/es/common.json';
import esOverview from './locales/es/overview.json';
import esCatalog from './locales/es/catalog.json';
import esProduct from './locales/es/product.json';
import esArchitecture from './locales/es/architecture.json';
import esSettings from './locales/es/settings.json';
import esIssues from './locales/es/issues.json';
import esErrors from './locales/es/errors.json';
import esTemplates from './locales/es/templates.json';
import esAttributes from './locales/es/attributes.json';
import esInstructions from './locales/es/instructions.json';
import esEnrichment from './locales/es/enrichment.json';
import esWorkflow from './locales/es/workflow.json';
import esShortcuts from './locales/es/shortcuts.json';
import esReview from './locales/es/review.json';
import esImages from './locales/es/images.json';
import esRuns from './locales/es/runs.json';
import esRules from './locales/es/rules.json';
import esTeam from './locales/es/team.json';
import esAudit from './locales/es/audit.json';
import esBatch from './locales/es/batch.json';
import type { Resources } from './translator';

/** Every namespace; the ones of the 1.0 screens start empty and are filled by their owners (ui-spec §10). */
export const NAMESPACES = [
  'common',
  'overview',
  'catalog',
  'product',
  'architecture',
  'settings',
  'issues',
  'errors',
  'templates',
  'attributes',
  'instructions',
  'enrichment',
  'workflow',
  'shortcuts',
  'review',
  'images',
  'runs',
  'rules',
  'team',
  'audit',
  'batch',
] as const;

export const resources: Resources = {
  en: {
    common: enCommon,
    overview: enOverview,
    catalog: enCatalog,
    product: enProduct,
    architecture: enArchitecture,
    settings: enSettings,
    issues: enIssues,
    errors: enErrors,
    templates: enTemplates,
    attributes: enAttributes,
    instructions: enInstructions,
    enrichment: enEnrichment,
    workflow: enWorkflow,
    shortcuts: enShortcuts,
    review: enReview,
    images: enImages,
    runs: enRuns,
    rules: enRules,
    team: enTeam,
    audit: enAudit,
    batch: enBatch,
  },
  'pt-BR': {
    common: ptCommon,
    overview: ptOverview,
    catalog: ptCatalog,
    product: ptProduct,
    architecture: ptArchitecture,
    settings: ptSettings,
    issues: ptIssues,
    errors: ptErrors,
    templates: ptTemplates,
    attributes: ptAttributes,
    instructions: ptInstructions,
    enrichment: ptEnrichment,
    workflow: ptWorkflow,
    shortcuts: ptShortcuts,
    review: ptReview,
    images: ptImages,
    runs: ptRuns,
    rules: ptRules,
    team: ptTeam,
    audit: ptAudit,
    batch: ptBatch,
  },
  es: {
    common: esCommon,
    overview: esOverview,
    catalog: esCatalog,
    product: esProduct,
    architecture: esArchitecture,
    settings: esSettings,
    issues: esIssues,
    errors: esErrors,
    templates: esTemplates,
    attributes: esAttributes,
    instructions: esInstructions,
    enrichment: esEnrichment,
    workflow: esWorkflow,
    shortcuts: esShortcuts,
    review: esReview,
    images: esImages,
    runs: esRuns,
    rules: esRules,
    team: esTeam,
    audit: esAudit,
    batch: esBatch,
  },
};
