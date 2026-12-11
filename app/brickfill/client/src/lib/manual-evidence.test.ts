import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyDraft, evidencePayload } from './manual-evidence';

afterEach(() => vi.unstubAllGlobals());

describe('evidencePayload', () => {
  it('uploads the screenshot with the X-BrickFill-Upload header the server requires', async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ path: '/Volumes/a/b/c/x.png' }), { status: 201 })
    );
    vi.stubGlobal('fetch', fetchMock);
    const file = new File([new Uint8Array([0x89, 0x50])], 'shot.png', { type: 'image/png' });

    const body = await evidencePayload('1234567890123', 'net/weight', { ...emptyDraft, file });

    expect(body.screenshotPath).toBe('/Volumes/a/b/c/x.png');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/products/1234567890123/attributes/net%2Fweight/evidence-files');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('X-BrickFill-Upload')).toBe('1');
    expect(new Headers(init.headers).get('Content-Type')).toBe('image/png');
  });

  it('does not call the upload route without a screenshot', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await evidencePayload('1234567890123', 'color', { ...emptyDraft, sourceUrl: 'https://x.example', excerpt: 'red' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
