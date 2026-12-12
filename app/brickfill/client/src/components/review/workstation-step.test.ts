import { describe, expect, it } from 'vitest';
import { ownsValueKeys, stepFromParams, withStep } from './workstation-step';

describe('the step of the workstation lives in the address (?step=images)', () => {
  it('opens on Content unless the link says Images', () => {
    expect(stepFromParams(new URLSearchParams(''))).toBe('content');
    expect(stepFromParams(new URLSearchParams('step=images'))).toBe('images');
    expect(stepFromParams(new URLSearchParams('step=content'))).toBe('content');
  });

  it('reads a hostile or unknown value as Content', () => {
    for (const value of ['', 'IMAGES', 'images ', '../x', '<script>', 'images&step=content']) {
      expect(stepFromParams(new URLSearchParams({ step: value }))).toBe('content');
    }
  });

  it('writes Images into the address and removes the parameter for Content, keeping everything else', () => {
    expect(withStep(new URLSearchParams('from=queue'), 'images').toString()).toBe('from=queue&step=images');
    expect(withStep(new URLSearchParams('from=queue&step=images'), 'content').toString()).toBe('from=queue');
    expect(withStep(new URLSearchParams('step=images'), 'images').toString()).toBe('step=images');
  });

  it('does not change the object it was given', () => {
    const params = new URLSearchParams('a=1');
    withStep(params, 'images');
    expect(params.toString()).toBe('a=1');
  });
});

describe('who owns the single-key shortcuts for values (A accept, E edit, R clear)', () => {
  it('Content owns them; the Images step does not, so A there means "confirm the images"', () => {
    expect(ownsValueKeys('content')).toBe(true);
    expect(ownsValueKeys('images')).toBe(false);
  });
});
