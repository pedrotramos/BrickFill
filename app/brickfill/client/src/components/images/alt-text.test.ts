import { describe, expect, it } from 'vitest';
import { altText } from './alt-text';

const t = (key: string, params?: Record<string, unknown>) => `${key}${params ? JSON.stringify(params) : ''}`;
const known = (key: string) => key.endsWith('.FRONT') || key.endsWith('.BACK');

describe('altText', () => {
  it('names the product, the view and the place of the picture', () => {
    expect(altText(t, known, { title: 'Echo H6', role: 'FRONT', position: 1 })).toBe(
      'Echo H6, images:alt.role.FRONT, images:alt.cover'
    );
    expect(altText(t, known, { title: 'Echo H6', role: 'BACK', position: 3 })).toBe(
      'Echo H6, images:alt.role.BACK, images:alt.position{"position":3}'
    );
    expect(altText(t, known, { title: 'Echo H6', role: 'BACK', position: null })).toBe(
      'Echo H6, images:alt.role.BACK, images:alt.candidate'
    );
  });

  it('leaves out a view it has no word for, and an empty title', () => {
    expect(altText(t, known, { title: 'Echo H6', role: 'WEIRD', position: 2 })).toBe(
      'Echo H6, images:alt.position{"position":2}'
    );
    expect(altText(t, known, { title: '', role: null, position: 1 })).toBe('images:alt.cover');
  });
});
