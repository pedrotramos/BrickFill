import { describe, expect, it } from 'vitest';
import { explainRules, type ExplainResponse, type RulesSnapshot } from '../rules/explain';
import { manifest } from '../rules/test-harness';
import { DEFAULT_IMAGE_RULES, IMAGE_RULE_KEYS, imageRulesFrom } from './rules';

const M = manifest();
const empty: RulesSnapshot = { app: null, scopes: [], templates: [], instructionsVersion: null };
const place = { department_id: 'D1', category_id: 'C1', category: 'Cat', subcategory_id: '100', subcategory: 'Sub' };
const target: ExplainResponse['target'] = { scope: 'subcategory', id: '100', name: 'Sub' };
const explain = (snapshot: Partial<RulesSnapshot> = {}) =>
  explainRules({ manifest: M, deploymentProfile: 'default', snapshot: { ...empty, ...snapshot }, place, target });

describe('the images.* rules group (design 4.11)', () => {
  it('is in the content manifest as settings keys, each with a profile default', () => {
    expect([...IMAGE_RULE_KEYS]).toEqual([
      'images_enabled',
      'images_required',
      'images_min_images',
      'images_max_images',
      'images_recommended_min',
      'images_max_candidates',
      'images_reject_below',
      'images_min_side',
      'images_min_sharpness',
      'images_canvas',
      'images_aspect',
      'images_background',
      'images_fill_percent',
      'images_format',
      'images_allow_non_white',
      'images_allowed_roles',
      'images_min_consistency',
      'images_require_rights_cleared',
    ]);
    for (const key of IMAGE_RULE_KEYS) {
      expect(M.overrides[key], key).toBeDefined();
      expect(M.overrides[key]!.group, key).toBeUndefined();
      expect(M.profile_defaults.default![key], key).toBeDefined();
    }
  });

  it('keeps the legacy keys as they were (aliases of min_side and background)', () => {
    expect(M.overrides.image_min_width).toBeDefined();
    expect(M.overrides.image_min_height).toBeDefined();
  });

  it('defaults are the neutral e-commerce values of the design, and the profile agrees with them', () => {
    expect(DEFAULT_IMAGE_RULES).toMatchObject({
      enabled: true,
      required: false,
      minImages: 1,
      maxImages: 5,
      recommendedMin: 3,
      maxCandidates: 12,
      rejectBelow: 600,
      minSide: 1000,
      canvas: 2000,
      aspect: '1:1',
      background: '#FFFFFF',
      fillPercent: 85,
      format: 'jpeg',
      allowNonWhite: false,
      minConsistency: 80,
      requireRightsCleared: false,
    });
    expect(imageRulesFrom(explain())).toEqual(DEFAULT_IMAGE_RULES);
  });

  it('requiring images is off by default, and explain says the default comes from the profile', () => {
    const response = explain();
    const required = response.effective.find((item) => item.key === 'images_required')!;
    const minimum = response.effective.find((item) => item.key === 'images_min_images')!;
    expect(required).toMatchObject({ value: false, origin: { layer: 'BASE' } });
    expect(minimum.value).toBe(1); // turning required on means at least one image
  });

  it('a category override wins over the profile and explain says where it came from', () => {
    const response = explain({
      scopes: [
        {
          scope: 'category',
          scopeId: 'C1',
          scopeName: 'Cat',
          contentProfile: null,
          overrides: { images_max_images: 3, images_require_rights_cleared: true },
          version: 4,
        },
      ],
    });
    const rules = imageRulesFrom(response);
    expect(rules.maxImages).toBe(3);
    expect(rules.requireRightsCleared).toBe(true);
    expect(rules.minSide).toBe(1000);
    const origin = response.effective.find((item) => item.key === 'images_max_images')!;
    expect(origin.origin).toMatchObject({ layer: 'CATEGORY', recordId: 'C1', revision: 4 });
    expect(origin.shadowed).toEqual([{ layer: 'BASE', recordId: 'default', value: 5 }]);
  });

  it('a value that is not valid for its key falls back to the default instead of loosening a rule', () => {
    const response = explain();
    for (const item of response.effective) {
      if (item.key === 'images_max_images') item.value = 'lots';
      if (item.key === 'images_require_rights_cleared') item.value = 'yes';
      if (item.key === 'images_min_images') item.value = -4;
    }
    const rules = imageRulesFrom(response);
    expect(rules.maxImages).toBe(5);
    expect(rules.requireRightsCleared).toBe(false);
    expect(rules.minImages).toBe(1);
  });

  it('never lets the minimum exceed the maximum', () => {
    const response = explain({
      app: { contentProfile: null, overrides: { images_min_images: 6, images_max_images: 4 }, version: 1 },
    });
    const rules = imageRulesFrom(response);
    expect(rules.minImages).toBeLessThanOrEqual(rules.maxImages);
  });
});
