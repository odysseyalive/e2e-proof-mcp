/**
 * sign-in-hops.ts — whether a session read was sent through a sign-in step on its way.
 * Shared by web_fetch's session reads (src/tools/web-fetch.ts) and session_status's
 * probe (src/tools/session.ts): both roll the session's jar forward after a read, and
 * neither may after a chain that needed a login (engineering-security i1 F2).
 */

import type { Page } from 'playwright';
import { looksLikeSignIn } from './login-done.js';

/**
 * Whether a session read's main frame was sent through a sign-in step (looksLikeSignIn) on
 * its way, while the asked URL is none: every main-frame document request, each redirect
 * hop of a chain included, as Chrome reports it (Network.requestWillBeSent, as web-fetch.ts watchHops).
 * A 302 through /login never commits, so where the page committed and where it was read
 * both miss it (engineering-security i1 F2). Watch only: no Fetch, no route, nothing paused
 * or reordered (web-fetch.ts watchHops says why). Only the yes or no is kept, never a URL: a sign-in
 * hop carries codes and tokens.
 */
export async function watchSignInHops(page: Page, url: string): Promise<{ seen: () => boolean }> {
  const cdp = await page.context().newCDPSession(page);
  const tree = (await cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
  const mainFrame = tree.frameTree.frame.id;
  const askedSignIn = looksLikeSignIn(url);
  let seen = false;
  cdp.on('Network.requestWillBeSent', (e: { type?: string; frameId?: string; request: { url: string } }) => {
    if (seen || askedSignIn || e.type !== 'Document' || e.frameId !== mainFrame) return;
    if (looksLikeSignIn(e.request.url)) seen = true;
  });
  await cdp.send('Network.enable');
  return { seen: () => seen };
}
