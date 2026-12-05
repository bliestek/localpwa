/*
 * LocalPWA payload format (shared by the Safari extension, the hosted shell and the tests).
 *
 * bundle = { v: 1, name, entry, theme?, icon?, files: { "path": { t: "text" } | { b: "base64" } } }
 * payload = base64url( deflate-raw( UTF-8 JSON(bundle) ) )
 *
 * The native app builds the same format in Swift (NSData.compressed(using: .zlib) is raw DEFLATE).
 */
(function (g) {
  'use strict';
  const enc = new TextEncoder();
  const TEXT_EXT = new Set(['html', 'htm', 'css', 'js', 'mjs', 'json', 'svg', 'txt', 'xml', 'webmanifest', 'map', 'md', 'csv']);
  const MIME = {
    html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
    js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json',
    webmanifest: 'application/manifest+json', svg: 'image/svg+xml', txt: 'text/plain; charset=utf-8',
    xml: 'application/xml', md: 'text/markdown; charset=utf-8', csv: 'text/csv; charset=utf-8',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    ico: 'image/x-icon', avif: 'image/avif', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf',
    otf: 'font/otf', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', mp4: 'video/mp4',
    webm: 'video/webm', pdf: 'application/pdf', wasm: 'application/wasm'
  };

  const ext = (p) => (p.split('.').pop() || '').toLowerCase();
  const mimeFor = (p) => MIME[ext(p)] || 'application/octet-stream';

  function bytesToB64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function b64ToBytes(str) {
    str = str.replace(/-/g, '+').replace(/_/g, '/');
    while (str.length % 4) str += '=';
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const toB64url = (b) => bytesToB64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  async function through(bytes, stream) {
    const out = new Blob([bytes]).stream().pipeThrough(stream);
    return new Uint8Array(await new Response(out).arrayBuffer());
  }
  const deflateRaw = (b) => through(b, new CompressionStream('deflate-raw'));
  const inflateRaw = (b) => through(b, new DecompressionStream('deflate-raw'));

  async function encodeBundle(bundle) {
    return toB64url(await deflateRaw(enc.encode(JSON.stringify(bundle))));
  }
  async function decodeBundle(payload) {
    const json = new TextDecoder().decode(await inflateRaw(b64ToBytes(payload)));
    const bundle = JSON.parse(json);
    if (!bundle || bundle.v !== 1 || !bundle.files || !bundle.entry) throw new Error('Not a LocalPWA bundle');
    return bundle;
  }
  async function bundleId(payload) {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(payload)));
    return Array.from(h.slice(0, 8), (x) => x.toString(16).padStart(2, '0')).join('');
  }

  /** files: { path: Uint8Array } -> bundle */
  function buildBundle({ name, files, entry, theme, icon }) {
    const out = {};
    const strict = new TextDecoder('utf-8', { fatal: true });
    for (const [path, bytes] of Object.entries(files)) {
      if (TEXT_EXT.has(ext(path))) {
        try { out[path] = { t: strict.decode(bytes) }; continue; } catch (_) { /* not UTF-8: store raw */ }
      }
      out[path] = { b: bytesToB64(bytes) };
    }
    entry = entry || pickEntry(Object.keys(files));
    if (!entry) throw new Error('No .html file found');
    const bundle = { v: 1, name: name || entry.replace(/\.[^.]+$/, ''), entry, files: out };
    if (theme) bundle.theme = theme;
    if (icon) bundle.icon = icon;
    return bundle;
  }

  function pickEntry(paths) {
    const html = paths.filter((p) => /\.html?$/i.test(p));
    return html.find((p) => /^index\.html?$/i.test(p)) ||
      html.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))[0];
  }

  /** Minimal ZIP reader (stored + deflate). Returns { path: Uint8Array }, common top folder stripped. */
  async function unzip(buf) {
    const dv = new DataView(buf);
    let eocd = -1;
    for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a zip file');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const dec = new TextDecoder();
    const files = {};
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('Corrupt zip directory');
      const method = dv.getUint16(p + 10, true);
      const csize = dv.getUint32(p + 20, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const local = dv.getUint32(p + 42, true);
      const name = dec.decode(new Uint8Array(buf, p + 46, nameLen));
      p += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith('/') || name.startsWith('__MACOSX/') || /(^|\/)\.DS_Store$/.test(name)) continue;
      const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      const data = new Uint8Array(buf, start, csize);
      if (method === 0) files[name] = data.slice();
      else if (method === 8) files[name] = await inflateRaw(data);
      else throw new Error('Unsupported zip compression in ' + name);
    }
    const names = Object.keys(files);
    const tops = new Set(names.map((n) => (n.includes('/') ? n.split('/')[0] : '')));
    if (tops.size === 1 && !tops.has('')) {
      const prefix = [...tops][0] + '/';
      const stripped = {};
      for (const n of names) stripped[n.slice(prefix.length)] = files[n];
      return stripped;
    }
    return files;
  }

  // ---- Linked-file discovery -------------------------------------------------

  const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

  /** Returns a relative path from an attribute value, or null for links we can't bundle. */
  function cleanRef(ref) {
    if (ref == null) return null;
    ref = String(ref).trim();
    if (!ref || ref[0] === '#' || ref[0] === '/' || SCHEME.test(ref) || /[{}<>$`'"+\\\n]/.test(ref)) return null;
    ref = ref.split('#')[0].split('?')[0];
    try { ref = decodeURIComponent(ref); } catch (_) { /* keep as is */ }
    // Only things that look like a file: last part has an extension ("logo.png", not "about" or "icons/").
    return ref && /[^/]\.[A-Za-z0-9]{1,8}$/.test(ref) ? ref : null;
  }

  /** Resolves ref against the folder of fromFile. Null if it climbs above the root. */
  function resolvePath(fromFile, ref) {
    const parts = fromFile.split('/');
    parts.pop();
    for (const seg of ref.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(seg);
    }
    return parts.length ? parts.join('/') : null;
  }

  const pick = (m, from) => { for (let i = from; i < m.length; i++) if (m[i] != null) return m[i]; return null; };

  /** Relative references inside an HTML, CSS, SVG or JS file. */
  function findRefs(text, path) {
    const e = ext(path);
    const out = new Set();
    const add = (r) => { const c = cleanRef(r); if (c) out.add(c); };
    let m;
    const isMarkup = e === 'html' || e === 'htm' || e === 'svg';
    let markup = text, scripts = '';
    if (isMarkup) {
      // Ignore comments, and read script contents only for module imports: code that builds HTML in
      // strings ('<img src="' + x + '">') isn't a real link.
      markup = text.replace(/<!--[\s\S]*?-->/g, '').replace(/(<script\b[^>]*>)([\s\S]*?)<\/script>/gi, (_, open, body) => {
        scripts += body + '\n';
        return open + '</script>';
      });
      for (const tag of markup.match(/<[a-z][^>]*>/gi) || []) {
        const attr = /\s(?:src|href|poster|data-src|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
        while ((m = attr.exec(tag))) add(pick(m, 1));
        const srcset = /\ssrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
        while ((m = srcset.exec(tag))) for (const c of pick(m, 1).split(',')) add(c.trim().split(/\s+/)[0]);
      }
    }
    if (isMarkup || e === 'css') {
      const url = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi;
      while ((m = url.exec(markup))) add(pick(m, 1));
      const imp = /@import\s+(?:"([^"]*)"|'([^']*)')/gi;
      while ((m = imp.exec(markup))) add(pick(m, 1));
    }
    const code = e === 'js' || e === 'mjs' ? text : scripts;
    if (code) {
      const js = /(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.{1,2}\/[^"']+)\1/g;
      while ((m = js.exec(code))) add(m[2]);
    }
    return [...out];
  }

  /**
   * Walks references from the entry file.
   * has(path) -> bool, read(path) -> text or null (only needed for html/css/js/svg).
   */
  function collectLinked(entry, has, read) {
    const seen = new Set([entry]);
    const missing = new Set();
    const queue = [entry];
    while (queue.length) {
      const p = queue.shift();
      if (!/\.(html?|css|m?js|svg)$/i.test(p)) continue;
      const text = read(p);
      if (text == null) continue;
      for (const r of findRefs(text, p)) {
        const q = resolvePath(p, r);
        if (!q || seen.has(q)) continue;
        seen.add(q);
        // Missing links to other pages aren't worth asking about; missing images, CSS, scripts are.
        if (has(q)) queue.push(q); else if (!/\.html?$/i.test(q)) missing.add(q);
      }
    }
    return { used: [...seen].filter(has), missing: [...missing] };
  }

  function attrOf(tag, name) {
    const m = new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'>]+))', 'i').exec(tag);
    return m ? pick(m, 1) : '';
  }

  /** Best icon link in a page: apple-touch-icon, then SVG, then the largest size. */
  function findIcon(html) {
    let best = null, score = -1;
    for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
      const rel = attrOf(tag, 'rel').toLowerCase();
      const href = attrOf(tag, 'href');
      if (!href || !/\bicon\b|apple-touch-icon/.test(rel) || rel.includes('mask-icon')) continue;
      const sizes = attrOf(tag, 'sizes');
      const size = Math.max(0, ...(sizes.match(/\d+/g) || []).map(Number));
      const s = (rel.includes('apple-touch-icon') ? 10000 : 0) +
        (/\.svg$/i.test(href.split('?')[0]) || sizes === 'any' ? 5000 : 0) + size;
      if (s > score) { score = s; best = href; }
    }
    return best;
  }

  function findThemeColor(html) {
    for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
      if (attrOf(tag, 'name').toLowerCase() === 'theme-color' && !/\bmedia\s*=/i.test(tag)) return attrOf(tag, 'content') || null;
    }
    return null;
  }

  /** Path of the page's icon inside the bundle (falls back to favicon.ico next to the page). */
  function iconPath(html, entry, has) {
    const href = findIcon(html);
    const c = cleanRef(href);
    const p = c && resolvePath(entry, c);
    if (p && has(p)) return { path: p };
    if (href && /^(data:image\/|https?:)/i.test(href)) return { url: href };
    const fb = resolvePath(entry, 'favicon.ico');
    return fb && has(fb) ? { path: fb } : null;
  }

  /**
   * Draws an icon image onto a 180px canvas for the Home Screen (browser only).
   * Large or vector icons fill the tile; small favicons sit centred with padding.
   * Transparent areas take the icon's own edge colour when its edges are one solid colour
   * (so a rounded-square logo doesn't get white corners), otherwise white, because iOS
   * shows transparency on Home Screen icons as black. The same code runs in the app's preview.
   */
  async function drawIcon(src, isVector) {
    const img = new Image();
    if (/^https?:/i.test(src)) img.crossOrigin = 'anonymous';
    img.src = src;
    await img.decode();
    const w = img.naturalWidth || 180, h = img.naturalHeight || 180;
    const full = isVector || Math.min(w, h) >= 120;
    const box = full ? 180 : 124;
    const s = Math.min(box / w, box / h);
    const c = document.createElement('canvas');
    c.width = c.height = 180;
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, (180 - w * s) / 2, (180 - h * s) / 2, w * s, h * s);
    let fill = '#ffffff';
    if (full) {
      try {
        const px = (x, y) => g.getImageData(x, y, 1, 1).data;
        const pts = [px(90, 3), px(90, 176), px(3, 90), px(176, 90)];
        const [r, gr, b] = pts[0];
        if (pts.every((p) => p[3] > 200 && Math.abs(p[0] - r) + Math.abs(p[1] - gr) + Math.abs(p[2] - b) < 60)) {
          fill = `rgb(${r},${gr},${b})`;
        }
      } catch (_) { /* pixels unreadable (cross-origin): keep white */ }
    }
    g.globalCompositeOperation = 'destination-over';
    g.fillStyle = fill;
    g.fillRect(0, 0, 180, 180);
    return c;
  }

  function appURL(shellBase, payload) {
    const base = new URL(shellBase.endsWith('/') ? shellBase : shellBase + '/');
    base.hash = '';
    base.search = '';
    return base.href + '#app=' + payload;
  }

  g.LocalPWA = {
    encodeBundle, decodeBundle, bundleId, buildBundle, pickEntry, unzip, appURL, mimeFor, b64ToBytes, bytesToB64,
    cleanRef, resolvePath, findRefs, collectLinked, findIcon, findThemeColor, iconPath, drawIcon
  };
})(typeof self !== 'undefined' ? self : globalThis);
