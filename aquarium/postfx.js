// ===========================================================================
// postfx.js  —  style post-processing stack layered on top of the aquarium.
//
// Renders the scene into an offscreen framebuffer, then draws a fullscreen
// quad that applies three independently toggleable style modes:
//   * Toon      — posterize (color quantization) + optional Sobel outline
//   * Pixel     — UV-quantized dot / pixel-art look
//   * Grade     — brightness / contrast / saturation / tint color grading
//
// The original aquarium code is untouched except for a 4-line hook in
// renderMono() (aquarium.js). State is also driveable via URL params, e.g.
//   ?fx=toon,edge,pixel&pixelSize=6&levels=5&view=6
//
// Exposes window.g_postfx with enabled()/begin(gl,w,h)/end(gl,w,h).
// ===========================================================================
(function () {
  'use strict';

  // Boot defaults (overridable via URL params). Grade on with a saturation lift.
  var st = {
    toon:  { on: false, levels: 5 },
    edge:  { on: false, strength: 2.5 },
    pixel: { on: false, size: 6 },
    grade: { on: true, brightness: 0.0, contrast: 1.0, saturation: 2.0, tint: [1, 1, 1] }
  };
  var DEFAULT_VIEW = 6; // up-gaze

  // Camera aim trim (pitch/yaw in radians), read by setToCameraLookAt in
  // aquarium.js. Applied on top of whatever view preset is active.
  window.g_viewTrim = window.g_viewTrim || { pitch: -6 * Math.PI / 180, yaw: 0 };
  var TRIM_STEP = 3 * Math.PI / 180;     // per nudge / repeat tick
  var TRIM_PITCH_MAX = 1.30;             // ~74 deg, stays clear of straight-up gimbal
  var TRIM_YAW_MAX = 1.50;               // ~86 deg pan each side
  var trimReadout = null;

  var VERT = [
    'attribute vec2 a_pos;',
    'varying vec2 v_uv;',
    'void main() {',
    '  v_uv = a_pos * 0.5 + 0.5;',
    '  gl_Position = vec4(a_pos, 0.0, 1.0);',
    '}'
  ].join('\n');

  var FRAG = [
    'precision mediump float;',
    'varying vec2 v_uv;',
    'uniform sampler2D u_image;',
    'uniform vec2 u_res;',
    'uniform float u_pixelOn, u_pixelSize;',
    'uniform float u_toonOn, u_levels;',
    'uniform float u_edgeOn, u_edgeStrength;',
    'uniform float u_gradeOn, u_brightness, u_contrast, u_saturation;',
    'uniform vec3 u_tint;',
    'float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }',
    'void main() {',
    '  vec2 uv = v_uv;',
    '  vec2 texel = 1.0 / u_res;',
    '  float edge = 0.0;',
    '  if (u_edgeOn > 0.5) {',
    '    float tl = luma(texture2D(u_image, uv + texel * vec2(-1.0,  1.0)).rgb);',
    '    float t  = luma(texture2D(u_image, uv + texel * vec2( 0.0,  1.0)).rgb);',
    '    float tr = luma(texture2D(u_image, uv + texel * vec2( 1.0,  1.0)).rgb);',
    '    float l  = luma(texture2D(u_image, uv + texel * vec2(-1.0,  0.0)).rgb);',
    '    float r  = luma(texture2D(u_image, uv + texel * vec2( 1.0,  0.0)).rgb);',
    '    float bl = luma(texture2D(u_image, uv + texel * vec2(-1.0, -1.0)).rgb);',
    '    float b  = luma(texture2D(u_image, uv + texel * vec2( 0.0, -1.0)).rgb);',
    '    float br = luma(texture2D(u_image, uv + texel * vec2( 1.0, -1.0)).rgb);',
    '    float gx = -tl - 2.0 * l - bl + tr + 2.0 * r + br;',
    '    float gy =  tl + 2.0 * t + tr - bl - 2.0 * b - br;',
    '    edge = clamp(sqrt(gx * gx + gy * gy) * u_edgeStrength, 0.0, 1.0);',
    '  }',
    '  if (u_pixelOn > 0.5) {',
    '    vec2 blocks = max(u_res / max(u_pixelSize, 1.0), vec2(1.0));',
    '    uv = (floor(uv * blocks) + 0.5) / blocks;',
    '  }',
    '  vec3 col = texture2D(u_image, uv).rgb;',
    '  if (u_toonOn > 0.5) {',
    '    col = floor(col * u_levels + 0.5) / u_levels;',
    '  }',
    '  if (u_gradeOn > 0.5) {',
    '    col = (col - 0.5) * u_contrast + 0.5 + u_brightness;',
    '    float g = luma(col);',
    '    col = mix(vec3(g), col, u_saturation);',
    '    col *= u_tint;',
    '  }',
    '  col = mix(col, vec3(0.0), edge);',
    '  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);',
    '}'
  ].join('\n');

  var prog = null, buf = null, posLoc = -1, loc = {}, glReady = false, domReady = false;
  var fbo = null, fbw = 0, fbh = 0;

  // Minimal offscreen color+depth framebuffer (raw WebGL, no tdl loader dep).
  function makeFbo(gl, w, h) {
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    var depth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, w, h);

    var fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);

    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fb: fb, tex: tex, depth: depth, w: w, h: h };
  }

  function compile(gl, type, src) {
    var s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error('postfx shader: ' + gl.getShaderInfoLog(s));
    }
    return s;
  }

  // GL objects — created lazily on first use (needs the live `gl` context).
  function initGl(gl) {
    var vs = compile(gl, gl.VERTEX_SHADER, VERT);
    var fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
    prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error('postfx link: ' + gl.getProgramInfoLog(prog));
    }
    posLoc = gl.getAttribLocation(prog, 'a_pos');
    [
      'u_image', 'u_res', 'u_pixelOn', 'u_pixelSize', 'u_toonOn', 'u_levels',
      'u_edgeOn', 'u_edgeStrength', 'u_gradeOn', 'u_brightness', 'u_contrast',
      'u_saturation', 'u_tint'
    ].forEach(function (n) { loc[n] = gl.getUniformLocation(prog, n); });

    buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1
    ]), gl.STATIC_DRAW);

    glReady = true;
  }

  // DOM / state — panel + URL params + initial view. Independent of GL, so it
  // runs even when no fx is active (the panel and view buttons must always show).
  function initDom() {
    if (domReady) return;
    domReady = true;
    parseUrl();
    buildUI();
    applyUrlView();
  }

  var P = {};

  P.enabled = function () {
    return st.toon.on || st.edge.on || st.pixel.on || st.grade.on;
  };

  P.begin = function (gl, w, h) {
    if (!glReady) initGl(gl);
    if (!fbo || fbw !== w || fbh !== h) {
      if (fbo) {
        try {
          gl.deleteFramebuffer(fbo.fb);
          gl.deleteTexture(fbo.tex);
          gl.deleteRenderbuffer(fbo.depth);
        } catch (e) {}
      }
      fbo = makeFbo(gl, w, h);
      fbw = w; fbh = h;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fb);
    gl.viewport(0, 0, w, h);
  };

  P.end = function (gl, w, h) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    // render() leaves colorMask at (F,F,F,T) (alpha-only pass); restore RGB
    // writes or the quad only writes alpha and the screen stays black.
    gl.colorMask(true, true, true, true);

    gl.useProgram(prog);
    // The scene left several vertex attrib arrays enabled, backed by buffers
    // too small for a 6-vertex draw; strict drivers (SwiftShader) then drop the
    // quad with INVALID_OPERATION. Disable them all, enable only a_pos.
    var maxAttribs = gl.getParameter(gl.MAX_VERTEX_ATTRIBS);
    for (var i = 0; i < maxAttribs; i++) gl.disableVertexAttribArray(i);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, fbo.tex);
    gl.uniform1i(loc.u_image, 0);
    gl.uniform2f(loc.u_res, w, h);
    gl.uniform1f(loc.u_pixelOn, st.pixel.on ? 1 : 0);
    gl.uniform1f(loc.u_pixelSize, st.pixel.size);
    gl.uniform1f(loc.u_toonOn, st.toon.on ? 1 : 0);
    gl.uniform1f(loc.u_levels, st.toon.levels);
    gl.uniform1f(loc.u_edgeOn, st.edge.on ? 1 : 0);
    gl.uniform1f(loc.u_edgeStrength, st.edge.strength);
    gl.uniform1f(loc.u_gradeOn, st.grade.on ? 1 : 0);
    gl.uniform1f(loc.u_brightness, st.grade.brightness);
    gl.uniform1f(loc.u_contrast, st.grade.contrast);
    gl.uniform1f(loc.u_saturation, st.grade.saturation);
    gl.uniform3f(loc.u_tint, st.grade.tint[0], st.grade.tint[1], st.grade.tint[2]);

    gl.drawArrays(gl.TRIANGLES, 0, 6);

    gl.disableVertexAttribArray(posLoc);
    gl.enable(gl.DEPTH_TEST); // scene relies on depth test being enabled
  };

  // --- URL params -----------------------------------------------------------
  function q() { return new URLSearchParams(window.location.search); }

  function hexToRgb(hex) {
    hex = hex.replace('#', '');
    if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
    return [
      parseInt(hex.substr(0, 2), 16) / 255,
      parseInt(hex.substr(2, 2), 16) / 255,
      parseInt(hex.substr(4, 2), 16) / 255
    ];
  }
  function rgbToHex(c) {
    function h(v) { var s = Math.round(v * 255).toString(16); return s.length < 2 ? '0' + s : s; }
    return '#' + h(c[0]) + h(c[1]) + h(c[2]);
  }

  function parseUrl() {
    var p = q();
    if (p.has('fx')) {
      // explicit override: the fx list fully specifies which modes are on.
      var fx = (p.get('fx') || '').split(',');
      st.toon.on = fx.indexOf('toon') >= 0;
      st.edge.on = fx.indexOf('edge') >= 0 || fx.indexOf('outline') >= 0;
      st.pixel.on = fx.indexOf('pixel') >= 0 || fx.indexOf('dot') >= 0;
      st.grade.on = fx.indexOf('grade') >= 0;
    }
    var n;
    if ((n = p.get('levels')) != null) st.toon.levels = +n;
    if ((n = p.get('edgeStrength')) != null) st.edge.strength = +n;
    if ((n = p.get('pixelSize')) != null) st.pixel.size = +n;
    if ((n = p.get('brightness')) != null) st.grade.brightness = +n;
    if ((n = p.get('contrast')) != null) st.grade.contrast = +n;
    if ((n = p.get('saturation')) != null) st.grade.saturation = +n;
    if ((n = p.get('tint')) != null) st.grade.tint = hexToRgb(n);
    if ((n = p.get('pitch')) != null) window.g_viewTrim.pitch = (+n) * Math.PI / 180;
    if ((n = p.get('yaw')) != null) window.g_viewTrim.yaw = (+n) * Math.PI / 180;
    if (p.has('logo') && typeof g_logo !== 'undefined') {
      // explicit override: this list fully specifies which logos are shown.
      var lg = p.get('logo');
      g_logo.hideAll();
      if (lg === 'all') g_logo.showAll();
      else if (lg) lg.split(',').forEach(function (nm) { g_logo.show(nm.trim()); });
    }
  }

  function applyUrlView() {
    var v = q().get('view');
    var i = (v != null) ? parseInt(v, 10) : DEFAULT_VIEW;
    if (!isNaN(i) && typeof setViewSettings === 'function') {
      g_viewSettingsIndex = i;
      setViewSettings(i);
    }
  }

  // --- UI panel -------------------------------------------------------------
  var VIEW_LABELS = ['실내 1', '실외 1', '실내 기본', '실외 기본', '센터', '실외 와이드', '↑ 올려다보기'];

  function el(tag, css, txt) {
    var e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (txt != null) e.appendChild(document.createTextNode(txt));
    return e;
  }

  function row(labelTxt, checked, onToggle) {
    var r = el('div', 'display:flex;align-items:center;gap:6px;margin:5px 0;');
    var cb = el('input');
    cb.type = 'checkbox';
    cb.checked = checked;
    cb.style.cssText = 'cursor:pointer;margin:0;';
    cb.addEventListener('change', function () { onToggle(cb.checked); });
    var lab = el('label', 'cursor:pointer;font-weight:600;', labelTxt);
    lab.addEventListener('click', function () { cb.checked = !cb.checked; onToggle(cb.checked); });
    r.appendChild(cb);
    r.appendChild(lab);
    return r;
  }

  function slider(labelTxt, min, max, step, val, onInput) {
    var wrap = el('div', 'margin:2px 0 8px 22px;font-size:10px;color:#cfe;');
    var head = el('div', 'display:flex;justify-content:space-between;');
    head.appendChild(el('span', null, labelTxt));
    var out = el('span', 'color:#8ff;', String(val));
    head.appendChild(out);
    var s = el('input', 'width:100%;cursor:pointer;');
    s.type = 'range';
    s.min = min; s.max = max; s.step = step; s.value = val;
    s.addEventListener('input', function () {
      out.textContent = s.value;
      onInput(parseFloat(s.value));
    });
    wrap.appendChild(head);
    wrap.appendChild(s);
    return wrap;
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function updateTrimReadout() {
    if (!trimReadout) return;
    var pd = Math.round(window.g_viewTrim.pitch * 180 / Math.PI);
    var yd = Math.round(window.g_viewTrim.yaw * 180 / Math.PI);
    trimReadout.textContent = 'pitch ' + pd + '°  yaw ' + yd + '°';
  }

  function resetTrim() {
    window.g_viewTrim.pitch = 0;
    window.g_viewTrim.yaw = 0;
    updateTrimReadout();
  }

  // dp/dy are step signs (-1, 0, +1).
  function nudgeTrim(dp, dy) {
    var t = window.g_viewTrim;
    t.pitch = clamp(t.pitch + dp * TRIM_STEP, -TRIM_PITCH_MAX, TRIM_PITCH_MAX);
    t.yaw = clamp(t.yaw + dy * TRIM_STEP, -TRIM_YAW_MAX, TRIM_YAW_MAX);
    updateTrimReadout();
  }

  // A held button that repeats its action while pressed (mouse + touch).
  function holdButton(label, css, onTick) {
    var b = el('button', css, label);
    var timer = null;
    function start(ev) {
      ev.preventDefault();
      onTick();
      if (timer) return;
      timer = setInterval(onTick, 60);
    }
    function stop() { if (timer) { clearInterval(timer); timer = null; } }
    b.addEventListener('pointerdown', start);
    b.addEventListener('pointerup', stop);
    b.addEventListener('pointerleave', stop);
    b.addEventListener('pointercancel', stop);
    return b;
  }

  function buildTrimPad(parent) {
    parent.appendChild(el('div',
      'margin-top:10px;font-weight:700;letter-spacing:1px;font-size:11px;color:#8ff;',
      '시점 각도 (트림)'));

    var pad = el('div',
      'display:grid;grid-template-columns:repeat(3,34px);grid-template-rows:repeat(3,26px);' +
      'gap:4px;margin-top:6px;justify-content:start;');
    var bc = 'padding:0;border-radius:6px;border:0;cursor:pointer;font-size:13px;' +
      'background:rgba(255,255,255,0.14);color:#fff;';
    var mid = 'padding:0;border-radius:6px;border:0;cursor:pointer;font-size:12px;' +
      'background:#1d6f8b;color:#fff;';
    var blank = 'visibility:hidden;';

    pad.appendChild(el('span', blank));
    pad.appendChild(holdButton('▲', bc, function () { nudgeTrim(1, 0); }));   // up = look higher
    pad.appendChild(el('span', blank));
    pad.appendChild(holdButton('◀', bc, function () { nudgeTrim(0, -1); }));  // left pan
    pad.appendChild(holdButton('○', mid, function () { resetTrim(); }));      // reset
    pad.appendChild(holdButton('▶', bc, function () { nudgeTrim(0, 1); }));   // right pan
    pad.appendChild(el('span', blank));
    pad.appendChild(holdButton('▼', bc, function () { nudgeTrim(-1, 0); }));  // down = look lower
    pad.appendChild(el('span', blank));
    parent.appendChild(pad);

    trimReadout = el('div', 'margin-top:5px;font-size:10px;color:#8ff;');
    parent.appendChild(trimReadout);
    updateTrimReadout();
  }

  function buildUI() {
    var panel = el('div',
      'position:absolute;bottom:12px;left:12px;z-index:20;width:210px;' +
      'max-height:calc(100vh - 24px);overflow-y:auto;' +
      'background:rgba(0,0,0,0.62);color:#fff;border-radius:10px;padding:10px 12px;' +
      'font-family:sans-serif;font-size:12px;line-height:1.2;backdrop-filter:blur(2px);' +
      '-webkit-backdrop-filter:blur(2px);user-select:none;');

    var header = el('div', 'display:flex;justify-content:space-between;align-items:center;' +
      'cursor:pointer;font-weight:700;letter-spacing:1px;font-size:11px;color:#8ff;', 'STYLE FX');
    var caret = el('span', 'font-size:10px;', '▾');
    header.appendChild(caret);
    panel.appendChild(header);

    var body = el('div', 'margin-top:8px;');
    panel.appendChild(body);

    header.addEventListener('click', function () {
      var hidden = body.style.display === 'none';
      body.style.display = hidden ? 'block' : 'none';
      caret.textContent = hidden ? '▾' : '▸';
    });

    // Toon
    body.appendChild(row('툰 / 셀 (Toon)', st.toon.on, function (v) { st.toon.on = v; }));
    body.appendChild(slider('levels', 2, 8, 1, st.toon.levels, function (v) { st.toon.levels = v; }));
    body.appendChild(row('외곽선 (Outline)', st.edge.on, function (v) { st.edge.on = v; }));
    body.appendChild(slider('strength', 0.3, 6, 0.1, st.edge.strength, function (v) { st.edge.strength = v; }));

    // Pixel
    body.appendChild(row('픽셀 / 도트 (Pixel)', st.pixel.on, function (v) { st.pixel.on = v; }));
    body.appendChild(slider('block px', 2, 24, 1, st.pixel.size, function (v) { st.pixel.size = v; }));

    // Grade
    body.appendChild(row('색보정 (Grade)', st.grade.on, function (v) { st.grade.on = v; }));
    body.appendChild(slider('brightness', -0.3, 0.3, 0.01, st.grade.brightness, function (v) { st.grade.brightness = v; }));
    body.appendChild(slider('contrast', 0.5, 2, 0.01, st.grade.contrast, function (v) { st.grade.contrast = v; }));
    body.appendChild(slider('saturation', 0, 2, 0.01, st.grade.saturation, function (v) { st.grade.saturation = v; }));

    var tintRow = el('div', 'display:flex;align-items:center;gap:8px;margin:2px 0 6px 22px;font-size:10px;color:#cfe;');
    tintRow.appendChild(el('span', null, 'tint'));
    var color = el('input', 'width:34px;height:18px;padding:0;border:0;background:none;cursor:pointer;');
    color.type = 'color';
    color.value = rgbToHex(st.grade.tint);
    color.addEventListener('input', function () { st.grade.tint = hexToRgb(color.value); });
    tintRow.appendChild(color);
    body.appendChild(tintRow);

    // Views
    body.appendChild(el('div', 'margin-top:6px;font-weight:700;letter-spacing:1px;font-size:11px;color:#8ff;', '카메라 시점'));
    var views = el('div', 'display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;');
    var count = (typeof g_viewSettings !== 'undefined') ? g_viewSettings.length : VIEW_LABELS.length;
    for (var i = 0; i < count; i++) {
      (function (idx) {
        var up = VIEW_LABELS[idx] && VIEW_LABELS[idx].indexOf('↑') >= 0;
        var b = el('button',
          'flex:0 0 auto;padding:4px 7px;border-radius:6px;border:0;cursor:pointer;font-size:10px;' +
          'background:' + (up ? '#1d6f8b' : 'rgba(255,255,255,0.14)') + ';color:#fff;',
          VIEW_LABELS[idx] || ('view ' + idx));
        b.addEventListener('click', function () {
          if (typeof setViewSettings === 'function') { g_viewSettingsIndex = idx; setViewSettings(idx); }
          resetTrim(); // each preset starts from a neutral aim
        });
        views.appendChild(b);
      })(i);
    }
    body.appendChild(views);

    buildTrimPad(body);

    if (typeof g_logo !== 'undefined') buildLogoSection(body);

    buildSettingsExport(body);

    document.body.appendChild(panel);

    // Hidden by default; press P to toggle the whole UI (this tuning panel plus
    // the aquarium's top-left fps/options overlay). e.code is layout/IME safe.
    var topUI = document.querySelector('.fpsContainer');
    var uiVisible = false;
    function setUIVisible(v) {
      panel.style.display = v ? 'block' : 'none';
      if (topUI) topUI.style.display = v ? 'block' : 'none';
    }
    setUIVisible(false);
    window.addEventListener('keydown', function (e) {
      if (e.code === 'KeyP' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        uiVisible = !uiVisible;
        setUIVisible(uiVisible);
      }
    });
  }

  var LOGO_STEP = 4; // world units per offset nudge

  function buildLogoSection(body) {
    body.appendChild(el('div',
      'margin-top:10px;font-weight:700;letter-spacing:1px;font-size:11px;color:#8ff;',
      '로고 (물고기가 사이로 · 여러 개 가능)'));

    var logoRow = el('div', 'display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;');
    var lbtns = {};
    var logoReadout = el('div', 'margin-top:5px;font-size:10px;color:#8ff;');

    function updateLogoReadout() {
      var s = g_logo.selected();
      var o = g_logo.offsetOf(s);
      logoReadout.textContent = '편집: ' + s +
        '  (' + Math.round(o[0]) + ', ' + Math.round(o[1]) + ', ' + Math.round(o[2]) + ')' +
        '  · 크기 ' + Math.round(g_logo.getSize());
    }
    function refreshLogo() {
      g_logo.names().forEach(function (nm) {
        var on = g_logo.isOn(nm), sel = g_logo.isSelected(nm);
        var b = lbtns[nm];
        b.style.background = on ? '#4d61f0' : 'rgba(255,255,255,0.14)';
        b.style.outline = (on && sel) ? '2px solid #8ff' : 'none';
      });
      updateLogoReadout();
    }

    g_logo.names().forEach(function (nm) {
      var b = el('button',
        'padding:4px 8px;border-radius:6px;border:0;cursor:pointer;font-size:10px;color:#fff;', nm);
      b.addEventListener('click', function () { g_logo.click(nm); refreshLogo(); });
      lbtns[nm] = b;
      logoRow.appendChild(b);
    });
    var allBtn = el('button',
      'padding:4px 8px;border-radius:6px;border:0;cursor:pointer;font-size:10px;' +
      'background:rgba(255,255,255,0.14);color:#fff;', '전체');
    allBtn.addEventListener('click', function () { g_logo.showAll(); refreshLogo(); });
    var offBtn = el('button',
      'padding:4px 8px;border-radius:6px;border:0;cursor:pointer;font-size:10px;' +
      'background:rgba(255,255,255,0.14);color:#fff;', '끄기');
    offBtn.addEventListener('click', function () { g_logo.hideAll(); refreshLogo(); });
    logoRow.appendChild(allBtn);
    logoRow.appendChild(offBtn);
    body.appendChild(logoRow);

    // Offset pad — moves the selected logo. ▲▼ = up/down, ◀▶ = left/right,
    // 뒤/앞 = depth (world z), ○ = reset to default.
    body.appendChild(el('div', 'margin-top:8px;font-size:10px;color:#cfe;', '로고 위치 오프셋'));
    var pad = el('div',
      'display:grid;grid-template-columns:repeat(3,34px);grid-template-rows:repeat(3,26px);' +
      'gap:4px;margin-top:6px;justify-content:start;');
    var bc = 'padding:0;border-radius:6px;border:0;cursor:pointer;font-size:13px;' +
      'background:rgba(255,255,255,0.14);color:#fff;';
    var mid = 'padding:0;border-radius:6px;border:0;cursor:pointer;font-size:12px;' +
      'background:#1d6f8b;color:#fff;';
    var blank = 'visibility:hidden;';
    function ln(dx, dy, dz) { return function () { g_logo.nudge(dx, dy, dz); updateLogoReadout(); }; }

    pad.appendChild(el('span', blank));
    pad.appendChild(holdButton('▲', bc, ln(0, LOGO_STEP, 0)));
    pad.appendChild(el('span', blank));
    pad.appendChild(holdButton('◀', bc, ln(-LOGO_STEP, 0, 0)));
    pad.appendChild(holdButton('○', mid, function () { g_logo.resetSelected(); updateLogoReadout(); }));
    pad.appendChild(holdButton('▶', bc, ln(LOGO_STEP, 0, 0)));
    pad.appendChild(el('span', blank));
    pad.appendChild(holdButton('▼', bc, ln(0, -LOGO_STEP, 0)));
    pad.appendChild(el('span', blank));
    body.appendChild(pad);

    var depthRow = el('div', 'display:flex;gap:4px;margin-top:4px;');
    depthRow.appendChild(holdButton('뒤로', bc + 'flex:1;font-size:10px;padding:3px 0;', ln(0, 0, LOGO_STEP)));   // farther
    depthRow.appendChild(holdButton('앞으로', bc + 'flex:1;font-size:10px;padding:3px 0;', ln(0, 0, -LOGO_STEP))); // closer
    body.appendChild(depthRow);

    // Logo size (global half-width, shared by all logos).
    var sizeRow = el('div', 'display:flex;align-items:center;gap:6px;margin-top:6px;font-size:10px;color:#cfe;');
    sizeRow.appendChild(el('span', 'min-width:26px;', '크기'));
    sizeRow.appendChild(holdButton('−', bc + 'flex:1;font-size:15px;padding:2px 0;',
      function () { g_logo.nudgeSize(-3); updateLogoReadout(); }));
    sizeRow.appendChild(holdButton('+', bc + 'flex:1;font-size:15px;padding:2px 0;',
      function () { g_logo.nudgeSize(3); updateLogoReadout(); }));
    body.appendChild(sizeRow);

    body.appendChild(logoReadout);
    refreshLogo();
  }

  // --- settings export ------------------------------------------------------
  function snapshotSettings() {
    var trimDeg = {
      pitch: Math.round(window.g_viewTrim.pitch * 180 / Math.PI),
      yaw: Math.round(window.g_viewTrim.yaw * 180 / Math.PI)
    };
    return {
      fx: {
        toon:  { on: st.toon.on, levels: st.toon.levels },
        edge:  { on: st.edge.on, strength: st.edge.strength },
        pixel: { on: st.pixel.on, size: st.pixel.size },
        grade: {
          on: st.grade.on, brightness: st.grade.brightness, contrast: st.grade.contrast,
          saturation: st.grade.saturation, tint: rgbToHex(st.grade.tint)
        }
      },
      view: (typeof g_viewSettingsIndex !== 'undefined') ? g_viewSettingsIndex : 0,
      trim: trimDeg,
      logo: (typeof g_logo !== 'undefined' && g_logo.exportState) ? g_logo.exportState() : null
    };
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text)['catch'](function () { fallbackCopy(text); });
    } else {
      fallbackCopy(text);
    }
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
  }

  function buildSettingsExport(body) {
    var btn = el('button',
      'margin-top:12px;width:100%;padding:8px;border-radius:7px;border:0;cursor:pointer;' +
      'background:#2a7d46;color:#fff;font-size:11px;font-weight:700;', '⧉ 설정 JSON 복사');
    btn.addEventListener('click', function () {
      var text = JSON.stringify(snapshotSettings(), null, 2);
      copyText(text);
      console.log('[aquarium settings]\n' + text);
      btn.textContent = '복사됨!';
      setTimeout(function () { btn.textContent = '⧉ 설정 JSON 복사'; }, 1200);
    });
    body.appendChild(btn);
  }

  window.g_postfx = P;

  // Build the panel + apply URL state once the aquarium has finished its own
  // DOMContentLoaded setup (window 'load' fires after it).
  if (document.readyState === 'complete') {
    initDom();
  } else {
    window.addEventListener('load', initDom);
  }
})();
