/**
 * The URL to put in an `href` or `src`, or null. Only absolute `https:` URLs without embedded credentials pass:
 * `javascript:`, `data:`, `http:`, relative and protocol-relative values are all refused. Returns the parsed (canonical)
 * form, so what is rendered is exactly what was checked. Every external link built from data (evidence sources, image
 * sources) goes through this.
 */
export function safeUrl(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function isSafeUrl(value: string | null | undefined): boolean {
  return safeUrl(value) !== null;
}
