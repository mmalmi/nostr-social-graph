import type { VisualGraphPayload } from "../worker/protocol";
import { DISTANCE_PALETTE_CSS, DISTANCE_PALETTE_RGB } from "./palette";

// High-performance WebGL1/2 3D & 2D network graph renderer with Canvas2D label overlay
// and automatic Canvas2D fallback. Draws ALL nodes, edges, and animated GPU flow
// particles in just 3 draw calls for 60 FPS even with 15,000+ nodes.

export { DISTANCE_PALETTE_CSS, DISTANCE_PALETTE_RGB };

function colorForDistance(d: number): [number, number, number] {
  return DISTANCE_PALETTE_RGB[Math.min(d, DISTANCE_PALETTE_RGB.length - 1)];
}

const NODE_VERT = `
precision mediump float;
attribute vec3 aPos;
attribute vec3 aColor;
attribute float aSize;
attribute float aHighlight;

uniform mat4 uMVP;
uniform float uPixelRatio;
uniform float uPointScale;
uniform float uIs3D;

varying vec3 vColor;
varying float vHighlight;
varying float vDepthFade;

void main() {
  vec4 clip = uMVP * vec4(aPos, 1.0);
  gl_Position = clip;
  float invW = uIs3D > 0.5 ? (1.0 / max(clip.w, 12.0)) : (1.0 / max(uPointScale, 0.001));
  float ps = uIs3D > 0.5
    ? aSize * uPointScale * uPixelRatio * invW
    : aSize * uPointScale * uPixelRatio * 0.011;
  if (aHighlight > 0.5) ps *= 1.38;
  gl_PointSize = clamp(ps, 2.5 * uPixelRatio, 54.0 * uPixelRatio);
  vColor = aColor;
  vHighlight = aHighlight;
  vDepthFade = uIs3D > 0.5 ? clamp(1.25 - clip.w * 0.0007, 0.35, 1.0) : 1.0;
}
`;

const NODE_FRAG = `
precision mediump float;
varying vec3 vColor;
varying float vHighlight;
varying float vDepthFade;

void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 > 1.0) discard;

  float r = sqrt(r2);
  // Subtle glow ring for root / hovered / selected nodes
  if (vHighlight > 0.5) {
    float coreR = 0.72;
    if (r > coreR) {
      float ring = smoothstep(1.0, coreR, r);
      vec3 ringCol = vHighlight > 1.5 ? vec3(1.0, 1.0, 1.0) : mix(vColor, vec3(1.0), 0.55);
      gl_FragColor = vec4(ringCol, ring * 0.85);
      return;
    }
    p /= coreR;
    r2 = dot(p, p);
  }

  // Analytic 3D sphere shading (key light top-left + soft rim)
  float z = sqrt(max(0.0, 1.0 - r2));
  vec3 normal = vec3(p.x, -p.y, z);
  vec3 lightDir = normalize(vec3(-0.42, 0.52, 0.74));
  float diff = max(dot(normal, lightDir), 0.0);
  float spec = pow(max(dot(reflect(-lightDir, normal), vec3(0.0, 0.0, 1.0)), 0.0), 18.0);
  float rim = pow(1.0 - z, 2.2) * 0.25;

  vec3 shaded = vColor * (0.38 + 0.68 * diff) + vec3(0.45) * spec + vColor * rim;
  float alpha = smoothstep(1.0, 0.84, r) * (0.94 * vDepthFade);
  if (vHighlight < -0.5) {
    shaded *= 0.32;
    alpha *= 0.38;
  }
  gl_FragColor = vec4(shaded, alpha);
}
`;

const EDGE_VERT = `
precision mediump float;
attribute vec3 aPos;
attribute vec3 aColor;
attribute float aAlpha;

uniform mat4 uMVP;
varying vec3 vColor;
varying float vAlpha;

void main() {
  gl_Position = uMVP * vec4(aPos, 1.0);
  vColor = aColor;
  vAlpha = aAlpha;
}
`;

const EDGE_FRAG = `
precision mediump float;
varying vec3 vColor;
varying float vAlpha;

void main() {
  gl_FragColor = vec4(vColor, vAlpha);
}
`;

const PARTICLE_VERT = `
precision mediump float;
attribute vec3 aSrc;
attribute vec3 aDst;
attribute float aPhase;
attribute vec3 aColor;

uniform mat4 uMVP;
uniform float uTime;
uniform float uPixelRatio;
uniform float uIs3D;
uniform float uPointScale;

varying vec3 vColor;
varying float vAlpha;

void main() {
  float t = fract(aPhase + uTime * 0.22);
  vec3 pos = mix(aSrc, aDst, t);
  vec4 clip = uMVP * vec4(pos, 1.0);
  gl_Position = clip;
  float fade = sin(t * 3.14159265);
  float sz = uIs3D > 0.5
    ? (1.7 * uPointScale * uPixelRatio) / max(clip.w, 16.0)
    : 2.8 * uPixelRatio;
  gl_PointSize = clamp(sz, 1.5 * uPixelRatio, 7.5 * uPixelRatio);
  vColor = mix(aColor, vec3(1.0), 0.45);
  vAlpha = fade * 0.72;
}
`;

const PARTICLE_FRAG = `
precision mediump float;
varying vec3 vColor;
varying float vAlpha;

void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 > 1.0) discard;
  float glow = (1.0 - r2);
  gl_FragColor = vec4(vColor, glow * glow * vAlpha);
}
`;

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type);
  if (!s) throw new Error("Failed to create shader");
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error(`Shader compile error: ${log}`);
  }
  return s;
}

