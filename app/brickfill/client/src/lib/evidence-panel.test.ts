import { describe, expect, it } from 'vitest';
import { buildSourceLadder, cropViewOptions, editorialChecks, highlightFor, type LadderSource } from './evidence';

const source = (over: Partial<LadderSource>): LadderSource => ({
  url: 'https://a.example/p',
  source_tier: 'official',
  capture_status: 'COMPLETE',
  crop_path: '/v/crop.png',
  screenshot_path: '/v/page.png',
  ...over,
});

describe('cropViewOptions', () => {
  it('offers Crop and Full page, crop first, when both captures exist', () => {
    expect(cropViewOptions(source({}))).toEqual({ modes: ['crop', 'page'], initial: 'crop' });
  });
  it('offers only what exists', () => {
    expect(cropViewOptions(source({ crop_path: null }))).toEqual({ modes: ['page'], initial: 'page' });
    expect(cropViewOptions(source({ screenshot_path: null }))).toEqual({ modes: ['crop'], initial: 'crop' });
  });
  it('is empty without a reference or without captures', () => {
    expect(cropViewOptions(null)).toEqual({ modes: [], initial: null });
    expect(cropViewOptions(source({ crop_path: null, screenshot_path: null }))).toEqual({ modes: [], initial: null });
  });
});

describe('highlightFor', () => {
  it('outlines the matched value on the crop only', () => {
    expect(highlightFor('crop')).toEqual({ outline: true, labelKey: 'attributes:evidencePanel.matchedValue' });
    expect(highlightFor('page')).toEqual({ outline: false, labelKey: null });
  });
});

describe('buildSourceLadder', () => {
  it('marks the reference as used and the better sources that failed as fallbacks with their reason', () => {
    const failed = source({
      url: 'https://official.example/p',
      capture_status: 'NO_MATCH',
      capture_code: 'NOT_ON_PAGE',
      crop_path: null,
    });
    const used = source({ url: 'https://shop.example/p', source_tier: 'recognized_retailer' });
    const steps = buildSourceLadder([failed, used], used, { captureExpected: true, manualReference: false });
    expect(steps.map((step) => step.state)).toEqual(['skipped', 'used']);
    expect(steps[0].reasonKey).toBe('NOT_ON_PAGE');
    expect(steps[1].reasonKey).toBeNull();
    expect(steps.map((step) => step.rank)).toEqual([1, 2]);
  });
  it('marks the sources after the reference as spare', () => {
    const used = source({});
    const spare = source({ url: 'https://b.example/p' });
    const steps = buildSourceLadder([used, spare], used, { captureExpected: true, manualReference: false });
    expect(steps.map((step) => step.state)).toEqual(['used', 'spare']);
  });
  it("shows no source as used when the reviewer's own capture stands for the value", () => {
    const steps = buildSourceLadder([source({})], source({}), { captureExpected: true, manualReference: true });
    expect(steps.some((step) => step.state === 'used')).toBe(false);
  });
  it('does not call text-only sources failed when no capture was expected', () => {
    const textOnly = source({ capture_status: undefined, crop_path: null, screenshot_path: null });
    const steps = buildSourceLadder([textOnly], null, { captureExpected: false, manualReference: false });
    expect(steps[0].state).toBe('spare');
    expect(steps[0].reasonKey).toBeNull();
  });
  it('is empty without sources', () => {
    expect(buildSourceLadder([], null, { captureExpected: true, manualReference: false })).toEqual([]);
  });
  it('gives unsafe links no href', () => {
    const bad = source({ url: 'javascript:alert(1)' });
    const [step] = buildSourceLadder([bad], bad, { captureExpected: true, manualReference: false });
    expect(step.href).toBeNull();
    expect(buildSourceLadder([source({})], null, { captureExpected: true, manualReference: false })[0].href).toBe(
      'https://a.example/p'
    );
  });
});

describe('editorialChecks (live, deterministic)', () => {
  it('counts the length against the limits', () => {
    const checks = editorialChecks('Hello', { maxLength: 4 });
    expect(checks).toContainEqual({ id: 'length', ok: false, params: { count: 5, min: 0, max: 4 } });
    expect(editorialChecks('Hello', { maxLength: 60 })[0]).toMatchObject({ id: 'length', ok: true });
  });
  it('flags banned terms case- and accent-insensitively and lists them', () => {
    const checks = editorialChecks('O MELHOR produto', { bannedTerms: ['melhor', 'grátis'] });
    expect(checks).toContainEqual({ id: 'banned', ok: false, params: { terms: 'melhor' } });
    expect(editorialChecks('Oferta gratis', { bannedTerms: ['grátis'] })).toContainEqual({
      id: 'banned',
      ok: false,
      params: { terms: 'grátis' },
    });
  });
  it('checks the vocabulary when one is given', () => {
    expect(editorialChecks('Blue', { vocabulary: ['Red', 'blue'] })).toContainEqual({
      id: 'vocabulary',
      ok: true,
      params: {},
    });
    expect(editorialChecks('Green', { vocabulary: ['Red'] })).toContainEqual({
      id: 'vocabulary',
      ok: false,
      params: {},
    });
  });
  it('has no banned or vocabulary rows without rules, and never throws on empty text', () => {
    expect(editorialChecks('', {}).map((check) => check.id)).toEqual(['length']);
    expect(editorialChecks('', { minLength: 1 })[0]).toMatchObject({ ok: false });
  });
});
