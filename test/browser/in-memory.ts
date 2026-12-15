import type { FastifyInstance, HTTPMethods } from 'fastify';
import type { Page } from 'playwright';
import { multipart } from '../fixtures.js';

/** サーバーを起動せず、Chromiumの要求をFastifyのルートへ渡す。 */
export async function injectPage(page: Page, app: FastifyInstance, origin: string, file?: { name: string; bytes: Buffer }) {
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.endsWith('/events')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: []\n\n' });
    const headers = { ...await req.allHeaders(), host: url.host };
    delete (headers as Record<string, string>)['content-length'];
    let payload = req.postDataBuffer() || undefined;
    if (file && req.method() === 'POST' && url.pathname.endsWith('/assets') && !payload?.includes(file.bytes)) {
      // CDPがマルチパートのファイルを省略した場合に、選んだファイルの実データを補う。
      const boundary = (headers as Record<string, string>)['content-type']?.match(/boundary=(.*)/)?.[1];
      if (!boundary) throw new Error('ファイル送信の区切りがありません。');
      payload = multipart(file.bytes, file.name, boundary).payload;
    }
    const response = await app.inject({ method: req.method() as HTTPMethods, url: url.pathname + url.search, headers,
      payload });
    const responseHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) {
      responseHeaders[name] = Array.isArray(value) ? value.join(', ') : String(value);
    }
    await route.fulfill({ status: response.statusCode, headers: responseHeaders, body: response.rawPayload });
  });
}
