// A local bot-wall server for the wall tests (DESIGN botwall-research-20261203 §12).
// 127.0.0.1 only, synthetic pages only, no live network. Every request is recorded
// (path and headers, in arrival order) so a test can say what reached the "site".
//
// One server, one mode per path prefix:
//   /odd-title/...   blocked-odd-title, fixture (i): HTTP 403 whose title ("Blocked")
//                    is in no wall list and whose page has no challenge to solve, the
//                    shape of Reddit's "blocked by network security" page. A window's
//                    cleared test must NOT fire on it.
//   /captcha/...     a 403 CAPTCHA page with an ordinary title (DataDome's shape): the
//                    human can still solve it, so the window must keep waiting.
//   /policy/...      policy-json, fixture (iv): any `.json` path is refused with 403 for
//                    every client; any other path is a 200 page that sets a cookie.
//   /rate/...        the 429 variant of /policy/: `.json` answers 429 + Retry-After.
//   /pdf-needs-chrome/doc.pdf
//                    pdf-needs-chrome, fixture (iii): the PDF's bytes only for a request
//                    that carries `sec-ch-ua` (Chrome's own client hints); anything else
//                    (Node's https stack) gets 403.
//   /echo            a 200 page; the request's headers are in `hits` for the echo pins.
//   anything else    a 200 page that sets a cookie (a cleared site).
import fs from 'node:fs';
import http from 'node:http';

// The PDF make-pdf.mjs generated (text: "Cascadia tide gauge records 1899 to 2026").
const SAMPLE_PDF = new URL('./web-fetch/sample.pdf', import.meta.url);

const PAGE = (title) =>
  `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>${'Ordinary page text. '.repeat(40)}</p></body></html>`;
const ODD_TITLE_403 =
  "<html><head><title>Blocked</title></head><body><p>You've been blocked by network security.</p></body></html>";
const CAPTCHA_403 =
  '<html><head><title>Example Shop</title></head><body><p>Please verify you are human.</p>' +
  // DataDome's marker as inert text in a script, so a browser loading this fetches nothing off-host.
  "<script>var dd={host:'geo.captcha-delivery.com'};</script></body></html>";

export { CAPTCHA_403, ODD_TITLE_403 };

/** Start the server. Resolves to { base, hits, pdf, close }. */
export async function startWallServer() {
  const hits = [];
  const pdf = fs.readFileSync(SAMPLE_PDF);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    hits.push({ path: url.pathname, headers: { ...req.headers }, rawHeaders: [...req.rawHeaders] });
    const html = (status, body, extra = {}) => res.writeHead(status, { 'content-type': 'text/html', ...extra }).end(body);
    const json = url.pathname.endsWith('.json');
    if (url.pathname.startsWith('/odd-title/')) return html(403, ODD_TITLE_403);
    if (url.pathname.startsWith('/captcha/')) return html(403, CAPTCHA_403);
    if (url.pathname.startsWith('/policy/') && json) return html(403, ODD_TITLE_403);
    if (url.pathname.startsWith('/rate/') && json) return html(429, ODD_TITLE_403, { 'retry-after': '120' });
    if (url.pathname === '/pdf-needs-chrome/doc.pdf') {
      if (!req.headers['sec-ch-ua']) return html(403, ODD_TITLE_403);
      return res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': pdf.length }).end(pdf);
    }
    return html(200, PAGE('Cleared Page'), { 'set-cookie': 'site=1; Path=/' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    hits,
    pdf,
    close: () => new Promise((r) => server.close(r)),
  };
}
