import type { MessageTree, Resources } from './translator';

/*
 * The en-XA pseudo-locale (dev builds only): every English message with accents and about 40 percent more letters, so a
 * layout pass shows what a longer language (German, Portuguese) would do to a state tag, a button or a tab. Words are
 * lengthened in place with extra accented vowels, never padded with spaces, so a word that cannot wrap is the
 * worst case. {{placeholders}} are kept as they are.
 */

export const PSEUDO_LANGUAGE = 'en-XA';
/** Share of letters added to every word. */
export const PSEUDO_EXPANSION = 0.4;

const ACCENTS: Record<string, string> = {
  a: 'á',
  b: 'ƀ',
  c: 'ç',
  d: 'ð',
  e: 'é',
  f: 'ƒ',
  g: 'ĝ',
  h: 'ĥ',
  i: 'í',
  j: 'ĵ',
  k: 'ķ',
  l: 'ĺ',
  m: 'ɱ',
  n: 'ñ',
  o: 'ó',
  p: 'þ',
  q: 'ǫ',
  r: 'ŕ',
  s: 'š',
  t: 'ţ',
  u: 'ú',
  v: 'ṽ',
  w: 'ŵ',
  x: 'ẋ',
  y: 'ý',
  z: 'ž',
  A: 'Á',
  B: 'Ɓ',
  C: 'Ç',
  D: 'Ð',
  E: 'É',
  F: 'Ƒ',
  G: 'Ĝ',
  H: 'Ĥ',
  I: 'Í',
  J: 'Ĵ',
  K: 'Ķ',
  L: 'Ĺ',
  M: 'Ṁ',
  N: 'Ñ',
  O: 'Ó',
  P: 'Þ',
  Q: 'Ǫ',
  R: 'Ŕ',
  S: 'Š',
  T: 'Ţ',
  U: 'Ú',
  V: 'Ṽ',
  W: 'Ŵ',
  X: 'Ẋ',
  Y: 'Ý',
  Z: 'Ž',
};
const VOWELS = new Set('aeiouAEIOUáéíóúÁÉÍÓÚ');
/** A placeholder: it must come out unchanged. */
const KEEP = /({{\s*\w+\s*}})/g;

/** A run of ASCII letters, accented and lengthened by repeating its last vowel (its last letter when it has none). */
function pseudoWord(word: string): string {
  const accented = Array.from(word, (char) => ACCENTS[char] ?? char);
  const extra = Math.ceil(accented.length * PSEUDO_EXPANSION);
  let lastVowel = -1;
  accented.forEach((char, position) => {
    if (VOWELS.has(char)) lastVowel = position;
  });
  const index = lastVowel >= 0 ? lastVowel : accented.length - 1;
  accented.splice(index, 0, ...Array<string>(extra).fill(accented[index]));
  return accented.join('');
}

/** One message in en-XA. */
export function pseudoLocalize(text: string): string {
  return text
    .split(KEEP)
    .map((part, position) => (position % 2 === 1 ? part : part.replace(/[A-Za-z]+/g, pseudoWord)))
    .join('');
}

function pseudoTree(tree: MessageTree): MessageTree {
  const out: MessageTree = {};
  for (const [key, value] of Object.entries(tree)) {
    out[key] = typeof value === 'string' ? pseudoLocalize(value) : pseudoTree(value);
  }
  return out;
}

/** The en-XA resources derived from the English ones. */
export function pseudoResources(english: Resources[string]): Resources[string] {
  return Object.fromEntries(Object.entries(english).map(([namespace, tree]) => [namespace, pseudoTree(tree)]));
}
