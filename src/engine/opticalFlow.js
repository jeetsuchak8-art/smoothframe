// WebGL2 Real-Time Hierarchical Optical Flow Interpolation Engine
// Uses 16-bit packed flow vectors in RGBA8 textures for universal GPU compatibility
// (works reliably on desktop GPUs, Apple Silicon, integrated graphics, and SwiftShader).

const FLOW_MAX = 0.14; // Max displacement between consecutive frames in normalized UV

const QUALITY_PRESETS = {
  fast: {
    baseMaxDim: 128,
    levels: 2,
    coarseRadius: 2,
    refineRadius: 1,
    subpixel: false,
    smoothPasses: 1,
    label: 'Fast'
  },
  balanced: {
    baseMaxDim: 160,
    levels: 3,
    coarseRadius: 3,
    refineRadius: 2,
    subpixel: true,
    smoothPasses: 1,
    label: 'Balanced'
  },
  high: {
    baseMaxDim: 224,
    levels: 3,
    coarseRadius: 3,
    refineRadius: 2,
    subpixel: true,
    smoothPasses: 2,
    label: 'High'
  }
};

const VERT_SRC = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const FLOW_PACK_GLSL = `
const float FLOW_MAX = ${FLOW_MAX.toFixed(4)};

vec4 packFlow(vec2 v) {
  vec2 u = clamp(v / FLOW_MAX * 0.5 + 0.5, 0.0, 1.0);
  vec2 scaled = u * 255.0;
  vec2 hi = floor(scaled);
  vec2 lo = scaled - hi;
  return vec4(hi.x / 255.0, lo.x, hi.y / 255.0, lo.y);
}

vec2 unpackFlow(vec4 p) {
  vec2 u = vec2(p.r + p.g / 255.0, p.b + p.a / 255.0);
  return (u - 0.5) * 2.0 * FLOW_MAX;
}

vec2 sampleFlowBilinear(sampler2D tex, vec2 uv) {
  vec2 size = vec2(textureSize(tex, 0));
  vec2 coord = uv * size - 0.5;
  vec2 base = floor(coord);
  vec2 f = coord - base;
  ivec2 maxIdx = ivec2(size) - ivec2(1);
  ivec2 p00 = clamp(ivec2(base), ivec2(0), maxIdx);
  ivec2 p10 = clamp(p00 + ivec2(1, 0), ivec2(0), maxIdx);
  ivec2 p01 = clamp(p00 + ivec2(0, 1), ivec2(0), maxIdx);
  ivec2 p11 = clamp(p00 + ivec2(1, 1), ivec2(0), maxIdx);

  vec2 v00 = unpackFlow(texelFetch(tex, p00, 0));
  vec2 v10 = unpackFlow(texelFetch(tex, p10, 0));
  vec2 v01 = unpackFlow(texelFetch(tex, p01, 0));
  vec2 v11 = unpackFlow(texelFetch(tex, p11, 0));

  return mix(mix(v00, v10, f.x), mix(v01, v11, f.x), f.y);
}
`;

// 4-tap box downsample preserving RGB + perceived Luma in A
const DOWNSAMPLE_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTex;
uniform vec2 uTexelSize;

void main() {
  vec2 o = uTexelSize * 0.5;
  vec3 c0 = texture(uTex, clamp(vUv + vec2(-o.x, -o.y), 0.0, 1.0)).rgb;
  vec3 c1 = texture(uTex, clamp(vUv + vec2( o.x, -o.y), 0.0, 1.0)).rgb;
  vec3 c2 = texture(uTex, clamp(vUv + vec2(-o.x,  o.y), 0.0, 1.0)).rgb;
  vec3 c3 = texture(uTex, clamp(vUv + vec2( o.x,  o.y), 0.0, 1.0)).rgb;
  vec3 rgb = (c0 + c1 + c2 + c3) * 0.25;
  float luma = dot(rgb, vec3(0.299, 0.587, 0.114));
  fragColor = vec4(rgb, luma);
}
`;

// Compact 16x9 block-averaged absolute difference for scene-cut & duplicate frame detection
const DIFF_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uPrev;
uniform sampler2D uCurr;
uniform vec2 uGridSize;

void main() {
  vec2 cellSize = 1.0 / uGridSize;
  vec2 base = vUv - cellSize * 0.5;
  float acc = 0.0;
  for (int y = 0; y < 4; y++) {
    for (int x = 0; x < 4; x++) {
      vec2 p = clamp(base + (vec2(float(x), float(y)) + 0.5) * (cellSize * 0.25), 0.0, 1.0);
      vec3 d = abs(texture(uPrev, p).rgb - texture(uCurr, p).rgb);
      acc += dot(d, vec3(0.333333));
    }
  }
  float mad = acc / 16.0;
  fragColor = vec4(mad, mad, mad, 1.0);
}
`;