function linkProgram(gl: WebGLRenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error("Failed to create program");
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`Program link error: ${log}`);
  }
  return prog;
}

// Column-major 4x4 matrix math (zero allocations).
function mat4Multiply(out: Float32Array, a: Float32Array, b: Float32Array): void {
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
}

function mat4Perspective(out: Float32Array, fovRad: number, aspect: number, near: number, far: number): void {
  const f = 1.0 / Math.tan(fovRad * 0.5);
  const nf = 1 / (near - far);
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
}

function mat4Ortho(out: Float32Array, left: number, right: number, bottom: number, top: number, near: number, far: number): void {
  out.fill(0);
  out[0] = 2 / (right - left);
  out[5] = 2 / (top - bottom);
  out[10] = -2 / (far - near);
  out[12] = -(right + left) / (right - left);
  out[13] = -(top + bottom) / (top - bottom);
  out[14] = -(far + near) / (far - near);
  out[15] = 1;
}

function mat4LookAt(
  out: Float32Array,
  ex: number, ey: number, ez: number,
  tx: number, ty: number, tz: number
): void {
  let zx = ex - tx, zy = ey - ty, zz = ez - tz;
  let zlen = Math.hypot(zx, zy, zz) || 1;
  zx /= zlen; zy /= zlen; zz /= zlen;

  // up = (0, 1, 0)
  let xx = zz, xy = 0, xz = -zx;
  let xlen = Math.hypot(xx, xy, xz);
  if (xlen < 1e-5) { xx = 1; xy = 0; xz = 0; xlen = 1; }
  xx /= xlen; xy /= xlen; xz /= xlen;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0;
  out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0;
  out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0;
  out[12] = -(xx * ex + xy * ey + xz * ez);
  out[13] = -(yx * ex + yy * ey + yz * ez);
  out[14] = -(zx * ex + zy * ey + zz * ez);
  out[15] = 1;
}

export interface RendererCallbacks {
  onHoverNode?: (index: number, screenX: number, screenY: number) => void;
  onClickNode?: (index: number) => void;
  onDoubleClickNode?: (index: number) => void;
  onFps?: (fps: number) => void;
}

export class NetworkGraphRenderer {
  private glCanvas: HTMLCanvasElement;
  private labelCanvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D;
  private callbacks: RendererCallbacks;

  private nodeProg: WebGLProgram | null = null;
  private edgeProg: WebGLProgram | null = null;
  private particleProg: WebGLProgram | null = null;

  // GPU buffers
  private nodePosBuf: WebGLBuffer | null = null;
  private nodeColorBuf: WebGLBuffer | null = null;
  private nodeSizeBuf: WebGLBuffer | null = null;
  private nodeHighlightBuf: WebGLBuffer | null = null;

  private edgePosBuf: WebGLBuffer | null = null;
  private edgeColorBuf: WebGLBuffer | null = null;
  private edgeAlphaBuf: WebGLBuffer | null = null;

  private partSrcBuf: WebGLBuffer | null = null;
  private partDstBuf: WebGLBuffer | null = null;
  private partPhaseBuf: WebGLBuffer | null = null;
  private partColorBuf: WebGLBuffer | null = null;

  // Data
  private data: VisualGraphPayload | null = null;
  private positions: Float32Array = new Float32Array(0);
  private nodeColors: Float32Array = new Float32Array(0);
  private nodeSizes: Float32Array = new Float32Array(0);
  private nodeHighlights: Float32Array = new Float32Array(0);

  private edgePos: Float32Array = new Float32Array(0);
  private edgeColors: Float32Array = new Float32Array(0);
  private edgeAlphas: Float32Array = new Float32Array(0);

  private particleCount = 0;
  private partSrc: Float32Array = new Float32Array(0);
  private partDst: Float32Array = new Float32Array(0);
  private partPhase: Float32Array = new Float32Array(0);
  private partColors: Float32Array = new Float32Array(0);

  // Projected screen cache for O(N) fast hit-testing & label placement
  private screenX: Float32Array = new Float32Array(0);
  private screenY: Float32Array = new Float32Array(0);
  private screenZ: Float32Array = new Float32Array(0);
  private screenR: Float32Array = new Float32Array(0);
  private topLabelIndices: number[] = [];

  // Camera state
  private is3D = true;
  private showParticles = true;
  private showLabels = true;
  private yaw = 0.55;
  private pitch = 0.28;
  private distance = 420;
  private targetX = 0;
  private targetY = 0;
  private targetZ = 0;
  private autoRotate = true;

  // Smooth camera animation goal
  private goalTargetX = 0;
  private goalTargetY = 0;
  private goalTargetZ = 0;
  private goalDistance = 420;
  private animatingCamera = false;

  // Interaction
  private hoveredIndex = -1;
  private selectedIndex = -1;
  private neighborsOfHovered = new Set<number>();
  private dragging = false;
  private dragButton = 0;
  private dragMoved = false;
  private lastPointerX = 0;
  private lastPointerY = 0;

  private width = 640;
  private height = 420;
  private dpr = 1;
  private projMat = new Float32Array(16);
  private viewMat = new Float32Array(16);
  private mvpMat = new Float32Array(16);

