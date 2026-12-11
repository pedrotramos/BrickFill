/*
 * Compatibility module: the sheet was split into components/evidence/* (EvidencePanel, SourceLadder, CropViewer,
 * ValueEditor, AttributeBottomSheet). The product page still imports from here until it moves to the workstation.
 */
export { AttributeBottomSheet as AttributeSheet } from './evidence/AttributeBottomSheet';
export { AttributeTags, EvidenceTag } from './evidence/EvidenceTags';
export type { AttributeView, EvidenceReference, HumanOverride } from './evidence/types';