// Hierarchical symmetric midpoint block-matching optical flow pass
const BLOCK_MATCH_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uPrev;
uniform sampler2D uCurr;
uniform sampler2D uCoarseFlow;
uniform vec2 uTexelSize;
uniform vec2 uCoarseTexelSize;
uniform int uHasCoarse;
uniform int uRadius;
uniform int uSubpixel;

${FLOW_PACK_GLSL}

float patchCost(vec2 uv, vec2 halfVec) {
  float cost = 0.0;
  vec2 p0 = uv - halfVec;
  vec2 p1 = uv + halfVec;

  // Mild out-of-bounds penalty keeps vectors anchored cleanly near viewport borders
  float oob = 0.0;
  if (p0.x < 0.0 || p0.x > 1.0 || p0.y < 0.0 || p0.y > 1.0) oob += 0.35;
  if (p1.x < 0.0 || p1.x > 1.0 || p1.y < 0.0 || p1.y > 1.0) oob += 0.35;

  // 3x3 weighted patch matching using RGB + Luma (catches isoluminant color edges)
  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      vec2 off = vec2(float(dx), float(dy)) * uTexelSize;
      vec4 a = texture(uPrev, clamp(p0 + off, 0.0, 1.0));
      vec4 b = texture(uCurr, clamp(p1 + off, 0.0, 1.0));
      float w = (dx == 0 && dy == 0) ? 2.0 : 1.0;
      vec3 cd = abs(a.rgb - b.rgb);
      float ld = abs(a.a - b.a);
      cost += w * (dot(cd, vec3(0.35, 0.45, 0.20)) + ld * 0.75);
    }
  }
  return cost * 0.1 + oob;
}

void main() {
  vec2 seed = vec2(0.0);
  float bestCost = patchCost(vUv, vec2(0.0));
  vec2 bestHalf = vec2(0.0);

  if (uHasCoarse == 1) {
    // Multi-candidate initialization (center + 4 coarse neighbors) like SVP/MEMC
    vec2 candidates[5];
    candidates[0] = sampleFlowBilinear(uCoarseFlow, vUv) * 0.5;
    candidates[1] = sampleFlowBilinear(uCoarseFlow, clamp(vUv + vec2( uCoarseTexelSize.x, 0.0), 0.0, 1.0)) * 0.5;
    candidates[2] = sampleFlowBilinear(uCoarseFlow, clamp(vUv + vec2(-uCoarseTexelSize.x, 0.0), 0.0, 1.0)) * 0.5;
    candidates[3] = sampleFlowBilinear(uCoarseFlow, clamp(vUv + vec2(0.0,  uCoarseTexelSize.y), 0.0, 1.0)) * 0.5;
    candidates[4] = sampleFlowBilinear(uCoarseFlow, clamp(vUv + vec2(0.0, -uCoarseTexelSize.y), 0.0, 1.0)) * 0.5;

    for (int i = 0; i < 5; i++) {
      vec2 cand = clamp(candidates[i], vec2(-FLOW_MAX * 0.5), vec2(FLOW_MAX * 0.5));
      // Slight penalty favoring smaller vectors when patch error ties (clean static backgrounds)
      float c = patchCost(vUv, cand) + length(cand) * 0.06;
      if (c < bestCost) {
        bestCost = c;
        bestHalf = cand;
      }
    }
    seed = bestHalf;
  }

  // Local block-match grid search around seed
  int R = uRadius;
  for (int y = -3; y <= 3; y++) {
    if (abs(y) > R) continue;
    for (int x = -3; x <= 3; x++) {
      if (abs(x) > R) continue;
      if (x == 0 && y == 0) continue;
      vec2 d = seed + vec2(float(x), float(y)) * uTexelSize;
      if (abs(d.x) > FLOW_MAX * 0.5 || abs(d.y) > FLOW_MAX * 0.5) continue;
      float reg = length(d) * (uHasCoarse == 1 ? 0.07 : 0.14);
      float c = patchCost(vUv, d) + reg;
      if (c < bestCost) {
        bestCost = c;
        bestHalf = d;
      }
    }
  }

  // Optional half-texel sub-pixel refinement cross
  if (uSubpixel == 1) {
    vec2 subBase = bestHalf;
    vec2 dirs[4];
    dirs[0] = vec2( 0.5,  0.0) * uTexelSize;
    dirs[1] = vec2(-0.5,  0.0) * uTexelSize;
    dirs[2] = vec2( 0.0,  0.5) * uTexelSize;
    dirs[3] = vec2( 0.0, -0.5) * uTexelSize;
    for (int i = 0; i < 4; i++) {
      vec2 d = clamp(subBase + dirs[i], vec2(-FLOW_MAX * 0.5), vec2(FLOW_MAX * 0.5));
      float c = patchCost(vUv, d) + length(d) * 0.07;
      if (c < bestCost) {
        bestCost = c;
        bestHalf = d;
      }
    }
  }

  fragColor = packFlow(bestHalf * 2.0);
}
`;

// Edge-aware bilateral consensus vector smoothing (removes isolated noisy blocks)
const SMOOTH_FLOW_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uFlow;
uniform sampler2D uGuide;
uniform vec2 uTexelSize;

${FLOW_PACK_GLSL}

void main() {
  vec2 centerV = unpackFlow(texture(uFlow, vUv));
  vec3 centerC = texture(uGuide, vUv).rgb;

  vec2 sumV = centerV * 1.5;
  float sumW = 1.5;

  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) continue;
      vec2 uv = clamp(vUv + vec2(float(x), float(y)) * uTexelSize, 0.0, 1.0);
      vec2 nv = unpackFlow(texture(uFlow, uv));
      vec3 nc = texture(uGuide, uv).rgb;

      float colorDist = length(nc - centerC);
      float vecDist = length(nv - centerV) / FLOW_MAX;
      float wSpatial = (x == 0 || y == 0) ? 1.0 : 0.7;
      float wColor = exp(-colorDist * 6.5);
      float wVec = exp(-vecDist * 3.8);
      float w = wSpatial * (0.25 + 0.75 * wColor) * (0.2 + 0.8 * wVec);

      sumV += nv * w;
      sumW += w;
    }
  }

  fragColor = packFlow(sumV / max(sumW, 0.0001));
}
`;

