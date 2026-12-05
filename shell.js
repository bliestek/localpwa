/* LocalPWA shell: unpacks the bundle from the URL fragment into Cache Storage and runs it in a full-screen iframe. */
(async function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const status = (msg) => { $('status').textContent = msg; };
  const base = new URL('./', location.href).href;

  const params = new URLSearchParams(location.hash.slice(1));
  const payload = params.get('app') || new URLSearchParams(location.search).get('app');
  if (!payload) {
    status('No app in this link. Open an HTML file from the LocalPWA app or Safari extension.');
    return;
  }

  try {
    const { LocalPWA } = window;
    const id = await LocalPWA.bundleId(payload);
    const bundle = await LocalPWA.decodeBundle(payload);
    await applyHead(bundle);

    if (!('serviceWorker' in navigator) || !('caches' in window)) {
      // Fallback: single-file render only.
      const entry = bundle.files[bundle.entry];
      $('app').srcdoc = entry.t != null ? entry.t : new TextDecoder().decode(LocalPWA.b64ToBytes(entry.b));
      return run();
    }

    status('Preparing for offline use…');
    await navigator.serviceWorker.register('sw.js', { scope: './' });
    await navigator.serviceWorker.ready;

    const cacheName = 'localpwa-app-' + id;
    const cache = await caches.open(cacheName);
    const entryURL = appPath(id, bundle.entry);
    if (!(await cache.match(entryURL))) {
      for (const [path, f] of Object.entries(bundle.files)) {
        const body = f.t != null ? f.t : LocalPWA.b64ToBytes(f.b);
        await cache.put(appPath(id, path), new Response(body, { headers: { 'Content-Type': LocalPWA.mimeFor(path) } }));
      }
    }
    $('app').src = entryURL;
    run();
  } catch (err) {
    console.error(err);
    status('Could not open this app: ' + err.message);
  }

  function appPath(id, path) {
    return new URL('a/' + id + '/' + path.split('/').map(encodeURIComponent).join('/'), base).href;
  }

  /** Colour behind the app = the colour at the top of the app, so any gap iOS leaves isn't white. */
  function syncBackground() {
    try {
      const doc = $('app').contentDocument;
      if (!doc || !doc.documentElement) return;
      let el = doc.elementFromPoint(doc.documentElement.clientWidth / 2, 2);
      for (; el; el = el.parentElement) {
        const bg = getComputedStyle(el).backgroundColor;
        if (bg && bg !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(bg)) {
          document.documentElement.style.background = bg;
          document.body.style.background = bg;
          return;
        }
      }
    } catch (_) { /* not readable yet */ }
  }

  /** After rotating, iOS reports the new size late and can leave the page scrolled: re-fit a few times. */
  function refit() {
    const fit = () => {
      window.scrollTo(0, 0);
      const h = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
      const f = $('app');
      f.style.height = Math.round(h) + 'px';
      f.style.width = window.innerWidth + 'px';
      syncBackground();
    };
    fit();
    requestAnimationFrame(fit);
    setTimeout(fit, 250);
    setTimeout(fit, 700);
  }

  function run() {
    document.body.classList.add('running');
    $('app').addEventListener('load', () => { syncBackground(); setTimeout(syncBackground, 500); });
    window.addEventListener('resize', refit);
    window.addEventListener('orientationchange', refit);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', refit);
    if (screen.orientation) screen.orientation.addEventListener('change', refit);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refit(); });
    refit();
    const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
    if (!standalone) {
      $('hint').classList.add('show');
      $('hint-close').onclick = () => $('hint').classList.remove('show');
    }
  }

  function setMeta(name, content) {
    let m = document.querySelector(`meta[name="${name}"]`);
    if (!m) { m = document.createElement('meta'); m.name = name; document.head.appendChild(m); }
    m.content = content;
  }

  function entryText(bundle) {
    const f = bundle.files[bundle.entry];
    if (!f) return '';
    return f.t != null ? f.t : new TextDecoder().decode(LocalPWA.b64ToBytes(f.b));
  }

  /** Any CSS colour -> #rrggbb, or null. */
  function toHex(color) {
    if (!color) return null;
    const g = document.createElement('canvas').getContext('2d');
    g.fillStyle = '#010203';
    g.fillStyle = color;
    const v = g.fillStyle;
    return /^#[0-9a-f]{6}$/i.test(v) && (v !== '#010203' || /^#010203$/i.test(color)) ? v : null;
  }

  /** Turns the page's own favicon / apple-touch-icon into a 180px PNG. */
  async function faviconIcon(bundle, html) {
    const found = LocalPWA.iconPath(html, bundle.entry, (p) => p in bundle.files);
    if (!found) return null;
    let src = found.url, blobURL = null;
    if (found.path) {
      const f = bundle.files[found.path];
      const blob = new Blob([f.t != null ? f.t : LocalPWA.b64ToBytes(f.b)], { type: LocalPWA.mimeFor(found.path) });
      src = blobURL = URL.createObjectURL(blob);
    }
    try {
      const isVector = /\.svg$/i.test(found.path || '') || /^data:image\/svg/i.test(src);
      return (await LocalPWA.drawIcon(src, isVector)).toDataURL('image/png');
    } catch (err) {
      console.warn('Favicon unusable, using generated icon', err);
      return null;
    } finally {
      if (blobURL) URL.revokeObjectURL(blobURL);
    }
  }

  async function applyHead(bundle) {
    const name = String(bundle.name || 'Web App').slice(0, 60);
    const html = entryText(bundle);
    const theme = toHex(bundle.theme) || toHex(LocalPWA.findThemeColor(html)) || '#1c1c1e';
    const icon = bundle.icon || (await faviconIcon(bundle, html)) || generateIcon(name, theme);
    document.title = name;
    setMeta('apple-mobile-web-app-title', name);
    setMeta('theme-color', theme);
    document.querySelector('link[rel="apple-touch-icon"]').href = icon;

    // Manifest as a data URL. start_url is this exact link so the installed app can rebuild itself
    // (home screen apps get their own storage, separate from Safari's).
    const manifest = {
      name, short_name: name.slice(0, 12), display: 'standalone', start_url: location.href, scope: base,
      theme_color: theme, background_color: '#ffffff', icons: [{ src: icon, sizes: '180x180', type: 'image/png' }]
    };
    const link = document.createElement('link');
    link.rel = 'manifest';
    link.href = 'data:application/manifest+json,' + encodeURIComponent(JSON.stringify(manifest));
    document.head.appendChild(link);
  }

  function generateIcon(name, theme) {
    const c = document.createElement('canvas');
    c.width = c.height = 180;
    const g = c.getContext('2d');
    g.fillStyle = theme;
    g.fillRect(0, 0, 180, 180);
    const n = parseInt(theme.slice(1), 16);
    const lum = 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
    g.fillStyle = lum > 160 ? '#111' : '#fff';
    g.font = '600 96px -apple-system, system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText((name.trim()[0] || '?').toUpperCase(), 90, 96);
    return c.toDataURL('image/png');
  }
})();
