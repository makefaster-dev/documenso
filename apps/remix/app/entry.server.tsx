import { PassThrough, Transform } from 'node:stream';
import { APP_I18N_OPTIONS } from '@documenso/lib/constants/i18n';
import { dynamicActivate, extractLocaleData } from '@documenso/lib/utils/i18n';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { createReadableStreamFromReadable } from '@react-router/node';
import { isbot } from 'isbot';
import type { RenderToPipeableStreamOptions } from 'react-dom/server';
import { renderToPipeableStream } from 'react-dom/server';
import type { AppLoadContext, EntryContext } from 'react-router';
import { ServerRouter } from 'react-router';

import { langCookie } from './storage/lang-cookie.server';

export const streamTimeout = 5_000;

/**
 * Strip preload hints that compete with first paint from the rendered
 * document: the framework emits a modulepreload for every static import in
 * the route graph plus an eager image preload, and on cold loads those fetches
 * contend with the render-blocking stylesheet and the text font. The modules
 * still load on demand through the module graph once the entry script runs.
 */
const PRELOAD_HINT_PATTERN = /<link\b[^>]*rel="(?:modulepreload|preload)"[^>]*\/?>/g;

// A tag can be split across stream chunks; any partial tag must start at the
// last "<" of the chunk, so hold everything from there back until more data
// (or the end of the stream) arrives.
const createPreloadHintStripper = () => {
  let carry = '';

  return new Transform({
    transform(chunk, _encoding, callback) {
      const text = carry + chunk.toString('utf8');
      const lastTagStart = text.lastIndexOf('<');
      const boundary = lastTagStart >= 0 && text.length - lastTagStart < 512 ? lastTagStart : text.length;

      carry = text.slice(boundary);

      callback(null, text.slice(0, boundary).replace(PRELOAD_HINT_PATTERN, ''));
    },
    flush(callback) {
      callback(null, carry.replace(PRELOAD_HINT_PATTERN, ''));
    },
  });
};

export default async function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
  loadContext: AppLoadContext,
) {
  let language = await langCookie.parse(request.headers.get('cookie') ?? '');

  if (!APP_I18N_OPTIONS.supportedLangs.includes(language)) {
    language = extractLocaleData({ headers: request.headers }).lang;
  }

  await dynamicActivate(language);

  // Threaded into ServerRouter so React Router applies the nonce to the
  // scripts it injects (route manifest, hydration data, module preloads).
  // The same nonce is also exposed to the React tree via the root loader so
  // our own inline scripts/styles can carry it.
  const nonce = loadContext.nonce || undefined;

  return new Promise((resolve, reject) => {
    let shellRendered = false;
    const userAgent = request.headers.get('user-agent');

    // Ensure requests from bots and SPA Mode renders wait for all content to load before responding
    // https://react.dev/reference/react-dom/server/renderToPipeableStream#waiting-for-all-content-to-load-for-crawlers-and-static-generation
    const readyOption: keyof RenderToPipeableStreamOptions =
      (userAgent && isbot(userAgent)) || routerContext.isSpaMode ? 'onAllReady' : 'onShellReady';

    const { pipe, abort } = renderToPipeableStream(
      <I18nProvider i18n={i18n}>
        <ServerRouter context={routerContext} url={request.url} nonce={nonce} />
      </I18nProvider>,
      {
        nonce,
        [readyOption]() {
          shellRendered = true;
          const body = new PassThrough();
          const stream = createReadableStreamFromReadable(body.pipe(createPreloadHintStripper()));

          responseHeaders.set('Content-Type', 'text/html');

          // Give unauthenticated document responses a short freshness window so
          // repeat visits within it skip the server round trip entirely. Kept
          // `private` so shared caches never hold a copy, and skipped whenever a
          // session cookie is present so signed-in HTML is never reused.
          const hasSessionCookie = (request.headers.get('cookie') ?? '').includes('sessionId');

          if (request.method === 'GET' && !hasSessionCookie && !responseHeaders.has('Cache-Control')) {
            responseHeaders.set('Cache-Control', 'private, max-age=60');
          }

          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            }),
          );

          pipe(body);
        },
        onShellError(error: unknown) {
          reject(error);
        },
        onError(error: unknown) {
          responseStatusCode = 500;
          // Log streaming rendering errors from inside the shell.  Don't log
          // errors encountered during initial shell rendering since they'll
          // reject and get logged in handleDocumentRequest.
          if (shellRendered) {
            console.error(error);
          }
        },
      },
    );

    // Abort the rendering stream after the `streamTimeout` so it has time to
    // flush down the rejected boundaries
    setTimeout(abort, streamTimeout + 1000);
  });
}