// Final real-time frame synthesis shader (runs every rAF tick at 60/120Hz)
const SYNTH_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uPrev;
uniform sampler2D uCurr;
uniform sampler2D uFlow;

uniform float uAlpha;       // Interpolation phase t in [0, 1]
uniform int uMode;          // 0=original, 1=blend, 2=flow, 3=vectors
uniform int uSceneCut;      // 1 if hard cut detected between prev and curr
uniform float uStrength;    // 0..1 interpolation strength
uniform float uMasking;     // 0..1 artifact/occlusion fallback sensitivity
uniform int uSplitEnabled;  // 1 for side-by-side wipe comparison
uniform float uSplitPos;    // 0..1 horizontal divider position
uniform vec2 uViewportSize; // Canvas drawing buffer size

${FLOW_PACK_GLSL}

vec3 hsv2rgb(vec3 c) {
  vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
  vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
  return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}

// Crisp anti-aliased arrow segment SDF for live flow vector overlay
float segmentDist(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba * h);
}

vec3 renderVectors(vec2 uv) {
  vec3 base = texture(uCurr, uv).rgb;
  float luma = dot(base, vec3(0.299, 0.587, 0.114));
  vec3 dimmed = mix(vec3(luma), base, 0.35) * 0.42;

  vec2 v = sampleFlowBilinear(uFlow, uv);
  float mag = clamp(length(v) / (FLOW_MAX * 0.32), 0.0, 1.0);
  float angle = atan(v.y, v.x);
  float hue = angle / 6.2831853 + 0.5;
  vec3 wheelColor = hsv2rgb(vec3(hue, 0.78, 1.0));
  vec3 col = mix(dimmed, wheelColor, mag * 0.46);

  // Crisp arrow grid in pixel coordinates
  float cellPx = clamp(floor(min(uViewportSize.x, uViewportSize.y) / 19.0), 24.0, 42.0);
  vec2 fragPx = uv * uViewportSize;
  vec2 cellIdx = floor(fragPx / cellPx);
  vec2 cellCenterPx = (cellIdx + 0.5) * cellPx;
  vec2 cellUv = cellCenterPx / uViewportSize;

  vec2 cellV = sampleFlowBilinear(uFlow, cellUv);
  vec2 vecPx = cellV * uViewportSize;
  float vecLen = length(vecPx);

  if (vecLen > 1.2) {
    vec2 dir = vecPx / vecLen;
    float drawnLen = min(vecLen * 0.75, cellPx * 0.44);
    vec2 local = fragPx - cellCenterPx;
    vec2 tail = -dir * (drawnLen * 0.42);
    vec2 tip = dir * (drawnLen * 0.58);

    float dShaft = segmentDist(local, tail, tip);
    vec2 perp = vec2(-dir.y, dir.x);
    float headLen = clamp(drawnLen * 0.38, 3.0, 6.0);
    vec2 headA = tip - dir * headLen + perp * (headLen * 0.58);
    vec2 headB = tip - dir * headLen - perp * (headLen * 0.58);
    float dHead = min(segmentDist(local, tip, headA), segmentDist(local, tip, headB));
    float d = min(dShaft, dHead);

    float alphaArrow = 1.0 - smoothstep(0.75, 1.75, d);
    float arrowHue = atan(cellV.y, cellV.x) / 6.2831853 + 0.5;
    vec3 arrowCol = mix(vec3(0.95, 0.96, 0.98), hsv2rgb(vec3(arrowHue, 0.55, 1.0)), 0.35);
    col = mix(col, arrowCol, alphaArrow * clamp(0.45 + vecLen * 0.08, 0.45, 0.95));
  } else {
    float dotDist = length(fragPx - cellCenterPx);
    float alphaDot = 1.0 - smoothstep(0.6, 1.4, dotDist);
    col = mix(col, vec3(0.62, 0.66, 0.72), alphaDot * 0.35);
  }

  return col;
}

