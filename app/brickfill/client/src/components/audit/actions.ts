/** The events an action filter offers: the ones the app writes today (others still show, they just are not listed). */
export const FILTERABLE_ACTIONS = [
  'REVIEW_UPDATED',
  'ATTRIBUTE_CHECKED',
  'ATTRIBUTE_OVERRIDDEN',
  'ATTRIBUTE_OVERRIDE_REMOVED',
  'IMAGE_ORDER_CHANGED',
  'BATCH_APPROVED',
  'ENRICHMENT_REQUESTED',
  'TEAM_MEMBER_CHANGED',
  'TEAM_LIMITS_CHANGED',
  'BUDGET_ALERT',
  'SETTING_CHANGED',
] as const;