  private rafId: number | null = null;
  private startTime = performance.now();
  private fpsFrames = 0;
  private fpsLastCheck = performance.now();
  private destroyed = false;
  private gpuBuffersDirty = false;
  private highlightDirty = false;
  private labelsDirty = true;
  private labelWidthCache = new Map<string, number>();

  constructor(
    glCanvas: HTMLCanvasElement,
    labelCanvas: HTMLCanvasElement,
    callbacks: RendererCallbacks
  ) {
    this.glCanvas = glCanvas;
    this.labelCanvas = labelCanvas;
    this.callbacks = callbacks;
    const ctx2d = labelCanvas.getContext("2d");
    if (!ctx2d) throw new Error("2D canvas context unavailable");
    this.ctx2d = ctx2d;

    this.initWebGL();
    this.bindEvents();
    this.resize();
    this.startLoop();
  }

  private initWebGL(): void {
    try {
      const gl = this.glCanvas.getContext("webgl", {
        antialias: true,
        alpha: true,
        powerPreference: "high-performance",
        premultipliedAlpha: true,
      });
      if (!gl) return;
      this.gl = gl;
      this.nodeProg = linkProgram(gl, NODE_VERT, NODE_FRAG);
      this.edgeProg = linkProgram(gl, EDGE_VERT, EDGE_FRAG);
      this.particleProg = linkProgram(gl, PARTICLE_VERT, PARTICLE_FRAG);

      this.nodePosBuf = gl.createBuffer();
      this.nodeColorBuf = gl.createBuffer();
      this.nodeSizeBuf = gl.createBuffer();
      this.nodeHighlightBuf = gl.createBuffer();

      this.edgePosBuf = gl.createBuffer();
      this.edgeColorBuf = gl.createBuffer();
      this.edgeAlphaBuf = gl.createBuffer();

      this.partSrcBuf = gl.createBuffer();
      this.partDstBuf = gl.createBuffer();
      this.partPhaseBuf = gl.createBuffer();
      this.partColorBuf = gl.createBuffer();
    } catch (err) {
      console.warn("WebGL unavailable, using Canvas2D fallback:", err);
      this.gl = null;
    }
  }

  resize(): void {
    const rect = this.glCanvas.parentElement?.getBoundingClientRect();
    this.width = Math.max(200, Math.floor(rect?.width ?? 640));
    this.height = Math.max(200, Math.floor(rect?.height ?? 420));
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.glCanvas.width = Math.floor(this.width * this.dpr);
    this.glCanvas.height = Math.floor(this.height * this.dpr);
    this.glCanvas.style.width = `${this.width}px`;
    this.glCanvas.style.height = `${this.height}px`;

    this.labelCanvas.width = Math.floor(this.width * this.dpr);
    this.labelCanvas.height = Math.floor(this.height * this.dpr);
    this.labelCanvas.style.width = `${this.width}px`;
    this.labelCanvas.style.height = `${this.height}px`;

    if (this.gl) {
      this.gl.viewport(0, 0, this.glCanvas.width, this.glCanvas.height);
    }
    this.labelsDirty = true;
  }

  setGraph(data: VisualGraphPayload): void {
    this.data = data;
    const N = data.nodeCount;
    const E = data.edgeCount;

    this.hoveredIndex = -1;
    this.selectedIndex = data.focusIndex >= 0 ? data.focusIndex : data.rootIndex;
    this.neighborsOfHovered.clear();

    this.positions = new Float32Array(N * 3);
    this.nodeColors = new Float32Array(N * 3);
    this.nodeSizes = new Float32Array(N);
    this.nodeHighlights = new Float32Array(N);

    this.screenX = new Float32Array(N);
    this.screenY = new Float32Array(N);
    this.screenZ = new Float32Array(N);
    this.screenR = new Float32Array(N);

    for (let i = 0; i < N; i++) {
      const d = data.distances[i];
      const [r, g, b] = colorForDistance(d);
      this.nodeColors[i * 3] = r;
      this.nodeColors[i * 3 + 1] = g;
      this.nodeColors[i * 3 + 2] = b;

      // Matches iris-messenger logarithmic follower sizing with root prominence
      if (i === data.rootIndex || d === 0) {
        this.nodeSizes[i] = 10.5;
      } else {
        const f = data.followerCounts[i];
        this.nodeSizes[i] = Math.log10(f + 1) * 1.55 + (d === 1 ? 2.6 : 1.5);
      }
    }

    // Precompute top 48 hub indices for fast zero-sort label selection per frame
    const hubCandidates: number[] = [];
    for (let i = 0; i < N; i++) {
      if (data.names[i]) hubCandidates.push(i);
    }
    hubCandidates.sort((a, b) => {
      if (a === data.rootIndex) return -1;
      if (b === data.rootIndex) return 1;
      const sa = data.followerCounts[a] + (data.distances[a] === 1 ? 5000 : 0);
      const sb = data.followerCounts[b] + (data.distances[b] === 1 ? 5000 : 0);
      return sb - sa;
    });
    this.topLabelIndices = hubCandidates.slice(0, 56);

    // Prepare edge static colors + particle subset (cap particles to 10k for silky FPS)
    this.edgePos = new Float32Array(E * 6);
    this.edgeColors = new Float32Array(E * 6);
    this.edgeAlphas = new Float32Array(E * 2);

    const maxParticles = Math.min(E, 10_000);
    const particleStep = maxParticles > 0 ? Math.max(1, Math.floor(E / maxParticles)) : 1;
    this.particleCount = Math.min(maxParticles, Math.ceil(E / particleStep));
    this.partSrc = new Float32Array(this.particleCount * 3);
    this.partDst = new Float32Array(this.particleCount * 3);
    this.partPhase = new Float32Array(this.particleCount);
    this.partColors = new Float32Array(this.particleCount * 3);

    for (let e = 0; e < E; e++) {
      const [r, g, b] = colorForDistance(data.edgeDistances[e]);
      const o = e * 6;
      this.edgeColors[o] = r;
      this.edgeColors[o + 1] = g;
      this.edgeColors[o + 2] = b;
      this.edgeColors[o + 3] = r;
      this.edgeColors[o + 4] = g;
      this.edgeColors[o + 5] = b;
    }

    for (let p = 0; p < this.particleCount; p++) {
      const e = Math.min(E - 1, p * particleStep);
      const [r, g, b] = colorForDistance(data.edgeDistances[e]);
      this.partPhase[p] = ((p * 0.6180339887) % 1 + 1) % 1;
      this.partColors[p * 3] = r;
      this.partColors[p * 3 + 1] = g;
      this.partColors[p * 3 + 2] = b;
    }

    // Upload static attributes once
    if (this.gl) {
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeColorBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.nodeColors, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeSizeBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.nodeSizes, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeColorBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.edgeColors, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partPhaseBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.partPhase, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partColorBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.partColors, gl.STATIC_DRAW);
    }

