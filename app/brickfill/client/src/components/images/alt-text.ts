type Translate = (key: string, params?: Record<string, unknown>) => string;

/**
 * The text alternative of a product photo: what it shows, not that it is a picture. The generated title, then the view
 * (front, back, … from the image's own role) and the place it has in the set. A view with no word in this language is
 * left out rather than shown as a code.
 */
export function altText(
  t: Translate,
  exists: (key: string) => boolean,
  input: { title: string; role: string | null; position: number | null }
): string {
  const roleKey = input.role ? `images:alt.role.${input.role}` : null;
  const place =
    input.position === null
      ? t('images:alt.candidate')
      : input.position === 1
        ? t('images:alt.cover')
        : t('images:alt.position', { position: input.position });
  return [input.title.trim(), roleKey && exists(roleKey) ? t(roleKey) : null, place].filter(Boolean).join(', ');
}
