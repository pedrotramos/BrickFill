/**
 * The app's global coarse-pointer rule (index.css) gives every button, tab, option, summary and trigger a 44 px minimum
 * height, and its transition rule keeps those from fading. These classes are only for what that rule does not name: the
 * custom radio and checkbox rows (`role=radio` / `role=checkbox`), the flex-laid-out links and the text areas of this
 * screen. A button never needs them.
 */
export const TOUCH = '[@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11';
export const NO_FADE = 'transition-colors!';
export const TOUCH_BUTTON = `${TOUCH} ${NO_FADE}`;
