/** The steps of the review workstation and where the current one is kept: the address, so a link opens the right step. */
export type Step = 'content' | 'images';

const PARAMETER = 'step';

/** `?step=images` opens the Images step; anything else (absent, unknown, hostile) is Content. */
export function stepFromParams(params: URLSearchParams): Step {
  return params.get(PARAMETER) === 'images' ? 'images' : 'content';
}

/** The same address with the step written in (Images) or removed (Content, the default); the other parameters stay. */
export function withStep(params: URLSearchParams, step: Step): URLSearchParams {
  const next = new URLSearchParams(params);
  if (step === 'images') next.set(PARAMETER, 'images');
  else next.delete(PARAMETER);
  return next;
}

/**
 * The single-key shortcuts that act on the value in focus (A accept, E edit, R clear) belong to the Content step. On the
 * Images step there is no value in focus, and A confirms the images instead.
 */
export const ownsValueKeys = (step: Step): boolean => step === 'content';