vec3 synthesizeFlow(vec2 uv, float t) {
  if (uSceneCut == 1) {
    return (t < 0.5) ? texture(uPrev, uv).rgb : texture(uCurr, uv).rgb;
  }

  float effT = mix(1.0, t, uStrength);
  vec2 v = sampleFlowBilinear(uFlow, uv) * uStrength;

  // Symmetric bidirectional warp along estimated midpoint motion vector
  vec2 p0 = uv - v * effT;
  vec2 p1 = uv + v * (1.0 - effT);

  vec3 c0 = texture(uPrev, clamp(p0, 0.0, 1.0)).rgb;
  vec3 c1 = texture(uCurr, clamp(p1, 0.0, 1.0)).rgb;
  vec3 flowRgb = mix(c0, c1, effT);

  // Occlusion / photometric consistency fallback (reduces halos around fast thin objects)
  vec3 b0 = texture(uPrev, uv).rgb;
  vec3 b1 = texture(uCurr, uv).rgb;
  vec3 blendRgb = mix(b0, b1, effT);

  float oob = 0.0;
  if (p0.x < 0.0 || p0.x > 1.0 || p0.y < 0.0 || p0.y > 1.0) oob = 1.0;
  if (p1.x < 0.0 || p1.x > 1.0 || p1.y < 0.0 || p1.y > 1.0) oob = 1.0;

  float err = length(c0 - c1);
  float lowT = mix(0.65, 0.14, uMasking);
  float highT = mix(1.25, 0.42, uMasking);
  float badness = smoothstep(lowT, highT, err);
  float trust = (1.0 - max(badness, oob * 0.65) * clamp(uMasking * 1.15, 0.0, 1.0));

  return mix(blendRgb, flowRgb, clamp(trust, 0.0, 1.0));
}

