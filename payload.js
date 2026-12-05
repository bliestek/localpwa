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

  function appURL(shellBase, payload) {
    const base = new URL(shellBase.endsWith('/') ? shellBase : shellBase + '/');
    base.hash = '';
    base.search = '';
    return base.href + '#app=' + payload;
  }

  g.LocalPWA = { encodeBundle, decodeBundle, bundleId, buildBundle, pickEntry, unzip, appURL, mimeFor, b64ToBytes, bytesToB64 };
})(typeof self !== 'undefined' ? self : globalThis);
