/**
 * Every control of the gallery is at least 44 x 44 on a touch screen by its own classes (WCAG 2.5.5), not by a global
 * rule: a tile, a button, a link and a popover trigger all carry them. Buttons never fade: AppKit's `transition: all`
 * is replaced here by colour transitions only.
 */
export const TOUCH = '[@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11';
export const NO_FADE = 'transition-colors!';
export const TOUCH_BUTTON = `${TOUCH} ${NO_FADE}`;