void main() {
  // Left side of split-screen always displays true uninterpolated source cadence
  if (uSplitEnabled == 1 && vUv.x < uSplitPos) {
    fragColor = vec4(texture(uCurr, vUv).rgb, 1.0);
    return;
  }

  vec3 col;
  if (uMode == 0) {
    col = texture(uCurr, vUv).rgb;
  } else if (uMode == 1) {
    float effT = mix(1.0, uAlpha, uStrength);
    col = (uSceneCut == 1)
      ? ((uAlpha < 0.5) ? texture(uPrev, vUv).rgb : texture(uCurr, vUv).rgb)
      : mix(texture(uPrev, vUv).rgb, texture(uCurr, vUv).rgb, effT);
  } else if (uMode == 3) {
    col = (uSceneCut == 1) ? texture(uCurr, vUv).rgb : renderVectors(vUv);
  } else {
    col = synthesizeFlow(vUv, uAlpha);
  }

  fragColor = vec4(col, 1.0);
}
`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) || 'Unknown shader compile error';
    gl.deleteShader(shader);
    throw new Error(info);
  }
  return shader;
}

function createProgram(gl, vertSrc, fragSrc) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog) || 'Unknown program link error';
    gl.deleteProgram(prog);
    throw new Error(info);
  }
  return prog;
}

function createTexture(gl, width, height, filter) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  if (width > 0 && height > 0) {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  }
  return tex;
}

function createTarget(gl, width, height, filter) {
  const tex = createTexture(gl, width, height, filter);
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { tex, fbo, width, height };
}

function deleteTarget(gl, target) {
  if (!target) return;
  if (target.fbo) gl.deleteFramebuffer(target.fbo);
  if (target.tex) gl.deleteTexture(target.tex);
}

export class OpticalFlowEngine {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance'
    });

    if (!this.gl) {
      throw new Error('WEBGL2_UNAVAILABLE');
    }

    const gl = this.gl;
    this.vao = gl.createVertexArray();
    this.programs = {
      downsample: createProgram(gl, VERT_SRC, DOWNSAMPLE_FRAG),
      diff: createProgram(gl, VERT_SRC, DIFF_FRAG),
      match: createProgram(gl, VERT_SRC, BLOCK_MATCH_FRAG),
      smooth: createProgram(gl, VERT_SRC, SMOOTH_FLOW_FRAG),
      synth: createProgram(gl, VERT_SRC, SYNTH_FRAG)
    };

    // Cache uniform locations once
    this.u = {
      down: {
        tex: gl.getUniformLocation(this.programs.downsample, 'uTex'),
        texelSize: gl.getUniformLocation(this.programs.downsample, 'uTexelSize')
      },
      diff: {
        prev: gl.getUniformLocation(this.programs.diff, 'uPrev'),
        curr: gl.getUniformLocation(this.programs.diff, 'uCurr'),
        gridSize: gl.getUniformLocation(this.programs.diff, 'uGridSize')
      },
      match: {
        prev: gl.getUniformLocation(this.programs.match, 'uPrev'),
        curr: gl.getUniformLocation(this.programs.match, 'uCurr'),
        coarseFlow: gl.getUniformLocation(this.programs.match, 'uCoarseFlow'),
        texelSize: gl.getUniformLocation(this.programs.match, 'uTexelSize'),
        coarseTexelSize: gl.getUniformLocation(this.programs.match, 'uCoarseTexelSize'),
        hasCoarse: gl.getUniformLocation(this.programs.match, 'uHasCoarse'),
        radius: gl.getUniformLocation(this.programs.match, 'uRadius'),
        subpixel: gl.getUniformLocation(this.programs.match, 'uSubpixel')
      },
      smooth: {
        flow: gl.getUniformLocation(this.programs.smooth, 'uFlow'),
        guide: gl.getUniformLocation(this.programs.smooth, 'uGuide'),
        texelSize: gl.getUniformLocation(this.programs.smooth, 'uTexelSize')
      },
      synth: {
        prev: gl.getUniformLocation(this.programs.synth, 'uPrev'),
        curr: gl.getUniformLocation(this.programs.synth, 'uCurr'),
        flow: gl.getUniformLocation(this.programs.synth, 'uFlow'),
        alpha: gl.getUniformLocation(this.programs.synth, 'uAlpha'),
        mode: gl.getUniformLocation(this.programs.synth, 'uMode'),
        sceneCut: gl.getUniformLocation(this.programs.synth, 'uSceneCut'),
        strength: gl.getUniformLocation(this.programs.synth, 'uStrength'),
        masking: gl.getUniformLocation(this.programs.synth, 'uMasking'),
        splitEnabled: gl.getUniformLocation(this.programs.synth, 'uSplitEnabled'),
        splitPos: gl.getUniformLocation(this.programs.synth, 'uSplitPos'),
        viewportSize: gl.getUniformLocation(this.programs.synth, 'uViewportSize')
      }
    };

    // Frame pair textures + staging upload texture
    this.texPrev = createTexture(gl, 2, 2, gl.LINEAR);
    this.texCurr = createTexture(gl, 2, 2, gl.LINEAR);
    this.texStage = createTexture(gl, 2, 2, gl.LINEAR);

    // Compact diff target (16x9 = 144 pixels) for scene cuts & duplicate frame detection
    this.diffW = 16;
    this.diffH = 9;
    this.diffTarget = createTarget(gl, this.diffW, this.diffH, gl.NEAREST);
    this.diffBuffer = new Uint8Array(this.diffW * this.diffH * 4);

    // Pyramid and flow render targets (created on resize/configure)
    this.prevPyramid = [];
    this.currPyramid = [];
    this.flowPyramid = [];
    this.flowSmoothA = null;
    this.flowSmoothB = null;
    this.activeFlowTex = null;

    this.sourceWidth = 1280;
    this.sourceHeight = 720;
    this.flowWidth = 160;
    this.flowHeight = 90;
    this.quality = 'balanced';
    this.hasFrames = false;
    this.lastFlowMs = 0;
    this.isSceneCut = false;
    this.lastMad = 0;

    this.rendererName = this._detectRenderer();
    this._rebuildPyramids();
  }

  _detectRenderer() {
    const gl = this.gl;
    try {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      if (ext) {
        const raw = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
        if (raw.includes('SwiftShader')) return 'SwiftShader';
        if (raw.includes('Apple')) return 'Apple GPU';
        if (raw.includes('NVIDIA')) return 'NVIDIA';
        if (raw.includes('AMD') || raw.includes('Radeon')) return 'AMD';
        if (raw.includes('Intel')) return 'Intel GPU';
      }
    } catch {
      // Ignore extension errors
    }
    return 'WebGL2';
  }

  _disposePyramids() {
    const gl = this.gl;
    for (const t of this.prevPyramid) deleteTarget(gl, t);
    for (const t of this.currPyramid) deleteTarget(gl, t);
    for (const t of this.flowPyramid) deleteTarget(gl, t);
    deleteTarget(gl, this.flowSmoothA);
    deleteTarget(gl, this.flowSmoothB);
    this.prevPyramid = [];
    this.currPyramid = [];
    this.flowPyramid = [];
    this.flowSmoothA = null;
    this.flowSmoothB = null;
  }

  _rebuildPyramids() {
    const gl = this.gl;
    this._disposePyramids();

    const preset = QUALITY_PRESETS[this.quality] || QUALITY_PRESETS.balanced;
    const aspect = Math.max(0.25, Math.min(4, this.sourceWidth / Math.max(1, this.sourceHeight)));

    let w;
    let h;
    if (aspect >= 1) {
      w = preset.baseMaxDim;
      h = Math.max(24, Math.round(w / aspect));
    } else {
      h = preset.baseMaxDim;
      w = Math.max(24, Math.round(h * aspect));
    }
    // Keep even dimensions for clean pyramid halving
    w = Math.max(32, w + (w % 2));
    h = Math.max(24, h + (h % 2));

    this.flowWidth = w;
    this.flowHeight = h;

    for (let i = 0; i < preset.levels; i++) {
      const lw = Math.max(16, Math.round(w / Math.pow(2, i)));
      const lh = Math.max(12, Math.round(h / Math.pow(2, i)));
      this.prevPyramid.push(createTarget(gl, lw, lh, gl.LINEAR));
      this.currPyramid.push(createTarget(gl, lw, lh, gl.LINEAR));
      this.flowPyramid.push(createTarget(gl, lw, lh, gl.NEAREST));
    }

    this.flowSmoothA = createTarget(gl, w, h, gl.NEAREST);
    this.flowSmoothB = createTarget(gl, w, h, gl.NEAREST);
    this.activeFlowTex = this.flowSmoothA.tex;
  }

  setQuality(quality) {
    if (!QUALITY_PRESETS[quality] || quality === this.quality) return;
    this.quality = quality;
    this._rebuildPyramids();
    if (this.hasFrames) {
      this._buildFramePyramid(this.texPrev, this.prevPyramid);
      this._buildFramePyramid(this.texCurr, this.currPyramid);
      this._computeFlow();
    }
  }

  getFlowDimensions() {
    return { width: this.flowWidth, height: this.flowHeight };
  }

  resizeCanvas(displayWidth, displayHeight) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const aspect = this.sourceWidth / Math.max(1, this.sourceHeight);
    let cssW = Math.max(1, displayWidth);
    let cssH = Math.max(1, displayHeight);

    if (cssW / cssH > aspect) {
      cssW = Math.max(1, cssH * aspect);
    } else {
      cssH = Math.max(1, cssW / aspect);
    }

    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));

    this.canvas.style.width = `${cssW}px`;
    this.canvas.style.height = `${cssH}px`;

    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  _uploadToTexture(tex, source, width, height) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  }

  _buildFramePyramid(srcTex, pyramid) {
    const gl = this.gl;
    gl.useProgram(this.programs.downsample);
    gl.bindVertexArray(this.vao);
    gl.uniform1i(this.u.down.tex, 0);

    let inTex = srcTex;
    let inW = this.sourceWidth;
    let inH = this.sourceHeight;

    for (let i = 0; i < pyramid.length; i++) {
      const target = pyramid[i];
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.viewport(0, 0, target.width, target.height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, inTex);
      gl.uniform2f(this.u.down.texelSize, 1.0 / inW, 1.0 / inH);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      inTex = target.tex;
      inW = target.width;
      inH = target.height;
    }
  }

  _measureMad(texA, texB) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.diffTarget.fbo);
    gl.viewport(0, 0, this.diffW, this.diffH);
    gl.useProgram(this.programs.diff);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texA);
    gl.uniform1i(this.u.diff.prev, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, texB);
    gl.uniform1i(this.u.diff.curr, 1);

    gl.uniform2f(this.u.diff.gridSize, this.diffW, this.diffH);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.readPixels(0, 0, this.diffW, this.diffH, gl.RGBA, gl.UNSIGNED_BYTE, this.diffBuffer);
    let sum = 0;
    const total = this.diffW * this.diffH;
    for (let i = 0; i < total; i++) {
      sum += this.diffBuffer[i * 4];
    }
    return sum / (total * 255);
  }

  _computeFlow() {
    const t0 = performance.now();
    const gl = this.gl;
    const preset = QUALITY_PRESETS[this.quality] || QUALITY_PRESETS.balanced;
    const levels = this.flowPyramid.length;

    gl.bindVertexArray(this.vao);
    gl.useProgram(this.programs.match);
    gl.uniform1i(this.u.match.prev, 0);
    gl.uniform1i(this.u.match.curr, 1);
    gl.uniform1i(this.u.match.coarseFlow, 2);

    // Run coarse-to-fine block matching (from levels-1 down to 0)
    for (let i = levels - 1; i >= 0; i--) {
      const prevLvl = this.prevPyramid[i];
      const currLvl = this.currPyramid[i];
      const outFlow = this.flowPyramid[i];
      const isCoarsest = i === levels - 1;
      const isFinest = i === 0;

      gl.bindFramebuffer(gl.FRAMEBUFFER, outFlow.fbo);
      gl.viewport(0, 0, outFlow.width, outFlow.height);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, prevLvl.tex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, currLvl.tex);

      if (!isCoarsest) {
        const coarse = this.flowPyramid[i + 1];
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, coarse.tex);
        gl.uniform1i(this.u.match.hasCoarse, 1);
        gl.uniform2f(this.u.match.coarseTexelSize, 1.0 / coarse.width, 1.0 / coarse.height);
      } else {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.flowSmoothA.tex);
        gl.uniform1i(this.u.match.hasCoarse, 0);
        gl.uniform2f(this.u.match.coarseTexelSize, 0.0, 0.0);
      }

      gl.uniform2f(this.u.match.texelSize, 1.0 / prevLvl.width, 1.0 / prevLvl.height);
      gl.uniform1i(this.u.match.radius, isCoarsest ? preset.coarseRadius : preset.refineRadius);
      gl.uniform1i(this.u.match.subpixel, isFinest && preset.subpixel ? 1 : 0);

      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    // Spatial bilateral smoothing passes at finest flow resolution
    gl.useProgram(this.programs.smooth);
    gl.uniform1i(this.u.smooth.flow, 0);
    gl.uniform1i(this.u.smooth.guide, 1);
    gl.uniform2f(this.u.smooth.texelSize, 1.0 / this.flowWidth, 1.0 / this.flowHeight);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.currPyramid[0].tex);

    let readTex = this.flowPyramid[0].tex;
    let writeTarget = this.flowSmoothA;

    for (let p = 0; p < preset.smoothPasses; p++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, writeTarget.fbo);
      gl.viewport(0, 0, writeTarget.width, writeTarget.height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, readTex);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      readTex = writeTarget.tex;
      writeTarget = writeTarget === this.flowSmoothA ? this.flowSmoothB : this.flowSmoothA;
    }

    this.activeFlowTex = readTex;
    this.lastFlowMs = performance.now() - t0;
  }

  /**
   * Push a newly decoded frame (<video> or <canvas>) into the optical flow pipeline.
   * Returns { accepted, isDuplicate, isSceneCut, mad, flowMs }.
   */
  ingestFrame(source, width, height, options = {}) {
    const {
      reset = false,
      dedupEnabled = true,
      sceneCutThreshold = 0.18
    } = options;

    if (!width || !height) {
      return { accepted: false, isDuplicate: false, isSceneCut: false, mad: 0, flowMs: 0 };
    }

    const sizeChanged = width !== this.sourceWidth || height !== this.sourceHeight;
    if (sizeChanged) {
      this.sourceWidth = width;
      this.sourceHeight = height;
      this._rebuildPyramids();
    }

    if (reset || !this.hasFrames || sizeChanged) {
      this._uploadToTexture(this.texPrev, source, width, height);
      this._uploadToTexture(this.texCurr, source, width, height);
      this._buildFramePyramid(this.texPrev, this.prevPyramid);
      this._buildFramePyramid(this.texCurr, this.currPyramid);
      this._computeFlow();
      this.hasFrames = true;
      this.isSceneCut = false;
      this.lastMad = 0;
      return { accepted: true, isDuplicate: false, isSceneCut: false, mad: 0, flowMs: this.lastFlowMs };
    }

    // Upload new frame into staging texture and check MAD against current frame
    this._uploadToTexture(this.texStage, source, width, height);
    const mad = this._measureMad(this.texCurr, this.texStage);
    this.lastMad = mad;

    if (dedupEnabled && mad < 0.0032) {
      return { accepted: false, isDuplicate: true, isSceneCut: false, mad, flowMs: 0 };
    }

    // Rotate textures: old curr -> prev, new stage -> curr, old prev -> stage
    const oldPrev = this.texPrev;
    const oldCurr = this.texCurr;
    this.texPrev = oldCurr;
    this.texCurr = this.texStage;
    this.texStage = oldPrev;

    // Rotate cached pyramid arrays (reuses previous curr pyramid as new prev pyramid!)
    const oldPrevPyr = this.prevPyramid;
    this.prevPyramid = this.currPyramid;
    this.currPyramid = oldPrevPyr;
    this._buildFramePyramid(this.texCurr, this.currPyramid);

    const isSceneCut = mad >= sceneCutThreshold;
    this.isSceneCut = isSceneCut;

    if (!isSceneCut) {
      this._computeFlow();
    } else {
      this.lastFlowMs = 0;
    }

    return { accepted: true, isDuplicate: false, isSceneCut, mad, flowMs: this.lastFlowMs };
  }

  render({
    alpha = 1.0,
    mode = 'flow',
    strength = 1.0,
    masking = 0.55,
    splitEnabled = false,
    splitPos = 0.5
  }) {
    if (!this.hasFrames) return;
    const gl = this.gl;
    const modeMap = { original: 0, blend: 1, flow: 2, vectors: 3 };
    const modeInt = modeMap[mode] ?? 2;

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.programs.synth);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texPrev);
    gl.uniform1i(this.u.synth.prev, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.texCurr);
    gl.uniform1i(this.u.synth.curr, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.activeFlowTex);
    gl.uniform1i(this.u.synth.flow, 2);

    gl.uniform1f(this.u.synth.alpha, Math.max(0, Math.min(1, alpha)));
    gl.uniform1i(this.u.synth.mode, modeInt);
    gl.uniform1i(this.u.synth.sceneCut, this.isSceneCut ? 1 : 0);
    gl.uniform1f(this.u.synth.strength, strength);
    gl.uniform1f(this.u.synth.masking, masking);
    gl.uniform1i(this.u.synth.splitEnabled, splitEnabled ? 1 : 0);
    gl.uniform1f(this.u.synth.splitPos, splitPos);
    gl.uniform2f(this.u.synth.viewportSize, this.canvas.width, this.canvas.height);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  captureSnapshotDataUrl() {
    return this.canvas.toDataURL('image/png');
  }

  dispose() {
    const gl = this.gl;
    this._disposePyramids();
    deleteTarget(gl, this.diffTarget);
    gl.deleteTexture(this.texPrev);
    gl.deleteTexture(this.texCurr);
    gl.deleteTexture(this.texStage);
    gl.deleteVertexArray(this.vao);
    for (const key of Object.keys(this.programs)) {
      gl.deleteProgram(this.programs[key]);
    }
  }
}