    // Fit camera cleanly to graph size
    const scale = Math.max(1, Math.pow(N / 450, 0.36));
    this.distance = 480 * scale;
    this.goalDistance = this.distance;
    this.targetX = 0;
    this.targetY = 0;
    this.targetZ = 0;
    this.goalTargetX = 0;
    this.goalTargetY = 0;
    this.goalTargetZ = 0;
    this.autoRotate = true;

    this.rebuildHighlights();
    this.gpuBuffersDirty = true;
    this.labelsDirty = true;
  }

  updatePositions(positions: Float32Array): void {
    if (!this.data || positions.length !== this.data.nodeCount * 3) return;
    this.positions = positions;
    this.syncEdgeGeometry();
    this.gpuBuffersDirty = true;
    this.labelsDirty = true;
  }

  setMode(is3D: boolean): void {
    this.is3D = is3D;
    if (!is3D) {
      this.autoRotate = false;
    }
    this.labelsDirty = true;
  }

  setShowParticles(show: boolean): void {
    this.showParticles = show;
  }

  setShowLabels(show: boolean): void {
    this.showLabels = show;
    this.labelsDirty = true;
  }

  setSelectedPubKey(pubKey: string): void {
    if (!this.data) return;
    const idx = this.data.pubKeys.indexOf(pubKey.toLowerCase());
    if (idx !== this.selectedIndex) {
      this.selectedIndex = idx;
      this.rebuildHighlights();
    }
  }

  resetCamera(): void {
    const N = this.data?.nodeCount ?? 500;
    const scale = Math.max(1, Math.pow(N / 500, 0.35));
    this.goalTargetX = 0;
    this.goalTargetY = 0;
    this.goalTargetZ = 0;
    this.goalDistance = 390 * scale;
    this.animatingCamera = true;
  }

  focusNode(index: number): void {
    if (!this.data || index < 0 || index >= this.data.nodeCount) return;
    this.goalTargetX = this.positions[index * 3];
    this.goalTargetY = this.positions[index * 3 + 1];
    this.goalTargetZ = this.is3D ? this.positions[index * 3 + 2] : 0;
    this.goalDistance = Math.min(this.distance, 210);
    this.animatingCamera = true;
    this.autoRotate = false;
  }

  private syncEdgeGeometry(): void {
    if (!this.data) return;
    const E = this.data.edgeCount;
    const edges = this.data.edges;
    const pos = this.positions;
    const ep = this.edgePos;

    for (let e = 0; e < E; e++) {
      const u = edges[e * 2] * 3;
      const v = edges[e * 2 + 1] * 3;
      const o = e * 6;
      ep[o] = pos[u];
      ep[o + 1] = pos[u + 1];
      ep[o + 2] = pos[u + 2];
      ep[o + 3] = pos[v];
      ep[o + 4] = pos[v + 1];
      ep[o + 5] = pos[v + 2];
    }

    if (this.particleCount > 0) {
      const step = Math.max(1, Math.floor(E / this.particleCount));
      for (let p = 0; p < this.particleCount; p++) {
        const e = Math.min(E - 1, p * step);
        const u = edges[e * 2] * 3;
        const v = edges[e * 2 + 1] * 3;
        const po = p * 3;
        this.partSrc[po] = pos[u];
        this.partSrc[po + 1] = pos[u + 1];
        this.partSrc[po + 2] = pos[u + 2];
        this.partDst[po] = pos[v];
        this.partDst[po + 1] = pos[v + 1];
        this.partDst[po + 2] = pos[v + 2];
      }
    }
  }

  private rebuildHighlights(): void {
    if (!this.data) return;
    const N = this.data.nodeCount;
    const E = this.data.edgeCount;
    const edges = this.data.edges;
    const active = this.hoveredIndex;

    this.neighborsOfHovered.clear();
    if (active >= 0) {
      this.neighborsOfHovered.add(active);
      for (let e = 0; e < E; e++) {
        const u = edges[e * 2];
        const v = edges[e * 2 + 1];
        if (u === active) this.neighborsOfHovered.add(v);
        else if (v === active) this.neighborsOfHovered.add(u);
      }
    }

    for (let i = 0; i < N; i++) {
      if (i === active) {
        this.nodeHighlights[i] = 2.0;
      } else if (i === this.data.rootIndex || i === this.selectedIndex) {
        this.nodeHighlights[i] = 1.0;
      } else if (active >= 0 && !this.neighborsOfHovered.has(i)) {
        this.nodeHighlights[i] = -1.0;
      } else {
        this.nodeHighlights[i] = 0.0;
      }
    }

    const baseAlpha = E > 20000 ? 0.045 : E > 8000 ? 0.075 : E > 3000 ? 0.13 : 0.22;
    for (let e = 0; e < E; e++) {
      const u = edges[e * 2];
      const v = edges[e * 2 + 1];
      let a = baseAlpha;
      if (active >= 0) {
        a = u === active || v === active ? 0.85 : baseAlpha * 0.14;
      } else if (this.data.edgeFlags[e] & 1) {
        a = Math.min(0.36, baseAlpha * 1.6);
      }
      this.edgeAlphas[e * 2] = a;
      this.edgeAlphas[e * 2 + 1] = a;
    }

    this.highlightDirty = true;
    this.labelsDirty = true;
  }

  private updateCameraMatrix(): void {
    if (this.animatingCamera) {
      const k = 0.12;
      this.targetX += (this.goalTargetX - this.targetX) * k;
      this.targetY += (this.goalTargetY - this.targetY) * k;
      this.targetZ += (this.goalTargetZ - this.targetZ) * k;
      this.distance += (this.goalDistance - this.distance) * k;
      if (
        Math.abs(this.goalTargetX - this.targetX) < 0.2 &&
        Math.abs(this.goalTargetY - this.targetY) < 0.2 &&
        Math.abs(this.goalTargetZ - this.targetZ) < 0.2 &&
        Math.abs(this.goalDistance - this.distance) < 0.5
      ) {
        this.animatingCamera = false;
      }
    }

    if (this.is3D && this.autoRotate && !this.dragging && this.hoveredIndex === -1) {
      this.yaw += 0.0022;
    }

    const aspect = this.width / Math.max(1, this.height);
    if (this.is3D) {
      mat4Perspective(this.projMat, Math.PI / 3.4, aspect, 2, 8000);
      const cp = Math.cos(this.pitch);
      const ex = this.targetX + Math.sin(this.yaw) * cp * this.distance;
      const ey = this.targetY + Math.sin(this.pitch) * this.distance;
      const ez = this.targetZ + Math.cos(this.yaw) * cp * this.distance;
      mat4LookAt(this.viewMat, ex, ey, ez, this.targetX, this.targetY, this.targetZ);
      mat4Multiply(this.mvpMat, this.projMat, this.viewMat);
    } else {
      const halfH = this.distance * 0.52;
      const halfW = halfH * aspect;
      mat4Ortho(
        this.projMat,
        this.targetX - halfW,
        this.targetX + halfW,
        this.targetY - halfH,
        this.targetY + halfH,
        -2000,
        2000
      );
      this.mvpMat.set(this.projMat);
    }
  }

  private projectNodes(): void {
    if (!this.data) return;
    const N = this.data.nodeCount;
    const m = this.mvpMat;
    const pos = this.positions;
    const hw = this.width * 0.5;
    const hh = this.height * 0.5;
    const pointScale = this.is3D ? 280 : Math.min(2.2, 420 / Math.max(40, this.distance));

    for (let i = 0; i < N; i++) {
      const x = pos[i * 3];
      const y = pos[i * 3 + 1];
      const z = this.is3D ? pos[i * 3 + 2] : 0;
      const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
      const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
      const cz = m[2] * x + m[6] * y + m[10] * z + m[14];
      const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (cw <= 0.001) {
        this.screenZ[i] = 2;
        continue;
      }
      const invW = 1 / cw;
      this.screenX[i] = (cx * invW + 1) * hw;
      this.screenY[i] = (1 - cy * invW) * hh;
      this.screenZ[i] = cz * invW;
      const r = this.is3D
        ? Math.min(26, Math.max(2.5, (this.nodeSizes[i] * pointScale * invW) * 0.5))
        : Math.min(26, Math.max(2.5, this.nodeSizes[i] * pointScale * 1.4));
      this.screenR[i] = r;
    }
  }

  private pickNode(x: number, y: number): number {
    if (!this.data) return -1;
    const N = this.data.nodeCount;
    let best = -1;
    let bestZ = 2;
    let bestDistSq = Infinity;

    for (let i = 0; i < N; i++) {
      const sz = this.screenZ[i];
      if (sz < -1 || sz > 1) continue;
      const dx = this.screenX[i] - x;
      const dy = this.screenY[i] - y;
      const hitR = Math.max(this.screenR[i] + 5, 10);
      const d2 = dx * dx + dy * dy;
      if (d2 <= hitR * hitR) {
        if (sz < bestZ - 0.01 || (Math.abs(sz - bestZ) <= 0.01 && d2 < bestDistSq)) {
          best = i;
          bestZ = sz;
          bestDistSq = d2;
        }
      }
    }
    return best;
  }

  private renderWebGL(timeSec: number): void {
    const gl = this.gl!;
    const data = this.data!;
    const N = data.nodeCount;
    const E = data.edgeCount;

    if (this.gpuBuffersDirty) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodePosBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.positions, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgePosBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.edgePos, gl.DYNAMIC_DRAW);
      if (this.particleCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.partSrcBuf);
        gl.bufferData(gl.ARRAY_BUFFER, this.partSrc, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.partDstBuf);
        gl.bufferData(gl.ARRAY_BUFFER, this.partDst, gl.DYNAMIC_DRAW);
      }
      this.gpuBuffersDirty = false;
    }

    if (this.highlightDirty) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeHighlightBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.nodeHighlights, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeAlphaBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.edgeAlphas, gl.DYNAMIC_DRAW);
      this.highlightDirty = false;
    }

    gl.clearColor(0.035, 0.043, 0.075, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    const pointScale = this.is3D ? 280.0 : Math.min(260, 42000 / Math.max(60, this.distance));

    // 1. Draw all edges in 1 draw call
    if (E > 0 && this.edgeProg) {
      gl.disable(gl.DEPTH_TEST);
      gl.useProgram(this.edgeProg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.edgeProg, "uMVP"), false, this.mvpMat);

      const aPos = gl.getAttribLocation(this.edgeProg, "aPos");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgePosBuf);
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);

      const aCol = gl.getAttribLocation(this.edgeProg, "aColor");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeColorBuf);
      gl.enableVertexAttribArray(aCol);
      gl.vertexAttribPointer(aCol, 3, gl.FLOAT, false, 0, 0);

      const aAlpha = gl.getAttribLocation(this.edgeProg, "aAlpha");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeAlphaBuf);
      gl.enableVertexAttribArray(aAlpha);
      gl.vertexAttribPointer(aAlpha, 1, gl.FLOAT, false, 0, 0);

      gl.drawArrays(gl.LINES, 0, E * 2);
      gl.disableVertexAttribArray(aPos);
      gl.disableVertexAttribArray(aCol);
      gl.disableVertexAttribArray(aAlpha);
    }

    // 2. Draw GPU directional flow particles in 1 draw call
    if (this.showParticles && this.particleCount > 0 && this.particleProg) {
      gl.disable(gl.DEPTH_TEST);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.useProgram(this.particleProg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.particleProg, "uMVP"), false, this.mvpMat);
      gl.uniform1f(gl.getUniformLocation(this.particleProg, "uTime"), timeSec);
      gl.uniform1f(gl.getUniformLocation(this.particleProg, "uPixelRatio"), this.dpr);
      gl.uniform1f(gl.getUniformLocation(this.particleProg, "uIs3D"), this.is3D ? 1.0 : 0.0);
      gl.uniform1f(gl.getUniformLocation(this.particleProg, "uPointScale"), pointScale);

      const aSrc = gl.getAttribLocation(this.particleProg, "aSrc");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partSrcBuf);
      gl.enableVertexAttribArray(aSrc);
      gl.vertexAttribPointer(aSrc, 3, gl.FLOAT, false, 0, 0);

      const aDst = gl.getAttribLocation(this.particleProg, "aDst");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partDstBuf);
      gl.enableVertexAttribArray(aDst);
      gl.vertexAttribPointer(aDst, 3, gl.FLOAT, false, 0, 0);

      const aPhase = gl.getAttribLocation(this.particleProg, "aPhase");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partPhaseBuf);
      gl.enableVertexAttribArray(aPhase);
      gl.vertexAttribPointer(aPhase, 1, gl.FLOAT, false, 0, 0);

      const aCol = gl.getAttribLocation(this.particleProg, "aColor");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partColorBuf);
      gl.enableVertexAttribArray(aCol);
      gl.vertexAttribPointer(aCol, 3, gl.FLOAT, false, 0, 0);

      gl.drawArrays(gl.POINTS, 0, this.particleCount);
      gl.disableVertexAttribArray(aSrc);
      gl.disableVertexAttribArray(aDst);
      gl.disableVertexAttribArray(aPhase);
      gl.disableVertexAttribArray(aCol);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    }

    // 3. Draw all lit 3D sphere nodes in 1 draw call
    if (N > 0 && this.nodeProg) {
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.useProgram(this.nodeProg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.nodeProg, "uMVP"), false, this.mvpMat);
      gl.uniform1f(gl.getUniformLocation(this.nodeProg, "uPixelRatio"), this.dpr);
      gl.uniform1f(gl.getUniformLocation(this.nodeProg, "uPointScale"), pointScale);
      gl.uniform1f(gl.getUniformLocation(this.nodeProg, "uIs3D"), this.is3D ? 1.0 : 0.0);

      const aPos = gl.getAttribLocation(this.nodeProg, "aPos");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodePosBuf);
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);

      const aCol = gl.getAttribLocation(this.nodeProg, "aColor");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeColorBuf);
      gl.enableVertexAttribArray(aCol);
      gl.vertexAttribPointer(aCol, 3, gl.FLOAT, false, 0, 0);

      const aSize = gl.getAttribLocation(this.nodeProg, "aSize");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeSizeBuf);
      gl.enableVertexAttribArray(aSize);
      gl.vertexAttribPointer(aSize, 1, gl.FLOAT, false, 0, 0);

      const aHi = gl.getAttribLocation(this.nodeProg, "aHighlight");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeHighlightBuf);
      gl.enableVertexAttribArray(aHi);
      gl.vertexAttribPointer(aHi, 1, gl.FLOAT, false, 0, 0);

      gl.drawArrays(gl.POINTS, 0, N);
      gl.disableVertexAttribArray(aPos);
      gl.disableVertexAttribArray(aCol);
      gl.disableVertexAttribArray(aSize);
      gl.disableVertexAttribArray(aHi);
    }
  }

  private renderCanvas2DFallback(): void {
    const ctx = this.ctx2d;
    const data = this.data!;
    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.fillStyle = "#090b13";
    ctx.fillRect(0, 0, this.width, this.height);

    // Draw edges
    ctx.lineWidth = 0.8;
    const E = data.edgeCount;
    for (let e = 0; e < E; e++) {
      const u = data.edges[e * 2];
      const v = data.edges[e * 2 + 1];
      if (this.screenZ[u] > 1 || this.screenZ[v] > 1) continue;
      ctx.strokeStyle = DISTANCE_PALETTE_CSS[Math.min(data.edgeDistances[e], 5)];
      ctx.globalAlpha = this.edgeAlphas[e * 2];
      ctx.beginPath();
      ctx.moveTo(this.screenX[u], this.screenY[u]);
      ctx.lineTo(this.screenX[v], this.screenY[v]);
      ctx.stroke();
    }

    // Draw nodes
    const N = data.nodeCount;
    for (let i = 0; i < N; i++) {
      if (this.screenZ[i] > 1 || this.screenZ[i] < -1) continue;
      ctx.globalAlpha = this.nodeHighlights[i] < -0.5 ? 0.25 : 0.92;
      ctx.fillStyle = DISTANCE_PALETTE_CSS[Math.min(data.distances[i], 5)];
      ctx.beginPath();
      ctx.arc(this.screenX[i], this.screenY[i], this.screenR[i], 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private renderLabels(): void {
    const ctx = this.ctx2d;
    if (this.gl) {
      ctx.clearRect(0, 0, this.labelCanvas.width, this.labelCanvas.height);
    }
    if (!this.data || !this.showLabels) return;

    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.font = "600 11px ui-sans-serif, system-ui, -apple-system, sans-serif";
    ctx.textBaseline = "middle";

    const placed: [number, number, number, number][] = [];
    const data = this.data;

    const tryDrawLabel = (idx: number, priority: boolean) => {
      if (idx < 0 || idx >= data.nodeCount) return;
      const sz = this.screenZ[idx];
      if (sz < -1 || sz > 1) return;
      const sx = this.screenX[idx];
      const sy = this.screenY[idx];
      if (sx < 16 || sx > this.width - 16 || sy < 16 || sy > this.height - 16) return;

      const rawLabel = data.names[idx] || `${data.pubKeys[idx].slice(0, 8)}…`;
      const label = rawLabel.length > 22 ? rawLabel.slice(0, 21) + "…" : rawLabel;
      let textW = this.labelWidthCache.get(label);
      if (textW === undefined) {
        textW = ctx.measureText(label).width;
        if (this.labelWidthCache.size > 1024) this.labelWidthCache.clear();
        this.labelWidthCache.set(label, textW);
      }
      const r = this.screenR[idx];
      const lx = sx + r + 5;
      const ly = sy;
      const boxX = lx - 4;
      const boxY = ly - 9;
      const boxW = textW + 8;
      const boxH = 18;

      if (!priority) {
        for (let i = 0; i < placed.length; i++) {
          const [px, py, pw, ph] = placed[i];
          if (boxX < px + pw + 4 && boxX + boxW + 4 > px && boxY < py + ph + 2 && boxY + boxH + 2 > py) {
            return;
          }
        }
      }
      placed.push([boxX, boxY, boxW, boxH]);

      ctx.fillStyle = priority ? "rgba(15, 20, 36, 0.88)" : "rgba(10, 14, 26, 0.68)";
      ctx.beginPath();
      ctx.roundRect(boxX, boxY, boxW, boxH, 5);
      ctx.fill();
      if (priority) {
        ctx.strokeStyle = DISTANCE_PALETTE_CSS[Math.min(data.distances[idx], 5)];
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.fillStyle = priority ? "#ffffff" : "rgba(235, 242, 255, 0.9)";
      ctx.fillText(label, lx, ly + 0.5);
    };

    if (this.hoveredIndex >= 0) tryDrawLabel(this.hoveredIndex, true);
    if (this.selectedIndex >= 0 && this.selectedIndex !== this.hoveredIndex) {
      tryDrawLabel(this.selectedIndex, true);
    }
    if (data.rootIndex !== this.hoveredIndex && data.rootIndex !== this.selectedIndex) {
      tryDrawLabel(data.rootIndex, true);
    }

    const maxAmbient = this.width < 640 ? 12 : 24;
    for (let i = 0; i < this.topLabelIndices.length && placed.length < maxAmbient; i++) {
      const idx = this.topLabelIndices[i];
      if (idx === this.hoveredIndex || idx === this.selectedIndex || idx === data.rootIndex) continue;
      if (this.hoveredIndex >= 0 && !this.neighborsOfHovered.has(idx)) continue;
      tryDrawLabel(idx, false);
    }

    ctx.restore();
  }

  private startLoop(): void {
    const frame = (now: number) => {
      if (this.destroyed) return;
      this.rafId = requestAnimationFrame(frame);
      if (!this.data) return;

      const cameraMoving =
        this.animatingCamera ||
        this.dragging ||
        (this.is3D && this.autoRotate && this.hoveredIndex === -1);

      if (cameraMoving || this.gpuBuffersDirty || this.labelsDirty) {
        this.updateCameraMatrix();
        this.projectNodes();
        this.labelsDirty = true;
      }

      if (this.gl) {
        this.renderWebGL((now - this.startTime) * 0.001);
        if (this.labelsDirty) {
          this.renderLabels();
          this.labelsDirty = false;
        }
      } else if (this.labelsDirty) {
        this.renderCanvas2DFallback();
        this.renderLabels();
        this.labelsDirty = false;
      }

      this.fpsFrames++;
      if (now - this.fpsLastCheck >= 600) {
        const fps = Math.round((this.fpsFrames * 1000) / (now - this.fpsLastCheck));
        this.fpsFrames = 0;
        this.fpsLastCheck = now;
        this.callbacks.onFps?.(fps);
      }
    };
    this.rafId = requestAnimationFrame(frame);
  }

  private bindEvents(): void {
    const el = this.labelCanvas;

    const onPointerDown = (e: PointerEvent) => {
      this.dragging = true;
      this.dragMoved = false;
      this.dragButton = e.button;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.autoRotate = false;
      this.animatingCamera = false;
      el.setPointerCapture(e.pointerId);
    };

    const onPointerMove = (e: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      if (this.dragging) {
        const dx = e.clientX - this.lastPointerX;
        const dy = e.clientY - this.lastPointerY;
        if (Math.abs(dx) + Math.abs(dy) > 2) this.dragMoved = true;
        this.lastPointerX = e.clientX;
        this.lastPointerY = e.clientY;

        if (!this.is3D || this.dragButton === 2 || e.shiftKey) {
          // Pan
          const panScale = this.distance * 0.0014;
          if (this.is3D) {
            const cy = Math.cos(this.yaw);
            const sy = Math.sin(this.yaw);
            this.targetX -= (dx * cy) * panScale;
            this.targetZ += (dx * sy) * panScale;
            this.targetY += dy * panScale;
          } else {
            this.targetX -= dx * panScale * 1.1;
            this.targetY += dy * panScale * 1.1;
          }
        } else {
          // 3D Orbit
          this.yaw -= dx * 0.0065;
          this.pitch = Math.max(-1.45, Math.min(1.45, this.pitch + dy * 0.0065));
        }
        return;
      }

      const hit = this.pickNode(x, y);
      if (hit !== this.hoveredIndex) {
        this.hoveredIndex = hit;
        el.style.cursor = hit >= 0 ? "pointer" : "grab";
        this.rebuildHighlights();
        this.callbacks.onHoverNode?.(hit, x, y);
      } else if (hit >= 0) {
        this.callbacks.onHoverNode?.(hit, x, y);
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      const wasMoved = this.dragMoved;
      this.dragging = false;
      try {
        el.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      if (!wasMoved) {
        const rect = el.getBoundingClientRect();
        const hit = this.pickNode(e.clientX - rect.left, e.clientY - rect.top);
        if (hit >= 0) {
          this.selectedIndex = hit;
          this.rebuildHighlights();
          this.callbacks.onClickNode?.(hit);
        }
      }
    };

    const onDoubleClick = (e: MouseEvent) => {
      const rect = el.getBoundingClientRect();
      const hit = this.pickNode(e.clientX - rect.left, e.clientY - rect.top);
      if (hit >= 0) {
        this.focusNode(hit);
        this.callbacks.onDoubleClickNode?.(hit);
      }
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      this.animatingCamera = false;
      const factor = Math.exp(e.deltaY * 0.0012);
      this.distance = Math.max(35, Math.min(2800, this.distance * factor));
      this.labelsDirty = true;
    };

    const onContextMenu = (e: MouseEvent) => e.preventDefault();
    const onPointerLeave = () => {
      if (this.hoveredIndex !== -1) {
        this.hoveredIndex = -1;
        this.rebuildHighlights();
        this.callbacks.onHoverNode?.(-1, 0, 0);
      }
    };

    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointerup", onPointerUp);
    el.addEventListener("dblclick", onDoubleClick);
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("contextmenu", onContextMenu);
    el.addEventListener("pointerleave", onPointerLeave);

    this.unbindEvents = () => {
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointerup", onPointerUp);
      el.removeEventListener("dblclick", onDoubleClick);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("contextmenu", onContextMenu);
      el.removeEventListener("pointerleave", onPointerLeave);
    };
  }

  private unbindEvents: () => void = () => {};

  destroy(): void {
    this.destroyed = true;
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.unbindEvents();
    if (this.gl) {
      const gl = this.gl;
      for (const b of [
        this.nodePosBuf,
        this.nodeColorBuf,
        this.nodeSizeBuf,
        this.nodeHighlightBuf,
        this.edgePosBuf,
        this.edgeColorBuf,
        this.edgeAlphaBuf,
        this.partSrcBuf,
        this.partDstBuf,
        this.partPhaseBuf,
        this.partColorBuf,
      ]) {
        if (b) gl.deleteBuffer(b);
      }
      if (this.nodeProg) gl.deleteProgram(this.nodeProg);
      if (this.edgeProg) gl.deleteProgram(this.edgeProg);
      if (this.particleProg) gl.deleteProgram(this.particleProg);
    }
  }
}
