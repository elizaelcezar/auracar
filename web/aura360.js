/* ============================================================
   Aura 360 / Reality View
   Overlay imersivo para a navegação ativa (#nav3d) do AuraCar.
   - Cena procedural offline instantânea (céu, skyline, via)
   - Camada de imagem (Street View / generativa) com crossfade A/B
   - Rota sobreposta em SVG, carro do usuário, HUD e interação 360
   - Leve: um único rAF enquanto aberto/visível, só transform/opacity
   Sem dependências externas. Carregado após o script principal.
   ============================================================ */
(function () {
  'use strict';

  var W = window, DOC = document;
  var $ = function (id) { return DOC.getElementById(id); };

  /* ---------- referências lexicais do script principal ---------- */
  function lexN3() { try { return (typeof N3 !== 'undefined') ? N3 : null; } catch (e) { return null; } }
  function lexD() { try { return (typeof D !== 'undefined') ? D : null; } catch (e) { return null; } }
  function lexWx() { try { return (typeof __wx !== 'undefined') ? __wx : null; } catch (e) { return null; } }
  function lexPlace() { try { return (typeof __place !== 'undefined') ? __place : null; } catch (e) { return null; } }
  function lexLastPos() { try { return (typeof __lastPos !== 'undefined') ? __lastPos : null; } catch (e) { return null; } }
  function lexCarApi() { try { return (typeof CAR_IMAGE_API !== 'undefined' && CAR_IMAGE_API) ? String(CAR_IMAGE_API) : ''; } catch (e) { return ''; } }
  function lexNav() { try { return (typeof NAV !== 'undefined') ? NAV : null; } catch (e) { return null; } }

  /* ---------- utilitários ---------- */
  function norm(h) { h = (+h || 0) % 360; return h < 0 ? h + 360 : h; }
  function shortAngle(a) { a = ((+a || 0) % 360 + 540) % 360 - 180; return a; }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function distM(a, b) {
    if (!a || !b || !isFinite(a[0]) || !isFinite(a[1]) || !isFinite(b[0]) || !isFinite(b[1])) return Infinity;
    var R = 6371000, la1 = a[1] * Math.PI / 180, la2 = b[1] * Math.PI / 180;
    var dLat = (b[1] - a[1]) * Math.PI / 180, dLon = (b[0] - a[0]) * Math.PI / 180;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function hashStr(s) {
    var h = 2166136261 >>> 0;
    s = String(s);
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function mulberry32(a) {
    a = a >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* ---------- estado ---------- */
  var S = {
    open: false,
    raf: 0,
    lastT: 0,
    look: 0,
    heading: 0,
    smoothBase: null,
    prevRaw: null,
    turnRate: 0,
    fov: 88,
    recentering: false,
    lastInteract: 0,
    dragging: false,
    pointers: {},
    pointerCount: 0,
    pinch: null,
    drag: null,
    reduced: false,
    moving: false,
    photoShown: false,
    geo: { w: 0, h: 0, compassW: 140 },
    lastHud: 0,
    lastTick: 0,
    lastProc: 0,
    hud: {},
    pill: { label: '', dot: '', attrib: '' },
    proc: { key: '', cell: '' },
    car: { src: '' },
    img: { ready: false, provider: '', heading: 0, bucket: -1, pos: null, el: null, url: '', kind: '' },
    net: {
      token: 0, ctl: null, timeoutT: 0, openT: 0, retryT: 0, retryAt: 0,
      loading: false, pending: false, pendingProvider: '', fail: 0,
      dataSaver: false, localAnnounced: false
    },
    dir: 0, bend: 1, dirKey: '',
    cache: new Map(),
    prefetchKeys: {}, prefetchCtls: [], prefetchImgs: [],
    prevFocus: null,
    lastAnn: '', lastAnnAt: 0,
    tapeBuilt: false,
    wrapped: false,
    compassDeg: -1
  };

  /* ---------- elementos ---------- */
  var EL = {};
  function collectEls() {
    EL.nav = $('nav3d');
    EL.root = $('n360');
    EL.stage = $('n360-stage');
    EL.photo = $('n360-photo');
    EL.imgA = $('n360-imgA');
    EL.imgB = $('n360-imgB');
    EL.local = $('n360-local');
    EL.far = $('n360-far');
    EL.near = $('n360-near');
    EL.route = $('n360-route');
    EL.rroute = $('n360-rroute');
    EL.rglow = $('n360-rglow');
    EL.rglow2 = $('n360-rglow2');
    EL.rline = $('n360-rline');
    EL.rflow = $('n360-rflow');
    EL.rdist = $('n360-rdist');
    EL.chev = EL.root ? Array.prototype.slice.call(EL.root.querySelectorAll('.n360-chev')) : [];
    EL.car = $('n360-car');
    EL.carwrap = $('n360-carwrap');
    EL.carimg = $('carimg');
    EL.back = $('n360-back');
    EL.recenter = $('n360-recenter');
    EL.mapa = $('n360-mapa');
    EL.maps = $('n360-maps');
    EL.end = $('n360-end');
    EL.openBtn = $('n3-360');
    EL.prov = $('n360-prov');
    EL.dot = $('n360-dot');
    EL.attrib = $('n360-attrib');
    EL.man = $('n360-man');
    EL.manIco = $('n360-man-ico');
    EL.manT = $('n360-man-t');
    EL.manS = $('n360-man-s');
    EL.manD = $('n360-man-d');
    EL.street = $('n360-street');
    EL.city = $('n360-city');
    EL.spd = $('n360-spd');
    EL.deg = $('n360-deg');
    EL.compass = $('n360-compass');
    EL.tape = $('n360-tape');
    EL.live = $('n360-live');
    EL.manSrcIco = $('n3-ico');
    EL.manSrcT = $('n3-man');
    EL.manSrcS = $('n3-man-sub');
    EL.manSrcD = $('n3-dist');
  }

  /* ============================================================
     Pano API
     ============================================================ */
  function panoBase() {
    var b = String(lexCarApi() || '').trim().replace(/\/+$/, '');
    if (!b) {
      try {
        var raw = localStorage.getItem('mm_car_api');
        if (raw) { var v = JSON.parse(raw); if (typeof v === 'string' && v.trim()) b = v.trim().replace(/\/+$/, ''); }
      } catch (e) {}
    }
    return b || 'https://auracar-car-image-cbc626-168-138-247-146.sslip.io';
  }
  function resolveImgUrl(u) {
    u = String(u || '').trim();
    if (!u) return '';
    if (/^(https?:|data:|blob:)/i.test(u)) return u;
    if (u.indexOf('//') === 0) return 'https:' + u;
    var b = panoBase();
    return b + (u.charAt(0) === '/' ? '' : '/') + u;
  }
  function dataSaver() {
    try {
      if (W.matchMedia && W.matchMedia('(prefers-reduced-data: reduce)').matches) return true;
      var c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      if (c) {
        if (c.saveData) return true;
        var et = String(c.effectiveType || '');
        if (et === 'slow-2g' || et === '2g') return true;
      }
    } catch (e) {}
    return false;
  }
  function bucketOf(h) { return (Math.round(norm(h) / 20) * 20) % 360; }
  function svKey(pos, bucket) {
    return 'sv:' + (+pos[1]).toFixed(5) + ',' + (+pos[0]).toFixed(5) + ',' + bucket;
  }
  function getPos() {
    var n3 = lexN3();
    try {
      if (n3 && n3.last && isFinite(n3.last[0]) && isFinite(n3.last[1])) return [+n3.last[0], +n3.last[1]];
      if (n3 && n3.origin && isFinite(n3.origin[0]) && isFinite(n3.origin[1])) return [+n3.origin[0], +n3.origin[1]];
      if (n3 && n3.marker && n3.marker.getLngLat) {
        var ll = n3.marker.getLngLat();
        if (ll && isFinite(ll.lng) && isFinite(ll.lat)) return [+ll.lng, +ll.lat];
      }
    } catch (e) {}
    try {
      var lp = lexLastPos();
      if (lp && isFinite(lp.lat) && isFinite(lp.lon)) return [+lp.lon, +lp.lat];
    } catch (e) {}
    try {
      var raw = localStorage.getItem('mm_lastpos');
      if (raw) { var v = JSON.parse(raw); if (v && isFinite(v.lat) && isFinite(v.lon)) return [+v.lon, +v.lat]; }
    } catch (e) {}
    return [-49.2733, -25.4284];
  }
  function getSpeed() {
    var a = 0, b = 0;
    try { var d = lexD(); if (d && d.spd != null && isFinite(+d.spd)) a = +d.spd; } catch (e) {}
    try { var n3 = lexN3(); if (n3 && n3.speed != null && isFinite(+n3.speed)) b = +n3.speed; } catch (e) {}
    var v = Math.max(a, b);
    return (isFinite(v) && v > 0) ? v : 0;
  }
  function safeBearing() {
    try { if (typeof W.n3Bearing === 'function') return norm(W.n3Bearing()); } catch (e) {}
    try { var n3 = lexN3(); if (n3 && n3.gpsCourse != null && isFinite(n3.gpsCourse)) return norm(n3.gpsCourse); } catch (e) {}
    return 0;
  }
  function panoHint() {
    var n3 = lexN3(), info = null;
    try { info = stepInfo(n3); } catch (e) {}
    var parts = [];
    if (info && info.st && info.st.name) parts.push(String(info.st.name));
    var pl = lexPlace();
    if (pl) {
      if (pl.city) parts.push(String(pl.city));
      if (pl.state) parts.push(String(pl.state));
    }
    return parts.join(', ').slice(0, 160);
  }
  function buildPanoUrl(pos, bucket, fov) {
    var q = 'lat=' + encodeURIComponent((+pos[1]).toFixed(6)) +
      '&lon=' + encodeURIComponent((+pos[0]).toFixed(6)) +
      '&heading=' + encodeURIComponent(String(norm(bucket))) +
      '&fov=' + encodeURIComponent(String(fov || 88));
    var h = panoHint();
    if (h) q += '&hint=' + encodeURIComponent(h);
    return panoBase() + '/api/pano?' + q;
  }

  /* ---------- cache memória de URLs (LRU ~12) ---------- */
  function cacheGet(key) {
    if (!key || !S.cache.has(key)) return null;
    var v = S.cache.get(key);
    if (!v || !v.url || (Date.now() - (v.at || 0)) > 10 * 60 * 1000) { S.cache.delete(key); return null; }
    S.cache.delete(key); S.cache.set(key, v);
    return v;
  }
  function cacheSet(key, v) {
    if (!key || !v || !v.url) return;
    if (S.cache.has(key)) S.cache.delete(key);
    S.cache.set(key, v);
    while (S.cache.size > 12) {
      var first = S.cache.keys().next();
      if (first.done) break;
      S.cache.delete(first.value);
    }
  }
  function cacheDelete(key) { if (key) S.cache.delete(key); }

  /* ============================================================
     Camada de imagem (crossfade A/B)
     ============================================================ */
  function resetPhoto() {
    S.net.token++;
    S.img = { ready: false, provider: '', heading: 0, bucket: -1, pos: null, el: null, url: '', kind: '' };
    S.photoShown = false;
    S.pill = { label: '', dot: '', attrib: '' };
    if (EL.photo) EL.photo.classList.remove('on');
    if (EL.root) EL.root.classList.remove('has-photo');
    [EL.imgA, EL.imgB].forEach(function (im) {
      if (!im) return;
      im.onload = null; im.onerror = null;
      im.classList.remove('on');
      try { im.style.transform = 'translate3d(0,0,0)'; } catch (e) {}
    });
  }
  function abortPrefetch() {
    S.prefetchCtls.forEach(function (c) { try { c.abort(); } catch (e) {} });
    S.prefetchCtls = [];
    S.prefetchImgs.forEach(function (im) { try { im.onload = null; im.onerror = null; im.src = ''; } catch (e) {} });
    S.prefetchImgs = [];
    S.prefetchKeys = {};
  }
  function inactiveSlot() {
    return S.img.el === EL.imgA ? EL.imgB : EL.imgA;
  }
  function applyPhotoTransform(el, force) {
    if (!el) return;
    var w = S.geo.w || W.innerWidth || 390;
    var scale = 88 / clamp(S.fov || 88, 60, 100);
    var fovImg = (S.img.provider === 'generative') ? 112 : 90;
    var delta = shortAngle(S.heading - (S.img.heading || 0));
    var maxPan = Math.max(0, (1.4 * scale - 1) / 2 * w);
    var pxPerDeg = (1.4 * w * scale) / fovImg;
    var tx = clamp(-delta * pxPerDeg, -maxPan, maxPan);
    var val = 'translate3d(' + tx.toFixed(2) + 'px,0,0) scale(' + scale.toFixed(4) + ')';
    if (force || el._n360tf !== val) { el._n360tf = val; el.style.transform = val; }
  }
  function applyPhotoTransformAll() {
    if (!S.img.ready || !S.img.el) return;
    applyPhotoTransform(S.img.el, false);
  }

  function announce(txt) {
    if (!txt || !EL.live) return;
    var now = Date.now();
    if (txt === S.lastAnn && now - S.lastAnnAt < 1200) return;
    S.lastAnn = txt; S.lastAnnAt = now;
    EL.live.textContent = txt;
  }

  function renderPill() {
    if (!EL.prov || !EL.dot || !EL.attrib) return;
    var label = 'Aura Vision · local', dot = 'local', attrib = 'Aura Vision';
    if (S.img.ready) {
      if (S.img.provider === 'streetview') { label = 'Street View'; dot = 'ok'; attrib = 'Imagens © Google'; }
      else { label = 'Aura Vision'; dot = 'ok'; attrib = 'Aura Vision · cena gerada'; }
    } else if (!S.net.dataSaver && (S.net.loading || S.net.pending)) {
      dot = 'wait';
      label = (S.net.pendingProvider === 'generative') ? 'Aura Vision' : 'Aura Vision · local';
    }
    if (S.pill.label !== label) { S.pill.label = label; EL.prov.textContent = label; }
    if (S.pill.dot !== dot) { S.pill.dot = dot; EL.dot.className = 'n360-dot ' + dot; }
    if (S.pill.attrib !== attrib) { S.pill.attrib = attrib; EL.attrib.textContent = attrib; }
  }

  function loadSwap(url, meta, token, cacheKey) {
    if (!S.open || !url || !EL.photo || !EL.imgA || !EL.imgB) return;
    var next = inactiveSlot();
    if (!next) return;
    var prev = S.img.el;
    var done = false;
    next.onload = null; next.onerror = null;
    next.classList.remove('on');
    next._n360tf = '';
    try { next.style.transform = 'translate3d(0,0,0)'; } catch (e) {}

    function cleanup() { next.onload = null; next.onerror = null; }
    function ok() {
      if (done) return; done = true; cleanup();
      if (token !== S.net.token || !S.open) return;
      var heading = norm(meta.heading || 0);
      S.img = {
        ready: true, provider: meta.provider === 'streetview' ? 'streetview' : 'generative',
        heading: heading, bucket: bucketOf(heading), pos: (meta.pos || getPos()).slice(),
        el: next, url: url, kind: meta.kind || ''
      };
      applyPhotoTransform(next, true);
      next.classList.add('on');
      if (prev && prev !== next) prev.classList.remove('on');
      EL.photo.classList.add('on');
      if (EL.root) EL.root.classList.add('has-photo');
      S.photoShown = true;
      S.net.loading = false; S.net.pending = false; S.net.pendingProvider = '';
      S.net.fail = 0; S.net.retryAt = 0; S.net.ctl = null; S.net.localAnnounced = false;
      clearRetryTimer();
      if (cacheKey) cacheSet(cacheKey, { url: url, heading: heading, pos: S.img.pos.slice(), provider: 'streetview', at: Date.now() });
      renderPill();
      if (S.img.provider === 'streetview') {
        announce('Panorama Street View carregado');
        prefetchAdjacent(S.img.pos, bucketOf(heading));
      } else {
        announce('Cena Aura Vision gerada');
      }
    }
    function fail() {
      if (done) return; done = true; cleanup();
      if (token !== S.net.token || !S.open) return;
      next.classList.remove('on');
      try { next.removeAttribute('src'); } catch (e) {}
      if (cacheKey) cacheDelete(cacheKey);
      S.net.loading = false; S.net.ctl = null;
      onNetError(token, 'img');
    }
    next.onload = ok;
    next.onerror = fail;
    next.src = url;
    renderPill();
  }

  function prefetchAdjacent(pos, bucket) {
    if (!S.open || DOC.hidden || dataSaver() || navigator.onLine === false) return;
    var offs = [-20, 20], count = 0;
    for (var i = 0; i < offs.length && count < 2; i++) {
      var b = (bucket + offs[i] + 360) % 360;
      var key = svKey(pos, b);
      if (cacheGet(key) || S.prefetchKeys[key]) continue;
      count++;
      S.prefetchKeys[key] = 1;
      (function (bkt, k) {
        var ctl = null;
        try { ctl = new AbortController(); S.prefetchCtls.push(ctl); } catch (e) {}
        var to = setTimeout(function () { if (ctl) { try { ctl.abort(); } catch (e) {} } }, 5000);
        var opts = { cache: 'no-store' };
        if (ctl) opts.signal = ctl.signal;
        fetch(buildPanoUrl(pos, bkt, 88), opts)
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (j) {
            clearTimeout(to);
            if (!j || !j.ok || j.status !== 'ready' || j.provider !== 'streetview' || !j.imageUrl) return;
            if (!S.open || DOC.hidden) return;
            var resolved = resolveImgUrl(j.imageUrl);
            if (!resolved) return;
            var im = new Image();
            S.prefetchImgs.push(im);
            im.onload = function () {
              var ix = S.prefetchImgs.indexOf(im); if (ix >= 0) S.prefetchImgs.splice(ix, 1);
              if (!S.open) return;
              var hd = (j.heading != null && isFinite(+j.heading)) ? norm(+j.heading) : bkt;
              cacheSet(k, { url: resolved, heading: hd, pos: pos.slice(), provider: 'streetview', at: Date.now() });
            };
            im.onerror = function () {
              var ix = S.prefetchImgs.indexOf(im); if (ix >= 0) S.prefetchImgs.splice(ix, 1);
            };
            im.src = resolved;
          })
          .catch(function () { clearTimeout(to); })
          .then(function () { delete S.prefetchKeys[k]; });
      })(b, key);
    }
  }

  /* ============================================================
     Rede / estado do panorama
     ============================================================ */
  function clearRetryTimer() {
    if (S.net.retryT) { clearTimeout(S.net.retryT); S.net.retryT = null; }
    S.net.retryT = 0;
  }
  function scheduleNet(delay) {
    clearRetryTimer();
    delay = Math.max(0, +delay || 0);
    S.net.retryAt = Date.now() + delay;
    if (!S.open) return;
    S.net.retryT = setTimeout(function () {
      S.net.retryT = 0;
      if (!S.open || DOC.hidden) return;
      S.net.retryAt = 0;
      networkTick(true);
    }, delay);
  }
  function ensureRetryTimer() {
    if (S.net.retryT || !S.net.retryAt || !S.open) return;
    var rem = Math.max(0, S.net.retryAt - Date.now());
    if (rem <= 0) { S.net.retryAt = 0; networkTick(true); return; }
    S.net.retryT = setTimeout(function () {
      S.net.retryT = 0;
      if (!S.open || DOC.hidden) return;
      S.net.retryAt = 0;
      networkTick(true);
    }, rem);
  }
  function desiredTarget() {
    var pos = getPos();
    var bucket = bucketOf(S.heading);
    if (S.img.ready && S.img.provider === 'generative') {
      if (S.img.pos && distM(pos, S.img.pos) <= 120) return null;
      return { kind: 'gen', pos: pos.slice(), bucket: bucket };
    }
    if (S.img.ready && S.img.provider === 'streetview') {
      var near = S.img.pos && distM(pos, S.img.pos) <= 30;
      if (near && bucket === S.img.bucket) return null;
      var usePos = (near && S.img.pos) ? S.img.pos.slice() : pos.slice();
      return { kind: 'sv', pos: usePos, bucket: bucket };
    }
    return { kind: 'sv', pos: pos.slice(), bucket: bucket };
  }
  function onNetError(token, kind) {
    if (!S.open || token !== S.net.token) return;
    S.net.loading = false;
    S.net.pending = false;
    S.net.ctl = null;
    S.net.fail = Math.min(10, (S.net.fail || 0) + 1);
    var delay = Math.min(30000, 2000 * Math.pow(2, Math.max(0, S.net.fail - 1)));
    scheduleNet(delay);
    renderPill();
    if (!S.img.ready && !S.net.localAnnounced) {
      S.net.localAnnounced = true;
      announce('Cena local Aura Vision em uso');
    }
  }
  function handlePanoResponse(j, target, token) {
    if (!S.open || token !== S.net.token) return;
    S.net.ctl = null;
    if (j && j.ok === true && j.status === 'ready' && j.imageUrl) {
      var resolved = resolveImgUrl(j.imageUrl);
      if (!resolved) { S.net.loading = false; onNetError(token, 'badurl'); return; }
      var provider = (j.provider === 'streetview') ? 'streetview' : 'generative';
      var heading = target.bucket;
      if (provider === 'streetview' && j.heading != null && isFinite(+j.heading)) heading = bucketOf(+j.heading);
      var meta = {
        provider: provider, heading: heading, bucket: bucketOf(heading),
        pos: target.pos.slice(), kind: target.kind
      };
      var key = provider === 'streetview' ? svKey(target.pos, meta.bucket) : null;
      S.net.loading = true;
      loadSwap(resolved, meta, token, key);
      return;
    }
    if (j && j.ok === false && j.status === 'pending') {
      S.net.loading = false;
      S.net.pending = true;
      S.net.pendingProvider = (j.provider === 'streetview') ? 'streetview' : 'generative';
      var ms = clamp(+j.retryAfterMs || 5000, 4000, 15000);
      scheduleNet(ms);
      renderPill();
      return;
    }
    S.net.loading = false;
    S.net.pending = false;
    onNetError(token, (j && j.provider === 'none') ? 'none' : 'bad');
  }
  function requestPano(target) {
    var token = ++S.net.token;
    S.net.loading = true; S.net.pending = false; S.net.pendingProvider = '';
    S.net.retryAt = 0; clearRetryTimer();
    renderPill();
    var ctl = null;
    try { ctl = new AbortController(); } catch (e) {}
    S.net.ctl = ctl;
    if (S.net.timeoutT) { clearTimeout(S.net.timeoutT); S.net.timeoutT = 0; }
    S.net.timeoutT = setTimeout(function () {
      S.net.timeoutT = 0;
      if (token !== S.net.token) return;
      if (ctl) { try { ctl.abort(); } catch (e) {} }
    }, 5000);
    var opts = { cache: 'no-store' };
    if (ctl) opts.signal = ctl.signal;
    fetch(buildPanoUrl(target.pos, target.bucket, 88), opts)
      .then(function (r) {
        if (token !== S.net.token || !S.open) return null;
        return r.json().catch(function () { return null; }).then(function (j) { return { ok: r.ok, j: j }; });
      })
      .then(function (res) {
        if (!res) return;
        if (token !== S.net.token || !S.open) return;
        if (S.net.timeoutT) { clearTimeout(S.net.timeoutT); S.net.timeoutT = 0; }
        if (!res.ok || !res.j) {
          S.net.ctl = null; S.net.loading = false;
          onNetError(token, 'http');
          return;
        }
        handlePanoResponse(res.j, target, token);
      })
      .catch(function () {
        if (token !== S.net.token || !S.open) return;
        if (S.net.timeoutT) { clearTimeout(S.net.timeoutT); S.net.timeoutT = 0; }
        S.net.ctl = null;
        if (S.net.loading) { S.net.loading = false; onNetError(token, 'net'); }
      });
  }
  function networkTick(force) {
    if (!S.open || DOC.hidden) return;
    S.net.dataSaver = dataSaver();
    if (S.net.dataSaver || navigator.onLine === false) { renderPill(); return; }
    if (S.net.loading) return;
    var now = Date.now();
    if (S.net.retryAt && now < S.net.retryAt) { ensureRetryTimer(); return; }
    S.net.retryAt = 0;
    var target = desiredTarget();
    if (!target) { if (S.img.ready) renderPill(); return; }
    if (target.kind === 'sv') {
      var key = svKey(target.pos, target.bucket);
      var hit = cacheGet(key);
      if (hit && hit.url) {
        S.net.loading = true; S.net.pending = false; S.net.pendingProvider = '';
        var token = ++S.net.token;
        clearRetryTimer();
        loadSwap(hit.url, {
          provider: 'streetview',
          heading: (hit.heading != null) ? hit.heading : target.bucket,
          pos: (hit.pos || target.pos).slice(), kind: 'sv'
        }, token, key);
        return;
      }
    }
    requestPano(target);
  }
  function onVisibility() {
    if (!S.open) return;
    if (DOC.hidden) {
      if (S.raf) { cancelAnimationFrame(S.raf); S.raf = 0; }
      clearRetryTimer();
      if (S.net.openT) { clearTimeout(S.net.openT); S.net.openT = 0; }
      if (S.net.loading || S.net.ctl) {
        S.net.token++;
        var c = S.net.ctl; S.net.ctl = null;
        if (c) { try { c.abort(); } catch (e) {} }
        if (S.net.timeoutT) { clearTimeout(S.net.timeoutT); S.net.timeoutT = 0; }
        S.net.loading = false;
      }
      abortPrefetch();
      setMoving(false);
    } else {
      S.lastT = performance.now();
      if (!S.raf) S.raf = requestAnimationFrame(frame);
      if (!dataSaver() && navigator.onLine !== false) {
        if (S.net.retryAt && S.net.retryAt > Date.now()) ensureRetryTimer();
        else { S.net.retryAt = 0; clearRetryTimer(); networkTick(true); }
      }
    }
  }

  /* ============================================================
     Cena procedural (céu, clima, skyline determinística)
     ============================================================ */
  function wxState() {
    var code = null, day = null, wx = lexWx();
    if (wx) {
      if (wx.code != null && isFinite(+wx.code)) code = +wx.code;
      if (wx.day != null) day = !!wx.day;
    }
    var hour = new Date().getHours();
    var isDay = (day != null) ? day : (hour >= 6 && hour < 18);
    var sky;
    if (!isDay) sky = 'night';
    else if (hour >= 5 && hour < 8) sky = 'dawn';
    else if (hour >= 17 && hour < 19) sky = 'dusk';
    else sky = 'day';
    var w = 'clear';
    if (code != null) {
      if (code === 0 || code === 1 || code === 2) w = 'clear';
      else if (code === 3) w = 'cloud';
      else if (code === 45 || code === 48) w = 'fog';
      else if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) w = 'rain';
      else if ((code >= 71 && code <= 77) || code === 85 || code === 86) w = 'snow';
      else if (code >= 95) w = 'storm';
      else w = 'cloud';
    }
    return { sky: sky, wx: w, key: sky + '|' + w };
  }
  function applyWeatherAttrs() {
    if (!EL.root) return '';
    var ws = wxState();
    if (EL.root.dataset.sky !== ws.sky) EL.root.dataset.sky = ws.sky;
    if (EL.root.dataset.wx !== ws.wx) EL.root.dataset.wx = ws.wx;
    return ws;
  }
  function ensureTiles(layer, need) {
    if (!layer) return [];
    while (layer.children.length < need && layer.children[0]) layer.appendChild(layer.children[0].cloneNode(false));
    while (layer.children.length > need) layer.removeChild(layer.lastElementChild);
    return Array.prototype.slice.call(layer.children);
  }
  function skylineSvg(seed, variant, night) {
    var rnd = mulberry32(seed);
    var WW = 1000, HH = 300;
    var body = '';
    if (variant === 'far') {
      body += '<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0B2237"/><stop offset="1" stop-color="#071625"/></linearGradient></defs>';
      body += '<rect x="0" y="' + (HH - 8) + '" width="' + WW + '" height="8" fill="#0A1D30"/>';
      var x = -24;
      while (x < WW + 10) {
        var w = 22 + rnd() * 46, h = 36 + rnd() * 128;
        var top = HH - h;
        body += '<rect x="' + x.toFixed(1) + '" y="' + top.toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="1.5" fill="url(#g)"/>';
        if (rnd() < 0.24) body += '<rect x="' + (x + w * 0.5).toFixed(1) + '" y="' + (top - 8 - rnd() * 12).toFixed(1) + '" width="1.8" height="22" fill="#0B2237"/>';
        x += w + 1 + rnd() * 8;
      }
    } else {
      var base = HH;
      x = -18;
      while (x < WW + 12) {
        var bw = 44 + rnd() * 88, bh = 66 + rnd() * 200, btop = base - bh;
        var tone = rnd() < 0.5 ? '#071726' : '#091C2C';
        body += '<rect x="' + x.toFixed(1) + '" y="' + btop.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + bh.toFixed(1) + '" fill="' + tone + '"/>';
        body += '<rect x="' + x.toFixed(1) + '" y="' + btop.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="1.8" fill="rgba(110,190,240,.20)"/>';
        var cols = Math.max(2, Math.floor(bw / 26));
        var rows = Math.max(2, Math.floor(bh / 34));
        var padX = 7, padTop = 9, gapX = (bw - padX * 2) / cols, gapY = (bh - padTop - 7) / rows;
        for (var r = 0; r < rows; r++) {
          for (var c = 0; c < cols; c++) {
            var lit = rnd() < (night ? 0.32 : 0.14);
            if (!lit && rnd() < 0.5) continue;
            var wx = x + padX + c * gapX + gapX * 0.2;
            var wy = btop + padTop + r * gapY + gapY * 0.2;
            var ww = Math.max(3, gapX * 0.56), wh = Math.max(4.5, gapY * 0.52);
            body += '<rect x="' + wx.toFixed(1) + '" y="' + wy.toFixed(1) + '" width="' + ww.toFixed(1) + '" height="' + wh.toFixed(1) + '" fill="' +
              (lit ? (night ? '#8FD4F2' : '#5E9BB8') : '#113049') + '" opacity="' + (lit ? (0.55 + rnd() * 0.3).toFixed(2) : '0.55') + '"/>';
          }
        }
        x += bw + (rnd() < 0.34 ? (6 + rnd() * 22) : 1);
      }
    }
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + WW + ' ' + HH + '" preserveAspectRatio="none">' + body + '</svg>';
    return 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")';
  }
  function buildProcedural(force) {
    if (!EL.far || !EL.near) return;
    var ws = applyWeatherAttrs();
    var pos = getPos();
    var lat = isFinite(pos[1]) ? pos[1] : 0, lon = isFinite(pos[0]) ? pos[0] : 0;
    var latR = Math.round(lat * 200), lonR = Math.round(lon * 200);
    var key = latR + '|' + lonR + '|' + ws.key;
    if (!force && S.proc.key === key) return;
    S.proc.key = key; S.proc.cell = latR + ',' + lonR;
    var night = ws.sky === 'night';
    var farTiles = ensureTiles(EL.far, 4);
    var nearTiles = ensureTiles(EL.near, 5);
    var i;
    for (i = 0; i < 3; i++) {
      var u = skylineSvg(hashStr(latR + '_' + lonR + '_f_' + i), 'far', night);
      if (farTiles[i]) farTiles[i].style.backgroundImage = u;
      if (i === 0 && farTiles[3]) farTiles[3].style.backgroundImage = u;
    }
    for (i = 0; i < 4; i++) {
      var v = skylineSvg(hashStr(latR + '_' + lonR + '_n_' + i), 'near', night);
      if (nearTiles[i]) nearTiles[i].style.backgroundImage = v;
      if (i === 0 && nearTiles[4]) nearTiles[4].style.backgroundImage = v;
    }
  }

  /* ============================================================
     Rota sobreposta (SVG)
     ============================================================ */
  function stepInfo(n3) {
    if (!n3 || !n3.route || !n3.steps || !n3.steps.length) return null;
    var along = Math.max(0, (+n3.traveled || 0) - (+n3.base || 0));
    var idx = -1, i;
    for (i = 0; i < n3.steps.length; i++) { if (along < n3.steps[i].end) { idx = i; break; } }
    if (idx < 0) idx = n3.steps.length - 1;
    var st = n3.steps[idx];
    if (!st) return null;
    var remain = Math.max(0, (+st.end || 0) - along);
    var mod = String((st.maneuver && st.maneuver.modifier) || '');
    var type = String((st.maneuver && st.maneuver.type) || '');
    var dir = 0, strength = 1;
    if (type === 'roundabout' || type === 'rotary' || type === 'depart' || type === 'arrive' || type === 'continue' ||
        mod.indexOf('uturn') >= 0) { dir = 0; strength = (type === 'roundabout' || type === 'rotary') ? 0 : 1; }
    else if (mod.indexOf('left') >= 0) dir = -1;
    else if (mod.indexOf('right') >= 0) dir = 1;
    if (dir !== 0) {
      if (mod.indexOf('sharp') >= 0) strength = 1.32;
      else if (mod.indexOf('slight') >= 0) strength = 0.55;
    }
    return { idx: idx, st: st, remain: remain, dir: dir, strength: strength, key: dir + '|' + strength.toFixed(2) };
  }
  function routePath(dir, strength) {
    var bend = dir * (strength || 0) * 108;
    return 'M500 618 C500 500 ' + (500 + bend * 0.28).toFixed(1) + ' 392 ' + (500 + bend).toFixed(1) + ' 248';
  }
  function bez(p0, p1, p2, p3, t) {
    var mt = 1 - t;
    return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3;
  }
  function routeChevrons(dir, strength) {
    var bend = dir * (strength || 0) * 108;
    var P = [[500, 618], [500, 500], [500 + bend * 0.28, 392], [500 + bend, 248]];
    var ts = [0.34, 0.52, 0.70], out = [];
    for (var i = 0; i < ts.length; i++) {
      var t = ts[i];
      var x = bez(P[0][0], P[1][0], P[2][0], P[3][0], t);
      var y = bez(P[0][1], P[1][1], P[2][1], P[3][1], t);
      var mt = 1 - t;
      var dx = 3 * mt * mt * (P[1][0] - P[0][0]) + 6 * mt * t * (P[2][0] - P[1][0]) + 3 * t * t * (P[3][0] - P[2][0]);
      var dy = 3 * mt * mt * (P[1][1] - P[0][1]) + 6 * mt * t * (P[2][1] - P[1][1]) + 3 * t * t * (P[3][1] - P[2][1]);
      var ang = Math.atan2(dx, -dy) * 180 / Math.PI;
      var sc = (0.62 + t * 0.55).toFixed(2);
      out.push({ x: x, y: y, ang: ang, s: sc });
    }
    return out;
  }
  function updateRoute(force) {
    if (!EL.route) return;
    var n3 = lexN3();
    var info = stepInfo(n3);
    if (!info) {
      if (S.dirKey !== '') { S.dirKey = ''; }
      EL.route.classList.remove('on');
      S.dir = 0;
      return;
    }
    EL.route.classList.add('on');
    if (force || info.key !== S.dirKey) {
      S.dirKey = info.key; S.dir = info.dir; S.bend = info.strength;
      var d = routePath(info.dir, info.strength);
      [EL.rglow, EL.rglow2, EL.rline, EL.rflow].forEach(function (p) { if (p) p.setAttribute('d', d); });
      var chev = routeChevrons(info.dir, info.strength);
      for (var i = 0; i < EL.chev.length && i < chev.length; i++) {
        var c = chev[i];
        EL.chev[i].setAttribute('transform', 'translate(' + c.x.toFixed(1) + ' ' + c.y.toFixed(1) + ') rotate(' + c.ang.toFixed(1) + ') scale(' + c.s + ')');
      }
    }
    if (EL.rdist) {
      var txt = '';
      try { txt = (typeof W.n3Dist === 'function') ? W.n3Dist(info.remain) : ''; } catch (e) {}
      if (!txt && EL.manSrcD) txt = EL.manSrcD.textContent;
      if (txt && EL.rdist.textContent !== txt) EL.rdist.textContent = txt;
    }
  }

  /* ============================================================
     HUD
     ============================================================ */
  function setText(el, key, val) {
    if (!el) return;
    if (S.hud[key] === val) return;
    S.hud[key] = val;
    el.textContent = val;
  }
  function setHtml(el, key, val) {
    if (!el) return;
    if (S.hud[key] === val) return;
    S.hud[key] = val;
    el.innerHTML = val;
  }
  function syncHud(force) {
    var n3 = lexN3();
    var spd = getSpeed();
    var deg = Math.round(norm(S.heading)) % 360;
    setText(EL.spd, 'spd', String(Math.round(spd)));
    setText(EL.deg, 'deg', deg + '°');
    if (EL.compass && (force || S.compassDeg !== deg)) {
      S.compassDeg = deg;
      try { EL.compass.setAttribute('aria-label', 'Bússola, rumo ' + deg + ' graus'); } catch (e) {}
    }
    /* card de manobra: espelha os elementos da navegação */
    var hasRoute = !!(n3 && n3.route && n3.steps && n3.steps.length);
    if (EL.man) {
      var off = !hasRoute;
      if (S.hud.manOff !== off) { S.hud.manOff = off; EL.man.classList.toggle('off', off); }
    }
    if (hasRoute) {
      if (EL.manSrcIco && EL.manIco) setHtml(EL.manIco, 'ico', EL.manSrcIco.innerHTML);
      if (EL.manSrcT && EL.manT) setText(EL.manT, 'manT', EL.manSrcT.textContent || 'Rota');
      if (EL.manSrcS && EL.manS) setText(EL.manS, 'manS', EL.manSrcS.textContent || '');
      if (EL.manSrcD && EL.manD) setText(EL.manD, 'manD', EL.manSrcD.textContent || '—');
    }
    /* rua / cidade */
    var info = stepInfo(n3);
    var street = '';
    if (info && info.st) {
      var tp = info.st.maneuver && info.st.maneuver.type;
      street = (tp === 'arrive') ? 'Destino' : (info.st.name || '');
    }
    if (!street && n3 && n3.dest && n3.dest.name) street = String(n3.dest.name);
    if (!street) street = 'Aura 360';
    setText(EL.street, 'street', street);
    var city = '';
    var pl = lexPlace();
    if (pl) city = [pl.city, pl.state].filter(Boolean).join(' · ');
    setText(EL.city, 'city', city);
    updateRoute(false);
    renderPill();
  }

  /* ---------- bússola / fita ---------- */
  function buildCompassTape() {
    if (S.tapeBuilt || !EL.tape) return;
    S.tapeBuilt = true;
    var cards = { 0: 'N', 45: 'NE', 90: 'L', 135: 'SE', 180: 'S', 225: 'SO', 270: 'O', 315: 'NO' };
    var html = '', d, n, x, lab;
    for (d = -540; d <= 540; d += 10) {
      x = 1080 + d * 2;
      var maj = (norm(d) % 30 === 0);
      html += '<i class="n360-ctick" style="left:' + x + 'px;top:' + (maj ? 0 : 3) + 'px;height:' + (maj ? 8 : 4) + 'px"></i>';
    }
    for (d = -540; d <= 540; d += 45) {
      n = norm(d);
      x = 1080 + d * 2;
      lab = cards[n] || String(n);
      html += '<span class="n360-clab' + (cards[n] ? ' maj' : '') + '" style="left:' + x + 'px">' + lab + '</span>';
    }
    EL.tape.innerHTML = html;
  }
  function updateCompass() {
    if (!EL.tape) return;
    var cw = S.geo.compassW || 140;
    var tx = cw / 2 - 1080 - S.heading * 2;
    var val = tx.toFixed(2);
    if (EL.tape._n360tx !== val) {
      EL.tape._n360tx = val;
      EL.tape.style.transform = 'translate3d(' + val + 'px,0,0)';
    }
  }
  function measure() {
    var w = 0, h = 0, cw = 140;
    try { if (EL.stage) { w = EL.stage.clientWidth; h = EL.stage.clientHeight; } } catch (e) {}
    if (!w) w = W.innerWidth || 390;
    if (!h) h = W.innerHeight || 844;
    try { if (EL.compass) cw = EL.compass.clientWidth || cw; } catch (e) {}
    S.geo.w = w; S.geo.h = h; S.geo.compassW = cw;
  }

  /* ============================================================
     Carro do usuário
     ============================================================ */
  function syncCar(force) {
    if (!EL.car) return;
    var u = '';
    var src = EL.carimg || $('carimg');
    if (src) {
      try { u = src.currentSrc || src.src || ''; } catch (e) {}
      if (!u) { try { u = src.getAttribute('src') || ''; } catch (e) {} }
    }
    if (!u || /^about:blank/i.test(u)) u = 'car.png';
    var gen = !!(src && src.classList && src.classList.contains('gen')) && !/\/car\.png(\?|$)/i.test(u);
    if (force || S.car.src !== u) {
      S.car.src = u;
      try { EL.car.src = u; } catch (e) {}
    }
    if (EL.car._n360gen !== gen) {
      EL.car._n360gen = gen;
      EL.car.classList.toggle('gen', gen);
    }
  }
  function initCarListeners() {
    if (EL.car) {
      EL.car.onerror = function () {
        if (!/\/car\.png(\?|$)/i.test(EL.car.src)) {
          S.car.src = 'car.png';
          try { EL.car.src = 'car.png'; } catch (e) {}
          EL.car.classList.remove('gen');
          EL.car._n360gen = false;
        }
      };
    }
    var src = EL.carimg || $('carimg');
    if (src) {
      try { src.addEventListener('load', function () { syncCar(true); }); } catch (e) {}
      try { src.addEventListener('error', function () { setTimeout(function () { syncCar(true); }, 30); }); } catch (e) {}
    }
    syncCar(true);
  }

  /* ============================================================
     Interação 360 (ponteiro, pinça, roda, teclado)
     ============================================================ */
  function currentLook() { return S.look; }
  function setLook(v) {
    S.look = norm(v);
    S.recentering = false;
    S.lastInteract = performance.now();
  }
  function startRecenter(auto) {
    var d = shortAngle(S.look);
    if (Math.abs(d) < 0.2) { S.look = 0; S.recentering = false; return; }
    if (S.reduced) { S.look = 0; S.recentering = false; S.lastInteract = performance.now(); return; }
    S.recentering = true;
    S.lastInteract = performance.now();
    if (!auto) announce('Visão recentralizada');
  }
  function onPointerDown(e) {
    if (!S.open) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    S.lastInteract = performance.now();
    S.recentering = false;
    try { S.pointers[e.pointerId] = { x: e.clientX, y: e.clientY }; } catch (err) { S.pointers['p' + e.pointerId] = { x: e.clientX, y: e.clientY }; }
    S.pointerCount++;
    try { if (EL.stage && EL.stage.setPointerCapture) EL.stage.setPointerCapture(e.pointerId); } catch (err) {}
    if (S.pointerCount >= 2) {
      var pts = [];
      for (var k in S.pointers) { if (Object.prototype.hasOwnProperty.call(S.pointers, k)) pts.push(S.pointers[k]); }
      if (pts.length >= 2) {
        var dx = pts[0].x - pts[1].x, dy = pts[0].y - pts[1].y;
        S.pinch = { dist: Math.max(10, Math.hypot(dx, dy)), fov: S.fov };
        S.dragging = false;
        S.drag = null;
      }
    } else {
      S.dragging = true;
      S.drag = { id: e.pointerId, x: e.clientX };
    }
  }
  function onPointerMove(e) {
    if (!S.open) return;
    var p = S.pointers[e.pointerId];
    if (!p) return;
    p.x = e.clientX; p.y = e.clientY;
    if (S.pinch && S.pointerCount >= 2) {
      var pts = [];
      for (var k in S.pointers) { if (Object.prototype.hasOwnProperty.call(S.pointers, k)) pts.push(S.pointers[k]); }
      if (pts.length >= 2) {
        var dx = pts[0].x - pts[1].x, dy = pts[0].y - pts[1].y;
        var dist = Math.max(10, Math.hypot(dx, dy));
        var nf = S.pinch.fov * (S.pinch.dist / dist);
        S.fov = clamp(nf, 60, 100);
        S.lastInteract = performance.now();
      }
      return;
    }
    if (S.dragging && S.drag && S.drag.id === e.pointerId) {
      var ddx = e.clientX - S.drag.x;
      S.drag.x = e.clientX;
      S.look = norm(S.look - ddx * 0.35);
      S.recentering = false;
      S.lastInteract = performance.now();
    }
  }
  function onPointerUp(e) {
    if (S.pointers[e.pointerId]) { delete S.pointers[e.pointerId]; S.pointerCount = Math.max(0, S.pointerCount - 1); }
    try { if (EL.stage && EL.stage.releasePointerCapture) EL.stage.releasePointerCapture(e.pointerId); } catch (err) {}
    if (S.pointerCount <= 1) {
      S.pinch = null;
      if (S.pointerCount === 1) {
        var remainingId = null, pos = null;
        for (var k in S.pointers) { if (Object.prototype.hasOwnProperty.call(S.pointers, k)) { remainingId = k; pos = S.pointers[k]; } }
        if (pos) { S.dragging = true; S.drag = { id: isNaN(+remainingId) ? e.pointerId : +remainingId, x: pos.x }; }
        else { S.dragging = false; S.drag = null; }
      } else {
        S.dragging = false; S.drag = null;
      }
    }
  }
  function onWheel(e) {
    if (!S.open) return;
    e.preventDefault();
    var d = (e.deltaY > 0) ? 4 : -4;
    S.fov = clamp(S.fov + d, 60, 100);
    S.lastInteract = performance.now();
  }
  var KEYS_INPUT = /^(INPUT|TEXTAREA|SELECT)$/;
  function isTypingTarget(t) {
    if (!t) return false;
    if (KEYS_INPUT.test(t.tagName || '')) return true;
    if (t.isContentEditable) return true;
    return false;
  }
  function isEscapeBlocked() {
    try {
      if (DOC.querySelector('#confirm.on,#stopsel.on,#fuelsel.on,#vehsel.on,#stopedit.on,#alertmodal.on,#tripsum.on')) return true;
    } catch (e) {}
    return false;
  }
  function onKeyDown(e) {
    if (!S.open) return;
    if (e.key === 'Escape') {
      if (isEscapeBlocked()) return;
      e.preventDefault();
      e.stopPropagation();
      close360('esc');
      return;
    }
    if (isEscapeBlocked()) return;
    if (isTypingTarget(e.target)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Tab') {
      if (!EL.root) return;
      var all = EL.root.querySelectorAll('button:not([disabled])');
      var vis = [];
      for (var i = 0; i < all.length; i++) {
        var b = all[i];
        if (b.offsetWidth > 0 || b.offsetHeight > 0) vis.push(b);
      }
      if (!vis.length) return;
      var first = vis[0], last = vis[vis.length - 1];
      var act = DOC.activeElement;
      if (e.shiftKey) {
        if (act === first || !EL.root.contains(act)) { e.preventDefault(); try { last.focus(); } catch (err) {} }
      } else {
        if (act === last || !EL.root.contains(act)) { e.preventDefault(); try { first.focus(); } catch (err) {} }
      }
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setLook(S.look - 15);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setLook(S.look + 15);
    } else if (e.key === 'Home') {
      e.preventDefault();
      startRecenter(false);
    }
  }
  function onReducedChange() {
    S.reduced = !!(W.matchMedia && W.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (EL.root) EL.root.classList.toggle('reduced', S.reduced);
  }

  /* ============================================================
     Loop principal (um único rAF enquanto aberto e visível)
     ============================================================ */
  function setMoving(on) {
    on = !!on;
    if (S.moving === on) return;
    S.moving = on;
    if (EL.root) EL.root.classList.toggle('moving', on);
  }
  function update(dt, ts) {
    var spd = getSpeed();
    var raw = safeBearing();
    if (S.smoothBase == null) { S.smoothBase = raw; S.prevRaw = raw; }
    var prevRaw = S.prevRaw == null ? raw : S.prevRaw;
    var rawDelta = shortAngle(raw - prevRaw);
    S.prevRaw = raw;
    if (!S.reduced) {
      var d = shortAngle(raw - S.smoothBase);
      if (Math.abs(d) > 0.01) S.smoothBase = norm(S.smoothBase + d * Math.min(1, dt * 3.4));
      else S.smoothBase = raw;
    } else {
      S.smoothBase = raw;
    }
    var rate = dt > 0 ? rawDelta / dt : 0;
    S.turnRate += (clamp(rate, -120, 120) - S.turnRate) * Math.min(1, dt * 4);

    /* recentralização automática ~5s parado no toque, apenas em movimento */
    var pinching = !!(S.pinch && S.pointerCount >= 2);
    if (!S.dragging && !pinching && !S.recentering && spd > 10 && (ts - S.lastInteract) > 5000) {
      if (Math.abs(shortAngle(S.look)) > 0.5) startRecenter(true);
    }
    if (S.recentering) {
      if (S.reduced) { S.look = 0; S.recentering = false; S.lastInteract = ts; }
      else {
        var ld = shortAngle(-S.look);
        if (Math.abs(ld) < 0.12) { S.look = 0; S.recentering = false; S.lastInteract = ts; }
        else S.look = norm(S.look + ld * Math.min(1, dt * 7));
      }
    }
    S.heading = norm(S.smoothBase + S.look);

    /* camada de imagem ativa: pan + fov (transform apenas) */
    if (S.img.ready && S.img.el) applyPhotoTransform(S.img.el, false);
    /* fundo realista local: pan suave conforme o olhar (sem layout por frame) */
    if (!S.photoShown && EL.local) {
      var lw = S.geo.w || 390;
      var lookClamped = clamp(shortAngle(S.look || 0), -110, 110);
      var lpx = (-(lookClamped / 110) * lw * 0.055).toFixed(1);
      if (EL.local._n360tx !== lpx) { EL.local._n360tx = lpx; EL.local.style.transform = 'translate3d(' + lpx + 'px,0,0) scale(1.12)'; }
    }
    /* fundo procedural: panorama 360 com wrap contínuo */
    if (!S.photoShown) {
      var w = S.geo.w || 390;
      if (EL.far) {
        var ft = (-(S.heading / 360) * 3 * w).toFixed(1);
        if (EL.far._n360tx !== ft) { EL.far._n360tx = ft; EL.far.style.transform = 'translate3d(' + ft + 'px,0,0)'; }
      }
      if (EL.near) {
        var nt = (-(S.heading / 360) * 4 * w).toFixed(1);
        if (EL.near._n360tx !== nt) { EL.near._n360tx = nt; EL.near.style.transform = 'translate3d(' + nt + 'px,0,0)'; }
      }
    }
    /* carro: bob / inclinação por velocidade e curva */
    setMoving(spd > 1.5);
    if (EL.carwrap) {
      var sf = clamp(spd / 100, 0, 1.2);
      var bob = 0, lean = 0, bx = 0;
      if (!S.reduced && spd > 2) {
        bob = Math.sin(ts * 0.011) * (0.7 + sf * 1.9);
        bx = Math.sin(ts * 0.007 + 1.3) * 0.55 * sf;
        lean = clamp(S.turnRate * 0.055, -6, 6) * clamp(spd / 28, 0, 1);
      }
      var tf = 'translate3d(' + bx.toFixed(2) + 'px,' + bob.toFixed(2) + 'px,0) rotate(' + lean.toFixed(2) + 'deg)';
      if (EL.carwrap._n360tf !== tf) { EL.carwrap._n360tf = tf; EL.carwrap.style.transform = tf; }
    }
    updateCompass();

    /* HUD sincronizado a ~400ms */
    if (ts - S.lastHud > 400) { S.lastHud = ts; syncHud(false); }
    /* rede e cenário procedural ~500ms/1s (sem layout por frame) */
    if (ts - S.lastTick > 500) {
      S.lastTick = ts;
      networkTick(false);
    }
    if (ts - S.lastProc > 1000) {
      S.lastProc = ts;
      if (S.proc.key !== S._tmpKey) {
        var ws = applyWeatherAttrs();
        var p = getPos();
        var latR = Math.round((isFinite(p[1]) ? p[1] : 0) * 200), lonR = Math.round((isFinite(p[0]) ? p[0] : 0) * 200);
        S._tmpKey = latR + '|' + lonR + '|' + ws.key;
        if (S._tmpKey !== S.proc.key) buildProcedural(false);
      }
    }
  }
  function frame(ts) {
    if (!S.open) { S.raf = 0; return; }
    if (DOC.hidden) { S.raf = 0; return; }
    S.raf = requestAnimationFrame(frame);
    var dt = (ts - S.lastT) / 1000;
    if (!isFinite(dt) || dt <= 0) dt = 0.016;
    dt = Math.min(0.05, Math.max(0.001, dt));
    S.lastT = ts;
    update(dt, ts);
  }

  /* ============================================================
     Abrir / fechar
     ============================================================ */
  function pauseMap() {
    var n3 = lexN3();
    if (!n3) return;
    try {
      if (n3.followRaf) { cancelAnimationFrame(n3.followRaf); n3.followRaf = null; }
      if (n3.map && typeof n3.map.stop === 'function') n3.map.stop();
      if (n3.progT) { clearTimeout(n3.progT); n3.progT = 0; }
      n3.prog = false;
    } catch (e) {}
  }
  function restoreMap() {
    var n3 = lexN3();
    if (!n3) return;
    try {
      if (n3.map) n3.map.resize();
      if (typeof W.n3Center === 'function') W.n3Center(0);
    } catch (e) {}
    var navOn = !!(EL.nav && EL.nav.classList.contains('on'));
    if (navOn) {
      try { if (typeof W.n3HudVisible === 'function') W.n3HudVisible(); } catch (e) {}
      if (n3.route && n3.follow && !n3.followRaf && typeof W.n3FollowStart === 'function') {
        try { W.n3FollowStart(); } catch (e) {}
      }
      setTimeout(function () {
        if (S.open) return;
        if (!EL.nav || !EL.nav.classList.contains('on')) return;
        var n = lexN3();
        if (!n) return;
        try { if (n.map) n.map.resize(); } catch (e) {}
        try { if (typeof W.n3Center === 'function') W.n3Center(0); } catch (e) {}
      }, 45);
    }
  }
  function open360() {
    if (S.open) return true;
    if (!EL.nav || !EL.root || !EL.nav.classList.contains('on')) return false;
    S.open = true;
    W.__n360Active = true;
    S.prevFocus = DOC.activeElement && DOC.activeElement.focus ? DOC.activeElement : null;
    pauseMap();
    /* estado de interação / cena */
    S.look = 0; S.recentering = false; S.dragging = false; S.drag = null;
    S.pointers = {}; S.pointerCount = 0; S.pinch = null;
    S.fov = 88; S.smoothBase = null; S.prevRaw = null; S.turnRate = 0;
    S.lastInteract = performance.now();
    S.dirKey = ''; S.dir = 0; S.bend = 1;
    var nowT = performance.now();
    S.hud = {}; S.lastHud = nowT; S.lastTick = nowT; S.lastProc = nowT; S._tmpKey = '';
    S.lastAnn = ''; S.lastAnnAt = 0; S.car = { src: S.car.src };
    S.photoShown = false;
    onReducedChange();
    resetPhoto();
    /* rede */
    S.net.token++;
    S.net.loading = false; S.net.pending = false; S.net.pendingProvider = '';
    S.net.ctl = null; S.net.fail = 0; S.net.retryAt = 0;
    S.net.dataSaver = dataSaver(); S.net.localAnnounced = false;
    clearRetryTimer();
    clearTimeout(S.net.openT); S.net.openT = 0;
    clearTimeout(S.net.timeoutT); S.net.timeoutT = 0;
    abortPrefetch();
    /* exibe overlay */
    EL.nav.classList.add('n360-on');
    EL.root.classList.add('on');
    EL.root.setAttribute('aria-hidden', 'false');
    try { if (typeof W.n3HudVisible === 'function') W.n3HudVisible(); } catch (e) {}
    measure();
    buildCompassTape();
    buildProcedural(false);
    syncCar(true);
    var base = safeBearing();
    S.smoothBase = base; S.prevRaw = base; S.heading = norm(base + S.look);
    renderPill();
    syncHud(true);
    updateRoute(true);
    /* loop */
    S.lastT = performance.now();
    if (!DOC.hidden) S.raf = requestAnimationFrame(frame);
    /* primeira busca de panorama sem bloquear a abertura */
    if (!S.net.dataSaver && navigator.onLine !== false) {
      S.net.openT = setTimeout(function () {
        S.net.openT = 0;
        if (S.open && !DOC.hidden) networkTick(true);
      }, 140);
    }
    /* foco para o botão Voltar/Mapa */
    setTimeout(function () {
      if (!S.open || !EL.back) return;
      try { EL.back.focus({ preventScroll: true }); } catch (e) {}
    }, 40);
    announce('Visão 360 aberta');
    return true;
  }
  function close360(reason) {
    if (!S.open) return false;
    S.open = false;
    W.__n360Active = false;
    if (S.raf) { cancelAnimationFrame(S.raf); S.raf = 0; }
    if (S.net.openT) { clearTimeout(S.net.openT); S.net.openT = 0; }
    if (S.net.timeoutT) { clearTimeout(S.net.timeoutT); S.net.timeoutT = 0; }
    clearRetryTimer();
    S.net.retryAt = 0; S.net.pending = false; S.net.pendingProvider = '';
    S.net.token++;
    var c = S.net.ctl; S.net.ctl = null;
    if (c) { try { c.abort(); } catch (e) {} }
    S.net.loading = false;
    abortPrefetch();
    S.pointers = {}; S.pointerCount = 0; S.pinch = null; S.dragging = false; S.drag = null;
    if (EL.photo) EL.photo.classList.remove('on');
    if (EL.root) EL.root.classList.remove('has-photo');
    [EL.imgA, EL.imgB].forEach(function (im) {
      if (!im) return;
      im.onload = null; im.onerror = null;
      im.classList.remove('on');
    });
    S.img = { ready: false, provider: '', heading: 0, bucket: -1, pos: null, el: null, url: '', kind: '' };
    S.photoShown = false;
    if (EL.root) {
      EL.root.classList.remove('moving');
      EL.root.classList.remove('on');
      EL.root.setAttribute('aria-hidden', 'true');
    }
    S.moving = false;
    if (EL.nav) EL.nav.classList.remove('n360-on');
    restoreMap();
    /* devolve o foco */
    var pf = S.prevFocus; S.prevFocus = null;
    if (pf && pf.isConnected && !pf.disabled) {
      var rect = null;
      try { rect = pf.getBoundingClientRect(); } catch (e) {}
      if (rect && (rect.width > 0 || rect.height > 0)) {
        try { pf.focus({ preventScroll: true }); } catch (e) {}
      }
    } else if (EL.openBtn && EL.nav && EL.nav.classList.contains('on')) {
      try { EL.openBtn.focus({ preventScroll: true }); } catch (e) {}
    }
    return true;
  }

  /* ============================================================
     Integração com o app (wrappers leves)
     ============================================================ */
  function wrapGlobals() {
    if (S.wrapped) return;
    S.wrapped = true;
    var origShow = W.show;
    if (typeof origShow === 'function') {
      W.show = function (n, opts) {
        if (S.open) close360('show');
        return origShow.apply(this, arguments);
      };
    }
    var origN3Show = W.n3Show;
    if (typeof origN3Show === 'function') {
      W.n3Show = function (on) {
        if (on) {
          if (S.open) close360('n3show-on');
          return origN3Show.apply(this, arguments);
        }
        var r = origN3Show.apply(this, arguments);
        if (S.open) close360('n3show-off');
        return r;
      };
    }
    var origN3End = W.n3End;
    if (typeof origN3End === 'function') {
      W.n3End = function () {
        if (S.open) close360('n3end');
        return origN3End.apply(this, arguments);
      };
    }
    var origFollowStart = W.n3FollowStart;
    if (typeof origFollowStart === 'function') {
      W.n3FollowStart = function () {
        if (S.open || W.__n360Active) return;
        return origFollowStart.apply(this, arguments);
      };
    }
    var origFollowStop = W.n3FollowStop;
    W.n3FollowStop = function () {
      var n3 = lexN3();
      if (n3 && n3.followRaf) { try { cancelAnimationFrame(n3.followRaf); } catch (e) {} }
      if (n3) n3.followRaf = null;
      if (typeof origFollowStop === 'function') { try { return origFollowStop.apply(this, arguments); } catch (e) {} }
    };
    var origTurn = W.n3Turn;
    if (typeof origTurn === 'function') {
      W.n3Turn = function () {
        var r = origTurn.apply(this, arguments);
        if (S.open) { try { syncHud(false); } catch (e) {} }
        return r;
      };
    }
    var origMetrics = W.n3Metrics;
    if (typeof origMetrics === 'function') {
      W.n3Metrics = function () {
        var r = origMetrics.apply(this, arguments);
        if (S.open) { try { syncHud(false); } catch (e) {} }
        return r;
      };
    }
    var origApplyCar = W.applyCarImages;
    if (typeof origApplyCar === 'function') {
      W.applyCarImages = function () {
        var p = origApplyCar.apply(this, arguments);
        try {
          Promise.resolve(p).then(function () { syncCar(true); }, function () { syncCar(true); });
        } catch (e) {}
        return p;
      };
    }
  }

  /* ============================================================
     Eventos e inicialização
     ============================================================ */
  function bindEvents() {
    if (EL.openBtn) EL.openBtn.addEventListener('click', function (e) {
      e.preventDefault();
      open360();
    });
    if (EL.back) EL.back.addEventListener('click', function () { close360('back'); });
    if (EL.mapa) EL.mapa.addEventListener('click', function () { close360('mapa'); });
    if (EL.recenter) EL.recenter.addEventListener('click', function () { startRecenter(false); });
    if (EL.maps) EL.maps.addEventListener('click', function () {
      var n3 = lexN3();
      var dest = n3 && n3.dest ? n3.dest : '';
      if (!dest) { var nav = lexNav(); if (nav && nav.dest) dest = nav.dest; }
      try {
        if (typeof W.openMaps === 'function') W.openMaps(dest, n3 ? n3.stops : null);
      } catch (e) {}
    });
    if (EL.end) EL.end.addEventListener('click', function () {
      if (typeof W.askConfirm === 'function') {
        W.askConfirm('Encerrar viagem?', 'Encerrar', function () {
          try { if (typeof W.n3End === 'function') W.n3End(); } catch (e) {}
        });
      } else {
        try { if (typeof W.n3End === 'function') W.n3End(); } catch (e) {}
      }
    });
    if (EL.stage) {
      EL.stage.addEventListener('pointerdown', onPointerDown);
      EL.stage.addEventListener('pointermove', onPointerMove);
      EL.stage.addEventListener('pointerup', onPointerUp);
      EL.stage.addEventListener('pointercancel', onPointerUp);
      EL.stage.addEventListener('lostpointercapture', onPointerUp);
      EL.stage.addEventListener('wheel', onWheel, { passive: false });
    }
    DOC.addEventListener('keydown', onKeyDown, true);
    DOC.addEventListener('visibilitychange', onVisibility);
    W.addEventListener('online', function () {
      if (!S.open || DOC.hidden) return;
      S.net.retryAt = 0; clearRetryTimer();
      networkTick(true);
      renderPill();
    });
    W.addEventListener('offline', function () { if (S.open) renderPill(); });
    W.addEventListener('resize', function () {
      if (!S.open) return;
      measure();
      applyPhotoTransformAll();
    });
    W.addEventListener('orientationchange', function () {
      if (!S.open) return;
      setTimeout(function () { if (S.open) { measure(); applyPhotoTransformAll(); } }, 180);
    });
    try {
      var mq = W.matchMedia ? W.matchMedia('(prefers-reduced-motion: reduce)') : null;
      if (mq) {
        if (mq.addEventListener) mq.addEventListener('change', onReducedChange);
        else if (mq.addListener) mq.addListener(onReducedChange);
      }
    } catch (e) {}
  }

  function init() {
    collectEls();
    if (!EL.root || !EL.nav) return;
    /* pré-carrega as cenas realistas locais (fallback instantâneo offline) */
    try {
      var localScenes = ['n360-day.jpg', 'n360-dusk.jpg', 'n360-night.jpg'];
      var localLoaded = 0;
      localScenes.forEach(function (src) {
        var im = new Image();
        im.onload = function () {
          localLoaded++;
          if (EL.root && localLoaded > 0) EL.root.classList.add('has-local-photo');
        };
        im.onerror = function () {
          if (localLoaded === 0 && EL.root) EL.root.classList.remove('has-local-photo');
        };
        im.src = src;
      });
    } catch (e) {}
    S.reduced = !!(W.matchMedia && W.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (EL.root) EL.root.classList.toggle('reduced', S.reduced);
    W.__n360Active = false;
    buildCompassTape();
    initCarListeners();
    bindEvents();
    wrapGlobals();
    /* API de depuração/QA */
    W.__n360 = {
      open: function () { return open360(); },
      close: function () { return close360('api'); },
      recenter: function () { startRecenter(false); },
      state: function () {
        return {
          open: S.open, __active: !!W.__n360Active, heading: S.heading, base: S.smoothBase,
          look: S.look, fov: S.fov, lookOffset: S.look, speed: getSpeed(),
          photo: S.img.ready ? { provider: S.img.provider, heading: S.img.heading, url: S.img.url } : null,
          net: { loading: S.net.loading, pending: S.net.pending, retryAt: S.net.retryAt, dataSaver: S.net.dataSaver, fail: S.net.fail },
          cache: S.cache.size, moving: S.moving, reduced: S.reduced, dirKey: S.dirKey,
          raf: !!S.raf, photoShown: S.photoShown, token: S.net.token, pendingProvider: S.net.pendingProvider
        };
      }
    };
  }

  if (DOC.readyState === 'loading') DOC.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
