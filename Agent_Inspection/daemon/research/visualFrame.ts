/**
 * The page that shows a research visual: HTML and script written by an agent that reads sources nobody vetted.
 * The Research tab loads this page in a sandboxed frame and posts the visual to it, and it puts the visual in a
 * second frame. The visual inherits this page's rules (no requests, no storage, no access to Waystation), and because
 * this page may not frame any address, the visual cannot send data out by navigating itself either.
 *
 * Known limit: browsers have no switch for WebRTC. It is removed from the visual's window, but a determined script could
 * get it back from a nested frame. The agent can search the web anyway, so docs/research.md describes that risk.
 */
export const VISUAL_FRAME_PATH = '/research-visual';

export const VISUAL_FRAME_CSP = [
  'sandbox allow-scripts', "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", 'img-src data: blob:', 'font-src data:',
  "frame-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'",
].join('; ');

/** Runs first inside the visual: reports its height, and script errors that would otherwise only show as a blank chart. */
const VISUAL_SCRIPT = `delete window.RTCPeerConnection; delete window.webkitRTCPeerConnection;
(() => {
  const send = (message) => window.parent.postMessage(message, '*');
  addEventListener('error', (event) => send({ visual: 'error', message: String(event.message).slice(0, 300) }));
  addEventListener('DOMContentLoaded', () => new ResizeObserver(() => send({ visual: 'height', height: Math.ceil(document.body.getBoundingClientRect().height) })).observe(document.body));
})();`;

export const VISUAL_FRAME_HTML = `<!doctype html><meta charset="utf-8"><title>Research visual</title>
<style>html,body{height:100%;margin:0}iframe{display:block;width:100%;height:100%;border:0}</style><body><script>
const host = window.parent;
let inner;
addEventListener('message', (event) => {
  if (event.source === host && event.data && typeof event.data.html === 'string') {
    if (inner) inner.remove();
    inner = document.createElement('iframe');
    inner.setAttribute('sandbox', 'allow-scripts');
    inner.srcdoc = '<!doctype html><script>' + ${JSON.stringify(VISUAL_SCRIPT)} + '<\\/script>' + event.data.html;
    document.body.append(inner);
  } else if (inner && event.source === inner.contentWindow) host.postMessage(event.data, '*');
});
host.postMessage({ visual: 'ready' }, '*');
</script>`;
