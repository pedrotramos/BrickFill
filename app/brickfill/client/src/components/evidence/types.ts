import type { EvidenceState } from '../../lib/evidence';
import type { IssueRow } from '../../lib/issues';
import type { Criticality, ManualEvidence } from '../../lib/manual-evidence';

export interface EvidenceReference {
  url: string;
  source_title?: string;
  source_tier?: string;
  excerpt?: string;
  evidence_id?: string;
  fact_name?: string;
  fact_value?: string;
  captured_at?: string | null;
  screenshot_path?: string | null;
  crop_path?: string | null;
  capture_status?: string;
  capture_error?: string | null;
  capture_code?: string | null;
  /** 1 = the most reputable source of the attribute (set by the job since reference captures). */
  source_rank?: number | null;
  /** The one capture shown for the value. */
  is_reference?: boolean | null;
}

export interface HumanOverride {
  value: string;
  reason: string;
  created_by: string;
  created_at: string;
}

/** Everything the review shows about one attribute of the product. */
export interface AttributeView {
  code: string;
  name: string;
  required: boolean;
  applicable: boolean;
  /** The agent found a value but could not publish it (no evidence, conflict, out of vocabulary). */
  candidateOnly: boolean;
  candidateLabel: string | null;
  aiValue: string | null;
  effectiveValue: string | null;
  confidence: number | string | null | undefined;
  /** How much proof an edit needs, from the review bundle. Absent = unknown: no class label, evidence required. */
  criticality?: Criticality | null;
  override?: HumanOverride;
  /** Sources that back the value, most reputable first. */
  references: EvidenceReference[];
  /** The source whose crop is the value's reference capture, if any could show it. */
  reference: EvidenceReference | null;
  manualEvidence: ManualEvidence[];
  captureExpected: boolean;
  evidence: EvidenceState;
  observation: string | null;
  reasons: string[];
  issues: IssueRow[];
}
