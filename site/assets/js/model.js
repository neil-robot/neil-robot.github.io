/* Neil Robot site: the 3D model in "Build one".

   Draws media/neil-model.glb, the shell that scripts/glb_to_shell.py makes from the Studio model, with
   plain WebGL: no dependencies. The still render under it shows until the model is ready, and
   stays for visitors without WebGL, or who save data. The model turns slowly while it is on
   screen, unless the visitor asks for reduced motion; dragging and the arrow keys turn it by hand. */
(function () {
  "use strict";

  var slot = document.querySelector(".model[data-model]");
  if (!slot || !window.fetch || !window.TextDecoder || !("IntersectionObserver" in window)) return;
  if (navigator.connection && navigator.connection.saveData) return;

  var DEG = Math.PI / 180;
  var START_YAW = -60 * DEG;      // seen from the front right, like the render
  var START_PITCH = 35 * DEG;
  var PITCH_MIN = 4 * DEG;
  var PITCH_MAX = 80 * DEG;
  var FOV = 28 * DEG;
  var TURN_MS = 40000;            // one slow turn
  var SHADOW_SIZE = 256;

  var reduceMotion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  function motionAllowed() { return !(reduceMotion && reduceMotion.matches); }

  /* --------------------------------------------------------------- matrices */
  // 4x4 matrices are column-major Float32Arrays, as in glTF and WebGL.

  function identity() { return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]); }

  function multiply(a, b) {
    var out = new Float32Array(16);
    for (var col = 0; col < 4; col++) {
      for (var row = 0; row < 4; row++) {
        out[col * 4 + row] = a[row] * b[col * 4] + a[4 + row] * b[col * 4 + 1] +
          a[8 + row] * b[col * 4 + 2] + a[12 + row] * b[col * 4 + 3];
      }
    }
    return out;
  }

  function fromTrs(node) {
    var t = node.translation || [0, 0, 0], r = node.rotation || [0, 0, 0, 1], s = node.scale || [1, 1, 1];
    var x = r[0], y = r[1], z = r[2], w = r[3];
    return new Float32Array([
      (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
      2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
      2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
      t[0], t[1], t[2], 1
    ]);
  }

  // The inverse transpose of the upper 3x3, which turns normals, and the sign of its determinant.
  function normalMatrix(m) {
    var a = m[0], b = m[1], c = m[2], d = m[4], e = m[5], f = m[6], g = m[8], h = m[9], i = m[10];
    var c00 = e * i - h * f, c01 = h * c - b * i, c02 = b * f - e * c;
    var c10 = g * f - d * i, c11 = a * i - g * c, c12 = d * c - a * f;
    var c20 = d * h - g * e, c21 = g * b - a * h, c22 = a * e - d * b;
    var det = a * c00 + d * c01 + g * c02;
    var k = det ? 1 / det : 0;
    return { matrix: new Float32Array([c00 * k, c10 * k, c20 * k, c01 * k, c11 * k, c21 * k, c02 * k, c12 * k, c22 * k]), mirrored: det < 0 };
  }

  function perspective(fovy, aspect, near, far) {
    var f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
  }

  function sub(p, q) { return [p[0] - q[0], p[1] - q[1], p[2] - q[2]]; }
  function dot(p, q) { return p[0] * q[0] + p[1] * q[1] + p[2] * q[2]; }
  function cross(p, q) { return [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]]; }
  function unit(p) { var l = Math.sqrt(dot(p, p)) || 1; return [p[0] / l, p[1] / l, p[2] / l]; }
  function combine(x, y, z, a, b, c) { return unit([x[0] * a + y[0] * b + z[0] * c, x[1] * a + y[1] * b + z[1] * c, x[2] * a + y[2] * b + z[2] * c]); }

  /* ------------------------------------------------------------------- glTF */

  function parseGlb(buffer) {
    var view = new DataView(buffer);
    if (buffer.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2) {
      throw new Error("not a glTF 2.0 binary");
    }
    var json = null, bin = null;
    for (var offset = 12; offset + 8 <= buffer.byteLength;) {
      var length = view.getUint32(offset, true), type = view.getUint32(offset + 4, true);
      if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, offset + 8, length)));
      else if (type === 0x004e4942) bin = new Uint8Array(buffer, offset + 8, length);
      offset += 8 + length;
    }
    if (!json || !bin) throw new Error("the .glb lacks its JSON or its binary chunk");
    return { json: json, bin: bin };
  }

  var COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
  var TYPED = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };

  // Calls visit(x, y, z) for every value of a VEC3 accessor, as the shader would read it.
  function eachVec3(gltf, index, visit) {
    var acc = gltf.json.accessors[index], view = gltf.json.bufferViews[acc.bufferView];
    var Typed = TYPED[acc.componentType], size = Typed.BYTES_PER_ELEMENT;
    var stride = (view.byteStride || size * 3) / size;
    var start = gltf.bin.byteOffset + (view.byteOffset || 0) + (acc.byteOffset || 0);
    var data = new Typed(gltf.bin.buffer, start, (acc.count - 1) * stride + 3);
    var scale = !acc.normalized ? 1 : { 5120: 1 / 127, 5121: 1 / 255, 5122: 1 / 32767, 5123: 1 / 65535 }[acc.componentType];
    for (var i = 0, o = 0; i < acc.count; i++, o += stride) visit(data[o] * scale, data[o + 1] * scale, data[o + 2] * scale);
  }

  // Everything to draw: one entry per primitive of each node, with its world matrix and material.
  function readScene(gltf) {
    var json = gltf.json, draws = [];
    var low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];

    function visit(index, parent) {
      var node = json.nodes[index];
      var world = multiply(parent, node.matrix ? new Float32Array(node.matrix) : fromTrs(node));
      if (node.mesh !== undefined) {
        var normals = normalMatrix(world);
        json.meshes[node.mesh].primitives.forEach(function (prim) {
          if ((prim.mode !== undefined && prim.mode !== 4) || prim.indices === undefined || prim.attributes.NORMAL === undefined) return;
          var material = (json.materials || [])[prim.material] || {};
          var pbr = material.pbrMetallicRoughness || {};
          var base = pbr.baseColorFactor || [1, 1, 1, 1];
          draws.push({
            world: world, normals: normals.matrix, mirrored: normals.mirrored,
            position: prim.attributes.POSITION, normal: prim.attributes.NORMAL, indices: prim.indices,
            color: new Float32Array(base.slice(0, 3)),
            roughness: pbr.roughnessFactor === undefined ? 1 : pbr.roughnessFactor,
            metallic: pbr.metallicFactor === undefined ? 1 : pbr.metallicFactor,
            doubleSided: !!material.doubleSided
          });
          eachVec3(gltf, prim.attributes.POSITION, function (x, y, z) {
            var p = [
              world[0] * x + world[4] * y + world[8] * z + world[12],
              world[1] * x + world[5] * y + world[9] * z + world[13],
              world[2] * x + world[6] * y + world[10] * z + world[14]
            ];
            for (var k = 0; k < 3; k++) {
              if (p[k] < low[k]) low[k] = p[k];
              if (p[k] > high[k]) high[k] = p[k];
            }
          });
        });
      }
      (node.children || []).forEach(function (child) { visit(child, world); });
    }

    json.scenes[json.scene || 0].nodes.forEach(function (index) { visit(index, identity()); });
    if (!draws.length) throw new Error("the .glb draws nothing");

    // Group the draws that share buffers, so that each set of buffers is bound once a frame.
    draws.sort(function (a, b) { return a.position - b.position || a.indices - b.indices; });

    // The model's outline, for framing it: in each band of height and each 5 degrees around the
    // vertical axis, the vertex furthest from that axis.
    var centre = [(low[0] + high[0]) / 2, (low[1] + high[1]) / 2, (low[2] + high[2]) / 2];
    var BANDS = 16, SECTORS = 72, furthest = new Float32Array(BANDS * SECTORS).fill(-1);
    var outline = new Float32Array(BANDS * SECTORS * 3), radius = 0;
    draws.forEach(function (d) {
      var w = d.world;
      eachVec3(gltf, d.position, function (x, y, z) {
        var dx = w[0] * x + w[4] * y + w[8] * z + w[12] - centre[0];
        var dy = w[1] * x + w[5] * y + w[9] * z + w[13] - centre[1];
        var dz = w[2] * x + w[6] * y + w[10] * z + w[14] - centre[2];
        var band = Math.min(BANDS - 1, Math.max(0, Math.floor((dy / (high[1] - low[1] || 1) + 0.5) * BANDS)));
        var sector = Math.floor((Math.atan2(dz, dx) / Math.PI + 1) / 2 * SECTORS) % SECTORS;
        var cell = band * SECTORS + sector, r = dx * dx + dz * dz;
        if (r > furthest[cell]) {
          furthest[cell] = r;
          outline[cell * 3] = dx;
          outline[cell * 3 + 1] = dy;
          outline[cell * 3 + 2] = dz;
        }
        if (r + dy * dy > radius) radius = r + dy * dy;
      });
    });
    var points = [];
    for (var cell = 0; cell < furthest.length; cell++) {
      if (furthest[cell] >= 0) points.push(outline[cell * 3], outline[cell * 3 + 1], outline[cell * 3 + 2]);
    }
    return { draws: draws, low: low, high: high, centre: centre, radius: Math.sqrt(radius), outline: points };
  }

  // How far the camera must be, at this pitch, for the model to fit the frame at every yaw.
  function fitDistance(outline, pitch, aspect) {
    var ty = Math.tan(FOV / 2), tx = ty * aspect, sp = Math.sin(pitch), cp = Math.cos(pitch), need = 0;
    for (var k = 0; k < 72; k++) {
      var sy = Math.sin(k * Math.PI / 36), cy = Math.cos(k * Math.PI / 36);
      for (var i = 0; i < outline.length; i += 3) {
        var x = outline[i], y = outline[i + 1], z = outline[i + 2];
        var toward = x * sy + z * cy, across = x * cy - z * sy;
        var d = cp * toward + sp * y + Math.max(Math.abs(cp * y - sp * toward) / ty, Math.abs(across) / tx);
        if (d > need) need = d;
      }
    }
    return need;
  }

  /* ---------------------------------------------------------------- shaders */

  var MODEL_VS = [
    "attribute vec3 position;",
    "attribute vec3 normal;",
    "uniform mat4 viewProjection;",
    "uniform mat4 model;",
    "uniform mat3 normalMatrix;",
    "varying vec3 vNormal;",
    "varying vec3 vWorld;",
    "void main() {",
    "  vec4 world = model * vec4(position, 1.0);",
    "  vWorld = world.xyz;",
    "  vNormal = normalMatrix * normal;",
    "  gl_Position = viewProjection * world;",
    "}"
  ].join("\n");

  // Glossy plastic in a small studio, whose lights move with the camera: a sky-and-floor ambient,
  // a warm key light with a sharp highlight, a cool fill, and a rim light from above and behind
  // that brightens the edges. Above and behind hangs a softbox too, which top surfaces reflect.
  // The colours get a little more saturation and contrast around Khronos PBR Neutral tone mapping.
  var MODEL_FS = [
    "#ifdef GL_FRAGMENT_PRECISION_HIGH",
    "precision highp float;",
    "#else",
    "precision mediump float;",
    "#endif",
    "varying vec3 vNormal;",
    "varying vec3 vWorld;",
    "uniform vec3 color;",
    "uniform float roughness;",
    "uniform float metallic;",
    "uniform vec3 eye;",
    "uniform vec3 keyLight;",
    "uniform vec3 fillLight;",
    "uniform vec3 rimLight;",
    "uniform vec3 softbox;",
    "const vec3 SKY = vec3(0.40, 0.43, 0.48);",
    "const vec3 FLOOR = vec3(0.12, 0.11, 0.10);",
    "const vec3 KEY = vec3(0.92, 0.88, 0.80);",
    "const vec3 FILL = vec3(0.16, 0.19, 0.24);",
    "const vec3 RIM = vec3(0.80, 0.85, 0.95);",
    "const float SATURATION = 1.12;",
    "vec3 neutral(vec3 c) {",
    "  float x = min(c.r, min(c.g, c.b));",
    "  c -= x < 0.08 ? x - 6.25 * x * x : 0.04;",
    "  float peak = max(c.r, max(c.g, c.b));",
    "  if (peak < 0.76) return c;",
    "  float top = 1.0 - 0.0576 / (peak - 0.52);",
    "  c *= top / peak;",
    "  return mix(c, vec3(top), 1.0 - 1.0 / (0.15 * (peak - top) + 1.0));",
    "}",
    "float highlight(vec3 n, vec3 v, vec3 l, float shininess) {",
    "  return pow(max(dot(n, normalize(l + v)), 0.0), shininess) * (shininess + 8.0) / 25.0 * max(dot(n, l), 0.0);",
    "}",
    "void main() {",
    "  vec3 n = normalize(vNormal);",
    "  if (!gl_FrontFacing) n = -n;",
    "  vec3 v = normalize(eye - vWorld);",
    "  float nv = max(dot(n, v), 0.0);",
    "  vec3 base = max(mix(vec3(dot(color, vec3(0.2126, 0.7152, 0.0722))), color, SATURATION), 0.0);",
    "  float rim = max(dot(n, rimLight), 0.0);",
    "  vec3 light = mix(FLOOR, SKY, 0.5 + 0.5 * n.y) + max(dot(n, keyLight), 0.0) * KEY",
    "    + max(dot(n, fillLight), 0.0) * FILL + rim * RIM * 0.4;",
    "  vec3 f0 = mix(vec3(0.04), base, metallic);",
    "  vec3 fresnel = f0 + (1.0 - f0) * pow(1.0 - nv, 5.0);",
    "  float a = max(roughness * roughness, 0.02);",
    "  float shininess = 2.0 / (a * a) - 2.0;",
    "  vec3 shine = KEY * (highlight(n, v, keyLight, shininess) + 0.35 * highlight(n, v, keyLight, shininess * 0.15))",
    "    + RIM * 0.6 * highlight(n, v, rimLight, shininess);",
    "  vec3 r = reflect(-v, n);",
    "  vec3 room = mix(FLOOR, SKY * 1.6, smoothstep(-0.25, 0.45, r.y)) + RIM * 5.0 * smoothstep(0.82, 0.95, dot(r, softbox));",
    "  vec3 c = base * (1.0 - metallic) * light + fresnel * (room * (1.0 - roughness) + shine)",
    "    + RIM * 0.5 * rim * pow(1.0 - nv, 3.0);",
    "  c = clamp(neutral(c), 0.0, 1.0);",
    "  c = mix(c, c * c * (3.0 - 2.0 * c), 0.2);",
    "  gl_FragColor = vec4(mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)), 1.0);",
    "}"
  ].join("\n");

  // The shadow: the model seen from below, darker where it is closer to the floor, then blurred.
  var HEIGHT_VS = [
    "attribute vec3 position;",
    "uniform mat4 model;",
    "uniform mat4 floorProjection;",
    "varying float vHeight;",
    "void main() {",
    "  vec4 world = model * vec4(position, 1.0);",
    "  vHeight = world.y;",
    "  gl_Position = floorProjection * world;",
    "}"
  ].join("\n");

  var HEIGHT_FS = [
    "precision mediump float;",
    "uniform float height;",
    "varying float vHeight;",
    "void main() { gl_FragColor = vec4(mix(1.0, 0.3, clamp(vHeight / height, 0.0, 1.0))); }"
  ].join("\n");

  var QUAD_VS = [
    "attribute vec2 corner;",
    "varying vec2 uv;",
    "void main() { uv = corner * 0.5 + 0.5; gl_Position = vec4(corner, 0.0, 1.0); }"
  ].join("\n");

  var BLUR_FS = [
    "precision mediump float;",
    "uniform sampler2D source;",
    "uniform vec2 direction;",
    "varying vec2 uv;",
    "void main() {",
    "  float s = texture2D(source, uv).r * 0.2270270;",
    "  s += (texture2D(source, uv + direction * 1.3846154).r + texture2D(source, uv - direction * 1.3846154).r) * 0.3162162;",
    "  s += (texture2D(source, uv + direction * 3.2307692).r + texture2D(source, uv - direction * 3.2307692).r) * 0.0702703;",
    "  gl_FragColor = vec4(s);",
    "}"
  ].join("\n");

  var FLOOR_VS = [
    "attribute vec2 corner;",
    "uniform mat4 viewProjection;",
    "uniform vec4 area;",
    "varying vec2 uv;",
    "void main() {",
    "  uv = corner * 0.5 + 0.5;",
    "  gl_Position = viewProjection * vec4(area.x + corner.x * area.z, 0.0, area.y + corner.y * area.w, 1.0);",
    "}"
  ].join("\n");

  var FLOOR_FS = [
    "precision mediump float;",
    "uniform sampler2D shadow;",
    "uniform float strength;",
    "varying vec2 uv;",
    "void main() { gl_FragColor = vec4(0.0, 0.0, 0.0, texture2D(shadow, uv).r * strength); }"
  ].join("\n");

  /* ------------------------------------------------------------------ viewer */

  // WebGL on the GPU, or nothing: drawing this many triangles in software would crawl.
  function createContext(canvas) {
    var options = { alpha: true, antialias: true, premultipliedAlpha: true, powerPreference: "low-power", failIfMajorPerformanceCaveat: true };
    try {
      return canvas.getContext("webgl2", options) || canvas.getContext("webgl", options);
    } catch (error) {
      return null;
    }
  }

  function Viewer(gltf, scene, canvas, gl) {
    this.gltf = gltf;
    this.scene = scene;
    this.canvas = canvas;
    this.gl = gl;
    this.yaw = START_YAW;
    this.pitch = START_PITCH;
    var b = scene.high, a = scene.low;
    var half = Math.max(b[0] - a[0], b[2] - a[2]) * 0.8;
    // The floor area under the model that the shadow covers, as centre x, z and half-sizes.
    this.area = new Float32Array([(a[0] + b[0]) / 2, (a[2] + b[2]) / 2, half, half]);
  }

  // Makes the shaders, buffers and shadow; again after the GPU has dropped and restored the context.
  Viewer.prototype.start = function () {
    var gl = this.gl;
    this.bigIndices = !(gl instanceof window.WebGLRenderingContext) || !!gl.getExtension("OES_element_index_uint");
    this.programs = {
      model: this.program(MODEL_VS, MODEL_FS),
      height: this.program(HEIGHT_VS, HEIGHT_FS),
      blur: this.program(QUAD_VS, BLUR_FS),
      floor: this.program(FLOOR_VS, FLOOR_FS)
    };
    this.upload();
    this.bakeShadow();
  };

  Viewer.prototype.program = function (vsSource, fsSource) {
    var gl = this.gl, program = gl.createProgram();
    [[gl.VERTEX_SHADER, vsSource], [gl.FRAGMENT_SHADER, fsSource]].forEach(function (s) {
      var shader = gl.createShader(s[0]);
      gl.shaderSource(shader, s[1]);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
    });
    gl.bindAttribLocation(program, 0, "position");
    gl.bindAttribLocation(program, 0, "corner");
    gl.bindAttribLocation(program, 1, "normal");
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(program));
    var uniforms = {};
    for (var i = 0, n = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i < n; i++) {
      var name = gl.getActiveUniform(program, i).name;
      uniforms[name] = gl.getUniformLocation(program, name);
    }
    return { program: program, u: uniforms };
  };

  // One WebGL buffer per glTF buffer view, and a square for the floor and the blur passes.
  Viewer.prototype.upload = function () {
    var gl = this.gl, gltf = this.gltf, buffers = {};
    this.scene.draws.forEach(function (d) {
      [d.position, d.normal, d.indices].forEach(function (index) {
        var viewIndex = gltf.json.accessors[index].bufferView;
        if (buffers[viewIndex]) return;
        var view = gltf.json.bufferViews[viewIndex];
        var target = index === d.indices ? gl.ELEMENT_ARRAY_BUFFER : gl.ARRAY_BUFFER;
        var buffer = gl.createBuffer();
        gl.bindBuffer(target, buffer);
        gl.bufferData(target, gltf.bin.subarray(view.byteOffset || 0, (view.byteOffset || 0) + view.byteLength), gl.STATIC_DRAW);
        buffers[viewIndex] = buffer;
      });
    });
    this.buffers = buffers;
    this.square = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.square);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  };

  Viewer.prototype.bindAttribute = function (location, accessorIndex) {
    var gl = this.gl, acc = this.gltf.json.accessors[accessorIndex], view = this.gltf.json.bufferViews[acc.bufferView];
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers[acc.bufferView]);
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, COMPONENTS[acc.type], acc.componentType, !!acc.normalized, view.byteStride || 0, acc.byteOffset || 0);
  };

  // Draws every primitive; `each` sets the uniforms that change from one draw to the next.
  Viewer.prototype.drawModel = function (withNormals, each) {
    var gl = this.gl, json = this.gltf.json, last = null;
    if (!withNormals) gl.disableVertexAttribArray(1);
    for (var i = 0; i < this.scene.draws.length; i++) {
      var d = this.scene.draws[i];
      var indices = json.accessors[d.indices];
      if (indices.componentType === 5125 && !this.bigIndices) continue;
      if (!last || last.position !== d.position || last.indices !== d.indices) {
        this.bindAttribute(0, d.position);
        if (withNormals) this.bindAttribute(1, d.normal);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buffers[indices.bufferView]);
      }
      each(d);
      gl.drawElements(gl.TRIANGLES, indices.count, indices.componentType, indices.byteOffset || 0);
      last = d;
    }
  };

  Viewer.prototype.drawSquare = function () {
    var gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.square);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.disableVertexAttribArray(1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  Viewer.prototype.target = function (size, withDepth) {
    var gl = this.gl, texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    var framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    var depth = null;
    if (withDepth) {
      depth = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, size, size);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    }
    return { texture: texture, framebuffer: framebuffer, depth: depth };
  };

  // Bakes the soft shadow under the model once: the model never moves, only the camera does.
  Viewer.prototype.bakeShadow = function () {
    var gl = this.gl, area = this.area, p = this.programs;
    var a = this.target(SHADOW_SIZE, true), b = this.target(SHADOW_SIZE, false);
    var top = this.scene.high[1] || 1;

    gl.bindFramebuffer(gl.FRAMEBUFFER, a.framebuffer);
    gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.useProgram(p.height.program);
    // x and z map to the square; the height maps to the depth, so the lowest surface wins.
    gl.uniformMatrix4fv(p.height.u.floorProjection, false, new Float32Array([
      1 / area[2], 0, 0, 0,
      0, 0, 2 / top, 0,
      0, 1 / area[3], 0, 0,
      -area[0] / area[2], -area[1] / area[3], -1, 1
    ]));
    gl.uniform1f(p.height.u.height, top);
    this.drawModel(false, function (d) { gl.uniformMatrix4fv(p.height.u.model, false, d.world); });

    gl.disable(gl.DEPTH_TEST);
    gl.useProgram(p.blur.program);
    gl.uniform1i(p.blur.u.source, 0);
    gl.activeTexture(gl.TEXTURE0);
    var self = this;
    [2, 4, 6].forEach(function (radius) {
      var step = radius / SHADOW_SIZE;
      [[a, b, [step, 0]], [b, a, [0, step]]].forEach(function (pass) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, pass[1].framebuffer);
        gl.bindTexture(gl.TEXTURE_2D, pass[0].texture);
        gl.uniform2fv(p.blur.u.direction, pass[2]);
        self.drawSquare();
      });
    });

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(a.framebuffer);
    gl.deleteFramebuffer(b.framebuffer);
    gl.deleteRenderbuffer(a.depth);
    gl.deleteTexture(b.texture);
    this.shadow = a.texture;
  };

  Viewer.prototype.resize = function () {
    var ratio = Math.min(window.devicePixelRatio || 1, 2);
    var width = Math.max(1, Math.round(this.canvas.clientWidth * ratio));
    var height = Math.max(1, Math.round(this.canvas.clientHeight * ratio));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
  };

  Viewer.prototype.draw = function () {
    var gl = this.gl, p = this.programs, scene = this.scene;
    var width = this.canvas.width, height = this.canvas.height, aspect = width / height;

    // Far enough that the model fits in the frame however it turns.
    var key = this.pitch.toFixed(4) + " " + aspect.toFixed(3);
    if (this.fitKey !== key) {
      this.fitKey = key;
      this.distance = fitDistance(scene.outline, this.pitch, aspect) * 1.06;
    }
    var distance = this.distance;
    var c = scene.centre, cp = Math.cos(this.pitch);
    var back = [cp * Math.sin(this.yaw), Math.sin(this.pitch), cp * Math.cos(this.yaw)];
    var eye = [c[0] + back[0] * distance, c[1] + back[1] * distance, c[2] + back[2] * distance];
    var right = unit(cross([0, 1, 0], back)), up = cross(back, right);
    var view = new Float32Array([
      right[0], up[0], back[0], 0, right[1], up[1], back[1], 0, right[2], up[2], back[2], 0,
      -dot(right, eye), -dot(up, eye), -dot(back, eye), 1
    ]);
    // The shadow reaches further from the centre than the model does.
    var reach = Math.max(scene.radius, Math.SQRT2 * Math.max(this.area[2], this.area[3]));
    var near = Math.max(distance - reach * 1.1, distance * 0.05);
    var viewProjection = multiply(perspective(FOV, aspect, near, distance + reach * 1.1), view);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // The shadow first, under everything.
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(p.floor.program);
    gl.uniformMatrix4fv(p.floor.u.viewProjection, false, viewProjection);
    gl.uniform4fv(p.floor.u.area, this.area);
    gl.uniform1f(p.floor.u.strength, 0.5);
    gl.uniform1i(p.floor.u.shadow, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.shadow);
    this.drawSquare();

    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.useProgram(p.model.program);
    var u = p.model.u;
    gl.uniformMatrix4fv(u.viewProjection, false, viewProjection);
    gl.uniform3fv(u.eye, eye);
    gl.uniform3fv(u.keyLight, combine(right, up, back, -0.45, 0.75, 0.5));
    gl.uniform3fv(u.fillLight, combine(right, up, back, 0.85, 0.05, 0.5));
    gl.uniform3fv(u.rimLight, combine(right, up, back, 0.35, 0.6, -0.72));
    gl.uniform3fv(u.softbox, combine(right, up, back, 0.0, 0.85, -0.55));
    var culling = null, front = null;
    this.drawModel(true, function (d) {
      gl.uniformMatrix4fv(u.model, false, d.world);
      gl.uniformMatrix3fv(u.normalMatrix, false, d.normals);
      gl.uniform3fv(u.color, d.color);
      gl.uniform1f(u.roughness, d.roughness);
      gl.uniform1f(u.metallic, d.metallic);
      if (culling !== !d.doubleSided) {
        culling = !d.doubleSided;
        if (culling) gl.enable(gl.CULL_FACE); else gl.disable(gl.CULL_FACE);
      }
      if (front !== d.mirrored) {
        front = d.mirrored;
        gl.frontFace(front ? gl.CW : gl.CCW);
      }
    });
  };

  /* ------------------------------------------------------------ the slot */

  function setUp(gltf, canvas, gl) {
    var viewer = new Viewer(gltf, readScene(gltf), canvas, gl);
    var img = slot.querySelector("img");
    var toggle = slot.querySelector(".media__toggle");
    var hint = slot.querySelector(".model__hint");
    var ready = false, visible = true, spinning = motionAllowed(), frameQueued = false, last = 0;
    var drag = null, coast = 0;

    canvas.setAttribute("role", "img");
    canvas.setAttribute("tabindex", "0");
    canvas.setAttribute("aria-label", "Neil's digital model in 3D. Drag it, or press the arrow keys, to turn it.");
    slot.insertBefore(canvas, img ? img.nextSibling : slot.firstChild);
    try {
      viewer.start();
    } catch (error) {
      canvas.remove();
      throw error;
    }

    function frame(now) {
      frameQueued = false;
      if (!ready || !visible) { last = 0; return; }
      var dt = last ? Math.min(now - last, 50) : 0;
      last = now;
      if (spinning && !drag) viewer.yaw -= dt * 2 * Math.PI / TURN_MS;
      if (coast && !drag) {
        viewer.yaw += coast * dt;
        coast *= Math.exp(-dt / 300);
        if (Math.abs(coast) < 0.00002) coast = 0;
      }
      viewer.resize();
      viewer.draw();
      if ((spinning || coast) && !drag) queue(); else last = 0;
    }

    function queue() {
      if (!frameQueued) { frameQueued = true; requestAnimationFrame(frame); }
    }

    function setSpinning(on) {
      spinning = on;
      slot.classList.toggle("is-playing", on);
      if (toggle) toggle.setAttribute("aria-label", on ? "Stop turning" : "Turn the model");
      queue();
    }

    function turnedByHand() {
      slot.classList.add("has-turned");
      if (spinning) setSpinning(false);
    }

    function show() {
      ready = true;
      viewer.resize();
      viewer.draw();
      slot.classList.add("is-3d");
      if (img) img.setAttribute("aria-hidden", "true");
      if (toggle) toggle.hidden = false;
      if (hint) hint.hidden = false;
      setSpinning(spinning);
    }

    canvas.addEventListener("pointerdown", function (event) {
      if (!ready || (event.pointerType === "mouse" && event.button !== 0)) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, t: event.timeStamp, speed: 0 };
      coast = 0;
      canvas.setPointerCapture(event.pointerId);
      slot.classList.add("is-dragging");
    });
    canvas.addEventListener("pointermove", function (event) {
      if (!drag || event.pointerId !== drag.id) return;
      var perPixel = 3 * Math.PI / 2 / Math.max(canvas.clientWidth, 200);  // across the model: three quarters of a turn
      var dx = event.clientX - drag.x, dy = event.clientY - drag.y, dt = Math.max(event.timeStamp - drag.t, 1);
      // A touch that scrolls the page never gets here: the browser takes it over first.
      if (dx || dy) turnedByHand();
      viewer.yaw -= dx * perPixel;
      viewer.pitch = Math.min(PITCH_MAX, Math.max(PITCH_MIN, viewer.pitch + dy * perPixel));
      drag.speed = -dx * perPixel / dt;
      drag.x = event.clientX;
      drag.y = event.clientY;
      drag.t = event.timeStamp;
      queue();
    });
    function release(event) {
      if (!drag || event.pointerId !== drag.id) return;
      // Let go while moving, and the model coasts to a stop.
      if (event.timeStamp - drag.t < 80 && motionAllowed()) coast = drag.speed;
      drag = null;
      slot.classList.remove("is-dragging");
      queue();
    }
    canvas.addEventListener("pointerup", release);
    canvas.addEventListener("pointercancel", release);

    canvas.addEventListener("keydown", function (event) {
      var step = 15 * DEG;
      var turn = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key];
      if (!turn || !ready) return;
      event.preventDefault();
      turnedByHand();
      viewer.yaw += turn[0];
      viewer.pitch = Math.min(PITCH_MAX, Math.max(PITCH_MIN, viewer.pitch + turn[1]));
      queue();
    });

    if (toggle) toggle.addEventListener("click", function () { setSpinning(!spinning); });
    if (reduceMotion && reduceMotion.addEventListener) {
      reduceMotion.addEventListener("change", function () { if (!motionAllowed()) setSpinning(false); });
    }

    new IntersectionObserver(function (entries) {
      visible = entries[entries.length - 1].isIntersecting;
      queue();
    }).observe(slot);
    if ("ResizeObserver" in window) new ResizeObserver(function () { queue(); }).observe(slot);
    else window.addEventListener("resize", queue);

    // If the GPU drops the context, show the render until it comes back.
    canvas.addEventListener("webglcontextlost", function (event) {
      event.preventDefault();
      ready = false;
      slot.classList.remove("is-3d");
      if (img) img.removeAttribute("aria-hidden");
      if (toggle) toggle.hidden = true;
      if (hint) hint.hidden = true;
    });
    canvas.addEventListener("webglcontextrestored", function () {
      try {
        viewer.start();
        show();
      } catch (error) {
        console.warn("3D model:", error);
      }
    });

    show();
  }

  function load() {
    var canvas = document.createElement("canvas");
    var gl = createContext(canvas);
    if (!gl) return;  // no fast WebGL: keep the still render, and don't fetch the model
    fetch(slot.getAttribute("data-model"))
      .then(function (response) {
        if (!response.ok) throw new Error(response.status + " " + response.statusText);
        return response.arrayBuffer();
      })
      .then(function (buffer) { setUp(parseGlb(buffer), canvas, gl); })
      .catch(function (error) {
        slot.classList.remove("is-3d");
        var lose = gl.getExtension("WEBGL_lose_context");
        if (lose) lose.loseContext();  // hand the GPU memory back
        console.warn("3D model: showing the still render instead.", error);
      });
  }

  // Fetch the model only when the visitor comes near it.
  var watcher = new IntersectionObserver(function (entries) {
    if (entries.some(function (entry) { return entry.isIntersecting; })) {
      watcher.disconnect();
      load();
    }
  }, { rootMargin: "400px 0px" });
  watcher.observe(slot);
})();
