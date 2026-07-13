// ===========================================================================
// logo.js  —  submerged brand-logo planes the fish swim through.
//
// Draws billboarded, camera-facing textured quads inside the tank, in the same
// framebuffer + depth buffer as the scene. Depth- and alpha-tested, so fish in
// front occlude a logo and fish behind show through the gaps between letters.
//
// Multiple logos can be shown at once, each with its own position offset. One
// logo is "selected" for editing via the offset pad (postfx.js). Wordmarks are
// rendered from text (swap in real brand art by pointing a logo's `src` at an
// image URL).
//
// Exposes window.g_logo: enabled(), names(), isOn(name), isSelected(name),
// selected(), offsetOf(name), click(name), show(name), hideAll(), showAll(),
// nudge(dx,dy,dz), resetSelected(), draw(gl, viewProjection, eyePosition).
// ===========================================================================
(function () {
  'use strict';

  var DEFAULT_OFF = {
    'a-plan':  [0,  46, -40],
    'a-media': [0,   0, 0],
    'a-lab':   [0, -26, 0]
  };

  var LOGOS = {
    'a-plan':  { text: 'a-plan',  color: '#ffffff', src: 'logos/aplan_w.png', on: true,  off: DEFAULT_OFF['a-plan'].slice() },
    'a-media': { text: 'a-media', color: '#4d61f0', src: null, on: false, off: DEFAULT_OFF['a-media'].slice() },
    'a-lab':   { text: 'a-lab',   color: '#a9a6e3', src: null, on: false, off: DEFAULT_OFF['a-lab'].slice() }
  };
  var ORDER = ['a-plan', 'a-media', 'a-lab'];
  var selected = 'a-plan';

  // Base placement in tank world space (fish density is high here). Each logo's
  // own `off` is added to this.
  var LOGO_POS = [0, 25, 0];
  var LOGO_HALF_WIDTH = 46;   // world units, half of the quad's width
  var ALPHA_CUTOFF = 0.5;

  var VERT = [
    'attribute vec2 a_pos;',
    'attribute vec2 a_uv;',
    'uniform mat4 u_vp;',
    'uniform mat4 u_world;',
    'varying vec2 v_uv;',
    'void main() {',
    '  v_uv = a_uv;',
    '  gl_Position = u_vp * u_world * vec4(a_pos, 0.0, 1.0);',
    '}'
  ].join('\n');

  var FRAG = [
    'precision mediump float;',
    'varying vec2 v_uv;',
    'uniform sampler2D u_tex;',
    'uniform float u_cutoff;',
    'void main() {',
    '  vec4 c = texture2D(u_tex, v_uv);',
    '  if (c.a < u_cutoff) discard;',
    '  gl_FragColor = vec4(c.rgb, 1.0);',
    '}'
  ].join('\n');

  var prog = null, loc = {}, posBuf = null, uvBuf = null, glReady = false;
  var texCache = {};

  function compile(gl, type, src) {
    var s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error('logo shader: ' + gl.getShaderInfoLog(s));
    }
    return s;
  }

  function initGl(gl) {
    var p = gl.createProgram();
    gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error('logo link: ' + gl.getProgramInfoLog(p));
    }
    prog = p;
    loc.a_pos = gl.getAttribLocation(p, 'a_pos');
    loc.a_uv = gl.getAttribLocation(p, 'a_uv');
    loc.u_vp = gl.getUniformLocation(p, 'u_vp');
    loc.u_world = gl.getUniformLocation(p, 'u_world');
    loc.u_tex = gl.getUniformLocation(p, 'u_tex');
    loc.u_cutoff = gl.getUniformLocation(p, 'u_cutoff');

    posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1
    ]), gl.STATIC_DRAW);
    uvBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
    // uv (with UNPACK_FLIP_Y) so the wordmark reads upright and un-mirrored.
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1
    ]), gl.STATIC_DRAW);

    glReady = true;
  }

  function makeTextTexture(gl, def) {
    var pad = 40;
    var fontPx = 220;
    var probe = document.createElement('canvas').getContext('2d');
    probe.font = '900 ' + fontPx + 'px Helvetica, Arial, sans-serif';
    var tw = Math.ceil(probe.measureText(def.text).width);
    var W = tw + pad * 2;
    var H = fontPx + pad * 2;
    var cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    var ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    ctx.font = '900 ' + fontPx + 'px Helvetica, Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = def.color;
    ctx.fillText(def.text, W / 2, H / 2);

    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return { tex: tex, aspect: W / H };
  }

  // Loads a logo image (transparent PNG/SVG) into `entry` asynchronously.
  function loadImageTexture(gl, entry, src) {
    var img = new Image();
    img.onload = function () {
      var tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.bindTexture(gl.TEXTURE_2D, null);
      entry.tex = tex;
      entry.aspect = img.width / img.height;
      entry.ready = true;
    };
    img.onerror = function () { entry.error = true; };
    img.src = src;
  }

  // Returns a ready { tex, aspect } entry, or null while an image is still
  // loading (the draw loop skips that logo until it arrives).
  function getTexture(gl, name) {
    var entry = texCache[name];
    if (entry) return entry.ready ? entry : null;
    entry = { ready: false, tex: null, aspect: 1 };
    texCache[name] = entry;
    var def = LOGOS[name];
    if (def.src) {
      loadImageTexture(gl, entry, def.src);
    } else {
      var t = makeTextTexture(gl, def);
      entry.tex = t.tex; entry.aspect = t.aspect; entry.ready = true;
    }
    return entry.ready ? entry : null;
  }

  // Column-major billboard world matrix facing the camera at `pos`.
  function billboardWorld(eye, pos, halfW, halfH) {
    var tx = eye[0] - pos[0], ty = eye[1] - pos[1], tz = eye[2] - pos[2];
    var tl = Math.sqrt(tx * tx + ty * ty + tz * tz) || 1;
    tx /= tl; ty /= tl; tz /= tl;                 // toCam (forward / normal)
    var rx = tz, ry = 0, rz = -tx;                // right = worldUp x toCam
    var rl = Math.sqrt(rx * rx + rz * rz) || 1;
    rx /= rl; rz /= rl;
    var ux = ty * rz - tz * ry;                   // up = toCam x right
    var uy = tz * rx - tx * rz;
    var uz = tx * ry - ty * rx;
    return new Float32Array([
      rx * halfW, ry * halfW, rz * halfW, 0,
      ux * halfH, uy * halfH, uz * halfH, 0,
      tx, ty, tz, 0,
      pos[0], pos[1], pos[2], 1
    ]);
  }

  var L = {};

  L.names = function () { return ORDER.slice(); };
  L.isOn = function (name) { return !!(LOGOS[name] && LOGOS[name].on); };
  L.isSelected = function (name) { return selected === name; };
  L.selected = function () { return selected; };
  L.offsetOf = function (name) { return LOGOS[name] ? LOGOS[name].off.slice() : [0, 0, 0]; };

  L.enabled = function () {
    for (var i = 0; i < ORDER.length; i++) if (LOGOS[ORDER[i]].on) return true;
    return false;
  };

  // Smart button behaviour: off -> on + select; on-but-not-selected -> select;
  // on-and-selected -> off.
  L.click = function (name) {
    if (!LOGOS[name]) return;
    if (!LOGOS[name].on) { LOGOS[name].on = true; selected = name; }
    else if (selected !== name) { selected = name; }
    else { LOGOS[name].on = false; }
  };

  L.show = function (name) { if (LOGOS[name]) { LOGOS[name].on = true; selected = name; } };
  L.hideAll = function () { for (var i = 0; i < ORDER.length; i++) LOGOS[ORDER[i]].on = false; };
  L.showAll = function () { for (var i = 0; i < ORDER.length; i++) LOGOS[ORDER[i]].on = true; };

  L.nudge = function (dx, dy, dz) {
    var o = LOGOS[selected].off;
    o[0] += dx; o[1] += dy; o[2] += dz;
  };
  L.resetSelected = function () { LOGOS[selected].off = DEFAULT_OFF[selected].slice(); };

  L.exportState = function () {
    var out = {};
    for (var i = 0; i < ORDER.length; i++) {
      var n = ORDER[i];
      out[n] = { on: LOGOS[n].on, off: LOGOS[n].off.slice() };
    }
    return { base: LOGO_POS.slice(), halfWidth: LOGO_HALF_WIDTH, selected: selected, items: out };
  };

  L.draw = function (gl, viewProjection, eyePosition) {
    if (!L.enabled()) return;
    if (!glReady) initGl(gl);

    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.colorMask(true, true, true, true); // render() leaves this at (F,F,F,T)

    gl.useProgram(prog);
    var maxA = gl.getParameter(gl.MAX_VERTEX_ATTRIBS);
    for (var i = 0; i < maxA; i++) gl.disableVertexAttribArray(i);

    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.enableVertexAttribArray(loc.a_pos);
    gl.vertexAttribPointer(loc.a_pos, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
    gl.enableVertexAttribArray(loc.a_uv);
    gl.vertexAttribPointer(loc.a_uv, 2, gl.FLOAT, false, 0, 0);

    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(loc.u_tex, 0);
    gl.uniform1f(loc.u_cutoff, ALPHA_CUTOFF);
    gl.uniformMatrix4fv(loc.u_vp, false, viewProjection);

    for (var k = 0; k < ORDER.length; k++) {
      var name = ORDER[k];
      if (!LOGOS[name].on) continue;
      var t = getTexture(gl, name);
      if (!t) continue; // image still loading
      var off = LOGOS[name].off;
      // off[0],off[1] = world x/y offset. off[2] = depth ALONG the camera->logo
      // ray (not world z): moving here changes distance to camera, not facing,
      // so the billboard slides nearer/farther without rotating.
      var bx = LOGO_POS[0] + off[0], by = LOGO_POS[1] + off[1], bz = LOGO_POS[2];
      var rxp = bx - eyePosition[0], ryp = by - eyePosition[1], rzp = bz - eyePosition[2];
      var rlen = Math.sqrt(rxp * rxp + ryp * ryp + rzp * rzp) || 1;
      var depth = off[2];
      if (rlen + depth < 5) depth = 5 - rlen; // keep in front of the camera
      var pos = [
        bx + (rxp / rlen) * depth,
        by + (ryp / rlen) * depth,
        bz + (rzp / rlen) * depth
      ];
      gl.bindTexture(gl.TEXTURE_2D, t.tex);
      gl.uniformMatrix4fv(loc.u_world, false,
        billboardWorld(eyePosition, pos, LOGO_HALF_WIDTH, LOGO_HALF_WIDTH / t.aspect));
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    gl.disableVertexAttribArray(loc.a_pos);
    gl.disableVertexAttribArray(loc.a_uv);
  };

  // size (global half-width, shared by all logos)
  L.getSize = function () { return LOGO_HALF_WIDTH; };
  L.setSize = function (v) { LOGO_HALF_WIDTH = Math.max(8, Math.min(140, v)); };
  L.nudgeSize = function (d) { L.setSize(LOGO_HALF_WIDTH + d); };

  // runtime tuners
  L._setBasePos = function (x, y, z) { LOGO_POS = [x, y, z]; };

  window.g_logo = L;
})();
