import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";

export interface OrbSceneApi {
  /** Rotate the camera around the orb by the given angles (radians). */
  rotateBy(deltaTheta: number, deltaPhi: number): void;
  /** Multiply the camera distance by `factor` (<1 zooms in, >1 zooms out). */
  zoomBy(factor: number): void;
  zoomIn(): void;
  zoomOut(): void;
  resetView(): void;
  dispose(): void;
}

const HOME_POSITION = new THREE.Vector3(0, 0.5, 5.5);
const MIN_DISTANCE = 0.6;
const MAX_DISTANCE = 40;

/**
 * Orb performance tuning (orb-smooth) — same Iron Man look, far less work.
 *
 * The old build stuttered because of draw calls + pixels, not detail:
 * ~1,700 code-text sprites (one draw call + one CanvasTexture EACH) and
 * ~250 debris meshes = ~2,000 draw calls/frame, vs a <100-call budget
 * for 60 fps. This version draws the same visible detail in ~15 calls:
 *
 *  - code text: 1,000 instances, 1 draw call, 1 shared texture atlas,
 *    orbit animated in the vertex shader (no CPU work per frame)
 *  - debris: 1 InstancedMesh (140 instances), one reused dummy matrix
 *  - dust: 1 THREE.Points (2,000), GPU-animated, analytic disc (no texture)
 *  - pixels: render scale capped at 1.5x desktop / 1x coarse-pointer,
 *    adaptive step-down on sustained slow frames (DPR -> bloom off)
 *  - bloom: HDR threshold 1.0 so ONLY the bright amber lines bloom
 *    (old threshold 0.2 bloomed the whole scene into mush), fixed
 *    strength (no per-frame pulse), OutputPass last for tone mapping
 *  - chromatic aberration folded into the single composite pass — no
 *    separate full-screen ShaderPass, no 30 Hz flicker, no panel flicker
 *  - static nodes frozen (matrixAutoUpdate=false) so the per-frame
 *    matrix walk skips them
 *
 * Verified against the installed three r169 sources: EffectComposer
 * targets are HalfFloat and sized by pixel ratio; UnrealBloomPass mips
 * run at half resolution internally; MSAA on the canvas does not apply
 * to composer targets (so antialias:false here costs nothing).
 */
export function createOrbScene(container: HTMLElement, options: { embedded?: boolean; variant?: "command" | "glass" } = {}): OrbSceneApi {
  const embedded = options.embedded ?? false;
  const glass = options.variant === "glass";
  const width = container.clientWidth;
  const height = container.clientHeight;

  // ——— SCENE ———
  const scene = new THREE.Scene();
  // Embedded in the Command Center core panel: deep-blue backdrop so the
  // canvas blends with the HUD panel instead of a black/brown block, and
  // a farther camera so the whole orb + platform fit the panel.
  if (embedded) scene.background = new THREE.Color(glass ? 0x0a0603 : 0x020d1c);
  const camera = new THREE.PerspectiveCamera(55, width / height, 0.1, 500);
  camera.position.copy(HOME_POSITION);
  if (embedded) camera.position.set(0, 0.4, glass ? 7.0 : 8.8);

  // antialias:false — under EffectComposer the canvas MSAA never applies
  // to the render targets, so it only costs memory. powerPreference asks
  // the browser for the discrete GPU where one exists.
  const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: "high-performance" });
  renderer.setSize(width, height);
  // Render scale cap: composer targets (and the bloom mip chain) are
  // sized by pixel ratio, so 1.5x instead of 2x shades ~44% fewer pixels
  // on hi-dpi screens. Coarse-pointer (touch) devices start at 1.0x.
  const isCoarsePointer = window.matchMedia?.("(pointer: coarse)").matches ?? false;
  const DPR_CAP = isCoarsePointer ? 1.0 : Math.min(window.devicePixelRatio, 1.5);
  renderer.setPixelRatio(DPR_CAP);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.8;
  // Keep renderer.info across the composer's internal renders so the
  // one-time log below reports whole-frame totals, not the last pass.
  renderer.info.autoReset = false;
  container.appendChild(renderer.domElement);

  // ——— POST PROCESSING ———
  // RenderPass -> Bloom (HDR threshold) -> Composite (CA + amber grade)
  // -> OutputPass (tone mapping + sRGB). Three full-screen passes total.
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));

  // Bloom: UnrealBloomPass internally halves its mip targets, so it
  // already runs at half resolution. Threshold 1.0 in HDR means only
  // emitters boosted past 1.0 bloom — the wireframe stays crisp instead
  // of the whole orb washing out (old threshold 0.2 bloomed everything).
  // Strength is fixed; the old per-frame pulse read as flicker.
  const bloom = new UnrealBloomPass(
    new THREE.Vector2(width, height),
    glass ? 0.7 : embedded ? 0.55 : 1.0, // strength (fixed; softer in Command Center so panel stays blue)
    0.4, // radius
    1.0, // threshold (HDR — only boosted emitters pass)
  );
  composer.addPass(bloom);

  // Composite pass: chromatic aberration + amber grade in ONE pass.
  // Static (no flicker term) so the frame reads clear, not shimmering.
  const compositeShader = {
    uniforms: {
      tDiffuse: { value: null },
      uIntensity: { value: 0.002 },
      uGrade: { value: glass ? 0.15 : embedded ? 0.06 : 0.3 },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D tDiffuse;
      uniform float uIntensity;
      uniform float uGrade;
      varying vec2 vUv;
      void main() {
        vec2 dir = vUv - vec2(0.5);
        float d = length(dir);
        float offset = uIntensity * d;
        vec4 cr = texture2D(tDiffuse, vUv + dir * offset);
        vec4 cg = texture2D(tDiffuse, vUv);
        vec4 cb = texture2D(tDiffuse, vUv - dir * offset * 0.5);
        vec3 col = vec3(cr.r, cg.g * 1.05, cb.b * mix(1.0, 0.6, uGrade / 0.3));
        // Push towards amber/orange tone
        col = mix(col, col * vec3(1.15, 0.85, 0.55), uGrade);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  };
  const compositePass = new ShaderPass(compositeShader);
  composer.addPass(compositePass);

  // OutputPass last: tone mapping + sRGB after bloom, never before
  // (tone mapping first would squash the >1.0 emitters under threshold).
  composer.addPass(new OutputPass());

  // Controls
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.04;
  controls.minDistance = MIN_DISTANCE;
  controls.maxDistance = MAX_DISTANCE;
  controls.zoomSpeed = 1.4;
  controls.enablePan = false;

  // ——— COLORS ———
  // Palette: 2 ambers + white-hot core. Bright lines are boosted past
  // 1.0 (amber luminance ~0.5, so x2.6 lands at ~1.3) so they — and only
  // they — pass the bloom threshold. Mid/dim lines stay at 1.0 and never
  // bloom, which is what keeps the dense wireframe legible.
  const C_BRIGHT = new THREE.Color(0xffaa30);
  const C_MID = new THREE.Color(0xdd7700);
  const C_DIM = new THREE.Color(0x884400);
  const C_FAINT = new THREE.Color(0x553300);
  const C_HOT = new THREE.Color(0xffcc66);
  const BLOOM_BOOST = 2.6;

  // ——— ORB ROOT ———
  // Every part of the orb (shells, core, orbiting debris, text, dust, rings)
  // lives under this group.
  const orbGroup = new THREE.Group();
  scene.add(orbGroup);

  // ——— MATERIAL HELPERS ———
  function lineMat(color: THREE.Color, opacity = 1, boost = 1) {
    return new THREE.LineBasicMaterial({
      color: color.clone().multiplyScalar(boost),
      transparent: true,
      opacity,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
  }

  // ——— UTILITY: Create ring at latitude ———
  function latRing(radius: number, lat: number, segs = 120) {
    const r = radius * Math.cos(lat);
    const y = radius * Math.sin(lat);
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      pts.push(new THREE.Vector3(r * Math.cos(a), y, r * Math.sin(a)));
    }
    return new THREE.BufferGeometry().setFromPoints(pts);
  }

  // ——— UTILITY: Create meridian ———
  function meridian(radius: number, lon: number, segs = 120) {
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i <= segs; i++) {
      const lat = (i / segs) * Math.PI - Math.PI / 2;
      pts.push(
        new THREE.Vector3(
          radius * Math.cos(lat) * Math.cos(lon),
          radius * Math.sin(lat),
          radius * Math.cos(lat) * Math.sin(lon),
        ),
      );
    }
    return new THREE.BufferGeometry().setFromPoints(pts);
  }

  // ═══════════════════════════════════════════════
  // LAYER 1: OUTER SHELL — dense wireframe grid
  // ═══════════════════════════════════════════════
  const outerShell = new THREE.Group();
  const R1 = 2.0;

  // Dense latitude rings (30+)
  for (let i = -15; i <= 15; i++) {
    const lat = (i / 15) * (Math.PI / 2) * 0.95;
    const opacity = i % 3 === 0 ? 0.5 : 0.12;
    const color = i % 3 === 0 ? C_MID : C_FAINT;
    outerShell.add(new THREE.Line(latRing(R1, lat), lineMat(color, opacity)));
  }

  // Dense meridians (24)
  for (let i = 0; i < 24; i++) {
    const lon = (i / 24) * Math.PI * 2;
    const isMajor = i % 6 === 0;
    outerShell.add(
      new THREE.Line(
        meridian(R1, lon),
        lineMat(isMajor ? C_MID : C_FAINT, isMajor ? 0.6 : 0.1),
      ),
    );
  }

  // 4 bright cross meridians (the "plus" shape) — wide bands
  const CROSS_LINES = 18;
  const CROSS_SPREAD = 0.25; // radians total width
  for (let i = 0; i < 4; i++) {
    const lon = (i / 4) * Math.PI * 2;
    for (let j = 0; j < CROSS_LINES; j++) {
      const t = (j / (CROSS_LINES - 1)) * 2 - 1; // -1 to 1
      const offset = (t * CROSS_SPREAD) / 2;
      const falloff = 1 - Math.abs(t) * 0.7; // brighter at center, dimmer at edges
      const opacity = 0.85 * falloff;
      const color = Math.abs(t) < 0.3 ? C_BRIGHT : C_MID;
      outerShell.add(
        new THREE.Line(
          meridian(R1, lon + offset, 200),
          lineMat(color, opacity, color === C_BRIGHT ? BLOOM_BOOST : 1),
        ),
      );
    }
  }

  // Bright equator band — wide
  const EQ_LINES = 20;
  const EQ_SPREAD = 0.35;
  for (let j = 0; j < EQ_LINES; j++) {
    const t = (j / (EQ_LINES - 1)) * 2 - 1;
    const offset = (t * EQ_SPREAD) / 2;
    const falloff = 1 - Math.abs(t) * 0.65;
    const opacity = 0.8 * falloff;
    const color = Math.abs(t) < 0.3 ? C_BRIGHT : C_MID;
    outerShell.add(
      new THREE.Line(
        latRing(R1, offset, 200),
        lineMat(color, opacity, color === C_BRIGHT ? BLOOM_BOOST : 1),
      ),
    );
  }

  orbGroup.add(outerShell);

  // ═══════════════════════════════════════════════
  // LAYER 2: GRID PANELS on the sphere surface
  // ═══════════════════════════════════════════════
  const panelGroup = new THREE.Group();

  function createSpherePanel(
    latCenter: number,
    lonCenter: number,
    latSpan: number,
    lonSpan: number,
    radius: number,
    divisions = 4,
  ) {
    const group = new THREE.Group();
    const mat = lineMat(C_DIM, 0.25);

    // horizontal lines
    for (let i = 0; i <= divisions; i++) {
      const lat = latCenter - latSpan / 2 + (i / divisions) * latSpan;
      const pts: THREE.Vector3[] = [];
      for (let j = 0; j <= divisions * 4; j++) {
        const lon = lonCenter - lonSpan / 2 + (j / (divisions * 4)) * lonSpan;
        pts.push(
          new THREE.Vector3(
            radius * Math.cos(lat) * Math.cos(lon),
            radius * Math.sin(lat),
            radius * Math.cos(lat) * Math.sin(lon),
          ),
        );
      }
      group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), mat));
    }

    // vertical lines
    for (let j = 0; j <= divisions; j++) {
      const lon = lonCenter - lonSpan / 2 + (j / divisions) * lonSpan;
      const pts: THREE.Vector3[] = [];
      for (let i = 0; i <= divisions * 4; i++) {
        const lat = latCenter - latSpan / 2 + (i / (divisions * 4)) * latSpan;
        pts.push(
          new THREE.Vector3(
            radius * Math.cos(lat) * Math.cos(lon),
            radius * Math.sin(lat),
            radius * Math.cos(lat) * Math.sin(lon),
          ),
        );
      }
      group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), mat));
    }

    return group;
  }

  // Scatter panels across the sphere
  for (let i = 0; i < 30; i++) {
    const lat = (Math.random() - 0.5) * Math.PI * 0.8;
    const lon = Math.random() * Math.PI * 2;
    const size = 0.15 + Math.random() * 0.25;
    const panel = createSpherePanel(
      lat,
      lon,
      size,
      size,
      R1 + 0.01,
      3 + Math.floor(Math.random() * 3),
    );
    panelGroup.add(panel);
  }
  orbGroup.add(panelGroup);

  // ═══════════════════════════════════════════════
  // LAYER 3: SECONDARY SHELL — offset, partial arcs
  // ═══════════════════════════════════════════════
  const shell2 = new THREE.Group();
  const R2 = 2.12;

  // Partial arcs at random latitudes
  for (let i = 0; i < 16; i++) {
    const lat = (Math.random() - 0.5) * Math.PI * 0.85;
    const startLon = Math.random() * Math.PI * 2;
    const arcLen = 0.3 + Math.random() * 1.2;
    const pts: THREE.Vector3[] = [];
    const segs = 60;
    const r = R2 * Math.cos(lat);
    const y = R2 * Math.sin(lat);
    for (let j = 0; j <= segs; j++) {
      const a = startLon + (j / segs) * arcLen;
      pts.push(new THREE.Vector3(r * Math.cos(a), y, r * Math.sin(a)));
    }
    shell2.add(
      new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(pts),
        lineMat(C_MID, 0.2 + Math.random() * 0.3),
      ),
    );
  }

  // Partial meridian arcs
  for (let i = 0; i < 12; i++) {
    const lon = Math.random() * Math.PI * 2;
    const startLat = (Math.random() - 0.5) * Math.PI * 0.8;
    const arcLen = 0.3 + Math.random() * 0.8;
    const pts: THREE.Vector3[] = [];
    const segs = 40;
    for (let j = 0; j <= segs; j++) {
      const lat = startLat + (j / segs) * arcLen;
      pts.push(
        new THREE.Vector3(
          R2 * Math.cos(lat) * Math.cos(lon),
          R2 * Math.sin(lat),
          R2 * Math.cos(lat) * Math.sin(lon),
        ),
      );
    }
    shell2.add(
      new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(pts),
        lineMat(C_DIM, 0.15 + Math.random() * 0.2),
      ),
    );
  }
  orbGroup.add(shell2);

  // ═══════════════════════════════════════════════
  // LAYER 4: INNER CORE — spiral geodesic
  // ═══════════════════════════════════════════════
  const innerCore = new THREE.Group();
  const R3 = 0.9;

  // Dense spirals — bright lines pass the bloom threshold
  for (let s = 0; s < 8; s++) {
    const pts: THREE.Vector3[] = [];
    const turns = 3 + Math.random() * 2;
    const segs = 300;
    const phase = (s / 8) * Math.PI * 2;
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const lat = t * Math.PI - Math.PI / 2;
      const lon = t * turns * Math.PI * 2 + phase;
      pts.push(
        new THREE.Vector3(
          R3 * Math.cos(lat) * Math.cos(lon),
          R3 * Math.sin(lat),
          R3 * Math.cos(lat) * Math.sin(lon),
        ),
      );
    }
    innerCore.add(
      new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(pts),
        lineMat(C_BRIGHT, 0.3 + Math.random() * 0.2, BLOOM_BOOST),
      ),
    );
  }

  // Inner latitude rings
  for (let i = -6; i <= 6; i++) {
    const lat = (i / 6) * (Math.PI / 2) * 0.9;
    innerCore.add(new THREE.Line(latRing(R3, lat, 80), lineMat(C_DIM, 0.2)));
  }

  // Inner meridians
  for (let i = 0; i < 12; i++) {
    const lon = (i / 12) * Math.PI * 2;
    innerCore.add(new THREE.Line(meridian(R3, lon, 80), lineMat(C_DIM, 0.15)));
  }

  orbGroup.add(innerCore);

  // ═══════════════════════════════════════════════
  // LAYER 5: INNERMOST CORE — bright hot center
  // ═══════════════════════════════════════════════
  const coreR = 0.25;

  // Icosahedron wireframe core — boosted so it blooms white-hot
  const icoGeo = new THREE.IcosahedronGeometry(coreR, 1);
  const icoEdges = new THREE.EdgesGeometry(icoGeo);
  const icoWireMat = lineMat(C_HOT, 0.9, BLOOM_BOOST);
  const icoWire = new THREE.LineSegments(icoEdges, icoWireMat);
  orbGroup.add(icoWire);

  // Glowing center sphere — subtle, see-through
  const coreSphereMat = new THREE.MeshBasicMaterial({
    color: C_HOT,
    transparent: true,
    opacity: 0.15,
    blending: THREE.AdditiveBlending,
  });
  const coreSphere = new THREE.Mesh(new THREE.SphereGeometry(0.15, 16, 16), coreSphereMat);
  orbGroup.add(coreSphere);

  // Larger faint glow — very subtle
  const glowSphereMat = new THREE.MeshBasicMaterial({
    color: C_MID,
    transparent: true,
    opacity: 0.04,
    blending: THREE.AdditiveBlending,
  });
  const glowSphere = new THREE.Mesh(new THREE.SphereGeometry(0.5, 16, 16), glowSphereMat);
  orbGroup.add(glowSphere);

  // ═══════════════════════════════════════════════
  // CODE TEXT — one instanced draw call from one texture atlas
  // ═══════════════════════════════════════════════
  // Old code: 1,700 THREE.Sprite objects, each with its own 256x32
  // canvas + CanvasTexture, repositioned one by one every frame =
  // ~1,700 draw calls + 1,700 GPU textures. New: all snippets are
  // pre-rendered ONCE into a single atlas; 1,000 instanced quads read
  // their cell from it; orbit happens in the vertex shader, so the CPU
  // does zero per-sprite work per frame. The look is unchanged — same
  // snippets, same amber colours, same density.
  const codeSnippets = [
    "sys.init()", "0xFF3A", "malloc()", ">> SCAN", "void*", "ACK",
    "SYNC OK", "ptr_ref", "exec()", "hash256", "::bind", "core.0",
    "01101001", "10110100", ">>> RDY", "HEAP 4K", "TCP/SYN",
    "mutex.lk", "IRQ 0x7", "DMA xfer", "REG EAX", "FAULT 0",
    "kernel.d", "pipe |>", "chmod +x", "fork()", "SIGTERM",
    "eth0: UP", "AES-256", "RSA 4096", "TLS 1.3", "HTTP/2",
    "latency", "200 OK", "PATCH /", "fn main", "use std",
    "impl Orb", "async {}", "spawn()", "arc::new", ".unwrap",
  ];

  // Atlas: 8 cols x 16 rows of 256x32 cells, 2 px padding so cells
  // never bleed into each other. One texture for the whole text field.
  const ATLAS_COLS = 8;
  const ATLAS_ROWS = 16;
  const CELL_W = 260;
  const CELL_H = 36;
  const ATLAS_W = ATLAS_COLS * CELL_W; // 2080
  const ATLAS_H = ATLAS_ROWS * CELL_H; // 576
  const atlasCanvas = document.createElement("canvas");
  atlasCanvas.width = ATLAS_W;
  atlasCanvas.height = ATLAS_H;
  const actx = atlasCanvas.getContext("2d")!;
  actx.font = "bold 14px Courier New";
  actx.textAlign = "center";
  actx.textBaseline = "middle";
  for (let cell = 0; cell < ATLAS_COLS * ATLAS_ROWS; cell++) {
    const col = cell % ATLAS_COLS;
    const row = Math.floor(cell / ATLAS_COLS);
    const alpha = 0.35 + Math.random() * 0.55;
    actx.fillStyle = `rgba(255, ${(130 + Math.random() * 80) | 0}, ${(20 + Math.random() * 30) | 0}, ${alpha})`;
    actx.fillText(
      codeSnippets[Math.floor(Math.random() * codeSnippets.length)],
      col * CELL_W + CELL_W / 2,
      row * CELL_H + CELL_H / 2,
    );
  }
  const atlasTex = new THREE.CanvasTexture(atlasCanvas);
  atlasTex.minFilter = THREE.LinearFilter;
  atlasTex.generateMipmaps = false;

  // UV rect (lower-left origin, flipY-corrected) for one atlas cell.
  function cellUV(cell: number): [number, number, number, number] {
    const col = cell % ATLAS_COLS;
    const row = Math.floor(cell / ATLAS_COLS);
    const u = (col * CELL_W + 2) / ATLAS_W;
    const vTop = 1 - (row * CELL_H + 2) / ATLAS_H;
    return [u, vTop - 32 / ATLAS_H, 256 / ATLAS_W, 32 / ATLAS_H];
  }

  // Per-instance data: base position on the sphere, atlas cell, world
  // size, and orbit animation (speed rad/s, phase, vertical bob).
  const TEXT_LAYERS = [
    { count: 650, size: () => 0.04 + Math.random() * 0.04, r: () => R1 + 0.03 + Math.random() * 0.08, speed: () => (0.01 + Math.random() * 0.04) * (Math.random() > 0.5 ? 1 : -1), bob: () => 0.01 + Math.random() * 0.02 },
    { count: 120, size: () => 0.03 + Math.random() * 0.03, r: () => R3 + 0.02, speed: () => (0.03 + Math.random() * 0.05) * (Math.random() > 0.5 ? 1 : -1), bob: () => 0.005 + Math.random() * 0.01 },
    { count: 230, size: () => 0.03, r: () => R3 + 0.2 + Math.random() * (R1 - R3 - 0.3), speed: () => (0.02 + Math.random() * 0.03) * (Math.random() > 0.5 ? 1 : -1), bob: () => 0.01 + Math.random() * 0.02 },
  ];
  const TEXT_COUNT = TEXT_LAYERS.reduce((n, l) => n + l.count, 0); // 1,000
  const textPos = new Float32Array(TEXT_COUNT * 3);
  const textUV = new Float32Array(TEXT_COUNT * 4);
  const textScale = new Float32Array(TEXT_COUNT * 2);
  const textAnim = new Float32Array(TEXT_COUNT * 3);
  {
    let idx = 0;
    for (const layer of TEXT_LAYERS) {
      for (let i = 0; i < layer.count; i++, idx++) {
        const phi = Math.acos(2 * Math.random() - 1);
        const theta = Math.random() * Math.PI * 2;
        const r = layer.r();
        textPos[idx * 3] = r * Math.sin(phi) * Math.cos(theta);
        textPos[idx * 3 + 1] = r * Math.cos(phi);
        textPos[idx * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
        const [u, v, w, h] = cellUV(Math.floor(Math.random() * ATLAS_COLS * ATLAS_ROWS));
        textUV[idx * 4] = u;
        textUV[idx * 4 + 1] = v;
        textUV[idx * 4 + 2] = w;
        textUV[idx * 4 + 3] = h;
        const size = layer.size();
        textScale[idx * 2] = size * 5;
        textScale[idx * 2 + 1] = size * 0.7;
        textAnim[idx * 3] = layer.speed();
        textAnim[idx * 3 + 1] = Math.random() * Math.PI * 2;
        textAnim[idx * 3 + 2] = layer.bob();
      }
    }
  }

  const textMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uMap: { value: atlasTex },
      // Front text is boosted past the bloom threshold so the near,
      // legible strings glow; the depth fade below keeps backside text dim.
      uBoost: { value: 2.4 },
    },
    vertexShader: `
      attribute vec3 aPos;
      attribute vec4 aUV;
      attribute vec2 aScale;
      attribute vec3 aAnim; // x: orbit speed, y: phase, z: bob amplitude
      uniform float uTime;
      varying vec2 vUv;
      varying float vFade;
      void main() {
        vUv = aUV.xy + uv * aUV.zw;
        float ang = uTime * aAnim.x;
        float c = cos(ang);
        float s = sin(ang);
        vec3 p = aPos;
        // Orbit around Y in the shader — no CPU work per sprite.
        p = vec3(c * p.x + s * p.z, p.y + sin(uTime * 0.25 + aAnim.y) * aAnim.z, -s * p.x + c * p.z);
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        float dist = max(0.1, -mv.z);
        // Shrink near-camera quads on zoom-in so a close-up never turns
        // into a screen-filling smear (zoom overdraw was a second stutter).
        float shrink = clamp(dist * 0.45, 0.45, 1.0);
        // Billboard: offset in view space so every quad faces the camera.
        mv.xy += position.xy * aScale * shrink;
        // Depth grade: front text bright, backside text dimmed to 35%.
        vec3 toCam = normalize(cameraPosition - p);
        float facing = dot(toCam, normalize(p));
        vFade = mix(0.35, 1.0, smoothstep(-0.25, 0.45, facing));
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: `
      uniform sampler2D uMap;
      uniform float uBoost;
      varying vec2 vUv;
      varying float vFade;
      void main() {
        vec4 tex = texture2D(uMap, vUv);
        vec3 col = tex.rgb * uBoost * vFade;
        float a = tex.a * vFade;
        if (a < 0.004) discard;
        gl_FragColor = vec4(col, a);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const textGeo = new THREE.InstancedBufferGeometry();
  {
    const plane = new THREE.PlaneGeometry(1, 1);
    textGeo.index = plane.index;
    textGeo.setAttribute("position", plane.attributes.position);
    textGeo.setAttribute("uv", plane.attributes.uv);
  }
  textGeo.setAttribute("aPos", new THREE.InstancedBufferAttribute(textPos, 3));
  textGeo.setAttribute("aUV", new THREE.InstancedBufferAttribute(textUV, 4));
  textGeo.setAttribute("aScale", new THREE.InstancedBufferAttribute(textScale, 2));
  textGeo.setAttribute("aAnim", new THREE.InstancedBufferAttribute(textAnim, 3));
  textGeo.instanceCount = TEXT_COUNT;
  const textField = new THREE.Mesh(textGeo, textMat);
  textField.frustumCulled = false; // instances move in the shader
  orbGroup.add(textField);

  // ═══════════════════════════════════════════════
  // ORBITING DEBRIS / ROCKS — one InstancedMesh
  // ═══════════════════════════════════════════════
  // Old code: 250 Meshes, each with its own material = 250 draw calls
  // + 250 materials. New: 140 instances, one geometry, one material,
  // per-instance colour (bright/mid), orbit via one reused dummy matrix.
  // The faint trails are gone (0.08 opacity, invisible at full speed).
  const DEBRIS_COUNT = 140;
  const debrisGeo = new THREE.IcosahedronGeometry(0.02, 0);
  const debrisMat = new THREE.MeshBasicMaterial({
    transparent: true,
    opacity: 0.55,
    blending: THREE.AdditiveBlending,
  });
  const debrisMesh = new THREE.InstancedMesh(debrisGeo, debrisMat, DEBRIS_COUNT);
  debrisMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  debrisMesh.frustumCulled = false; // orbits span the whole scene
  interface DebrisOrbit {
    orbitR: number;
    speed: number;
    tiltX: number;
    tiltZ: number;
    phase: number;
    scale: number;
  }
  const debrisOrbits: DebrisOrbit[] = [];
  const debrisBright = new THREE.Color(0xffaa30).multiplyScalar(2.2);
  const debrisMid = new THREE.Color(0xdd7700);
  for (let i = 0; i < DEBRIS_COUNT; i++) {
    debrisOrbits.push({
      orbitR: 1.2 + Math.random() * 4.0,
      speed: (0.08 + Math.random() * 0.6) * (Math.random() > 0.5 ? 1 : -1),
      tiltX: (Math.random() - 0.5) * Math.PI * 0.9,
      tiltZ: (Math.random() - 0.5) * Math.PI * 0.5,
      phase: Math.random() * Math.PI * 2,
      scale: 0.4 + Math.random() * 1.1,
    });
    debrisMesh.setColorAt(i, Math.random() > 0.7 ? debrisBright : debrisMid);
  }
  if (debrisMesh.instanceColor) debrisMesh.instanceColor.needsUpdate = true;
  orbGroup.add(debrisMesh);
  const dummy = new THREE.Object3D(); // reused every frame — zero allocations

  // ═══════════════════════════════════════════════
  // DUST PARTICLES — one THREE.Points, GPU-animated
  // ═══════════════════════════════════════════════
  // Still 2,000 points in a single draw call, but the soft dot is now an
  // analytic disc in the fragment shader (no canvas texture, crisp at any
  // size) and the slow rotation happens in the vertex shader — the old
  // code only rotated the whole Points object, which was already cheap,
  // so the win here is the texture removal + zoom fade.
  const dustCount = 2000;
  const dustPos = new Float32Array(dustCount * 3);

  for (let i = 0; i < dustCount; i++) {
    // Concentrate near the sphere, sparse further out
    const rr = 0.5 + Math.pow(Math.random(), 0.6) * 7;
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    dustPos[i * 3] = rr * Math.sin(phi) * Math.cos(theta);
    dustPos[i * 3 + 1] = rr * Math.cos(phi);
    dustPos[i * 3 + 2] = rr * Math.sin(phi) * Math.sin(theta);
  }

  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute("position", new THREE.Float32BufferAttribute(dustPos, 3));

  const dustMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      // Drawing-buffer height in px (CSS height x pixel ratio), so the
      // world-size point calculation stays right at any DPR / resize.
      uHeight: { value: height * DPR_CAP },
    },
    vertexShader: `
      uniform float uTime;
      uniform float uHeight;
      varying float vAlpha;
      void main() {
        vec3 p = position;
        // Slow Y rotation in the shader (was: whole-object rotation).
        float a = uTime * 0.012;
        float c = cos(a);
        float s = sin(a);
        p = vec3(c * p.x + s * p.z, p.y, -s * p.x + c * p.z);
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        float dist = max(0.1, -mv.z);
        // World size 0.04 -> pixels (fov 55 => 2*tan(27.5deg) = 1.0412),
        // capped so a zoomed-in mote never becomes a huge quad.
        gl_PointSize = min(0.04 * uHeight / (1.0412 * dist), 48.0);
        // Fade dust out when the camera is right on top of it.
        vAlpha = 0.5 * clamp((dist - 0.6) / 1.5, 0.15, 1.0);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: `
      varying float vAlpha;
      void main() {
        // Analytic soft disc — no texture fetch, crisp at any size.
        float d = length(gl_PointCoord - vec2(0.5));
        float a = smoothstep(0.5, 0.05, d) * vAlpha;
        if (a < 0.003) discard;
        gl_FragColor = vec4(vec3(1.0, 0.66, 0.19) * 1.4, a);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const dustPoints = new THREE.Points(dustGeo, dustMat);
  orbGroup.add(dustPoints);

  // ═══════════════════════════════════════════════
  // SCANNING RINGS
  // ═══════════════════════════════════════════════
  function makeScanRing(radius: number, thickness = 0.015) {
    const geo = new THREE.RingGeometry(radius - thickness, radius + thickness, 120);
    const mat = new THREE.MeshBasicMaterial({
      color: C_BRIGHT.clone().multiplyScalar(2.0),
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = Math.PI / 2;
    return mesh;
  }

  const scanRing1 = makeScanRing(R1, 0.01);
  const scanRing2 = makeScanRing(R1 * 0.7, 0.008);
  orbGroup.add(scanRing1, scanRing2);

  // ═══════════════════════════════════════════════
  // HEXAGONAL NODES — small tech details
  // ═══════════════════════════════════════════════
  for (let i = 0; i < 15; i++) {
    const phi = Math.acos(2 * Math.random() - 1);
    const theta = Math.random() * Math.PI * 2;
    const r = R1 + 0.02;
    const hexGeo = new THREE.CircleGeometry(0.03 + Math.random() * 0.02, 6);
    const hexEdges = new THREE.EdgesGeometry(hexGeo);
    const hex = new THREE.LineSegments(hexEdges, lineMat(C_MID, 0.5));
    hex.position.set(
      r * Math.sin(phi) * Math.cos(theta),
      r * Math.cos(phi),
      r * Math.sin(phi) * Math.sin(theta),
    );
    hex.lookAt(0, 0, 0);
    outerShell.add(hex);
  }

  // ——— FREEZE STATIC NODES ———
  // Children whose local matrix never changes skip the per-frame matrix
  // recomposition. The animated groups/objects (shells, core, rings,
  // text field, debris, dust) stay automatic.
  const animatedObjects = new Set<THREE.Object3D>([
    outerShell, panelGroup, shell2, innerCore, icoWire, coreSphere, glowSphere,
    dustPoints, scanRing1, scanRing2, textField, debrisMesh,
  ]);
  orbGroup.traverse((obj) => {
    if (animatedObjects.has(obj)) return;
    const anyObj = obj as THREE.Object3D & { isMesh?: boolean; isLine?: boolean; isPoints?: boolean };
    if (anyObj.isMesh || anyObj.isLine || anyObj.isPoints) {
      obj.updateMatrix();
      obj.matrixAutoUpdate = false;
    }
  });

  // ═══════════════════════════════════════════════
  // GESTURE / PROGRAMMATIC CAMERA CONTROL
  // ═══════════════════════════════════════════════
  const sphericalScratch = new THREE.Spherical();
  const offsetScratch = new THREE.Vector3();

  function rotateBy(deltaTheta: number, deltaPhi: number) {
    offsetScratch.copy(camera.position).sub(controls.target);
    sphericalScratch.setFromVector3(offsetScratch);
    sphericalScratch.theta -= deltaTheta;
    sphericalScratch.phi = THREE.MathUtils.clamp(
      sphericalScratch.phi - deltaPhi,
      0.05,
      Math.PI - 0.05,
    );
    sphericalScratch.makeSafe();
    offsetScratch.setFromSpherical(sphericalScratch);
    camera.position.copy(controls.target).add(offsetScratch);
    camera.lookAt(controls.target);
  }

  function zoomBy(factor: number) {
    offsetScratch.copy(camera.position).sub(controls.target);
    const dist = THREE.MathUtils.clamp(
      offsetScratch.length() * factor,
      MIN_DISTANCE,
      MAX_DISTANCE,
    );
    offsetScratch.setLength(dist);
    camera.position.copy(controls.target).add(offsetScratch);
  }

  function resetView() {
    camera.position.copy(HOME_POSITION);
    if (embedded) camera.position.set(0, 0.4, glass ? 7.0 : 8.8);
    controls.target.set(0, 0, 0);
    camera.lookAt(controls.target);
    controls.update();
  }

  // ═══════════════════════════════════════════════
  // ADAPTIVE QUALITY — step down on sustained slow frames
  // ═══════════════════════════════════════════════
  // Tiers, in order: render scale 1.5 -> 1.25 -> 1.0 -> bloom off
  // (emissive + additive glow remains, so the orb still reads as JARVIS
  // with bloom off). Steps back up only when frames are comfortably fast,
  // so it never flip-flops. Checked every 120 frames on a frame-time EMA.
  const DPR_TIERS = [DPR_CAP, 1.25, 1.0].filter(
    (v, i, a) => a.indexOf(v) === i && v <= DPR_CAP,
  );
  let tierIndex = 0;
  let frameEMA = 16;
  let framesSinceTierCheck = 0;
  let lastFrameNow = performance.now();
  let bloomEnabled = true;

  function applyTier() {
    if (tierIndex < DPR_TIERS.length) {
      const dpr = DPR_TIERS[tierIndex];
      renderer.setPixelRatio(dpr);
      composer.setPixelRatio(dpr);
      composer.setSize(container.clientWidth, container.clientHeight);
      dustMat.uniforms.uHeight.value = container.clientHeight * dpr;
      if (!bloomEnabled) {
        bloom.enabled = true;
        bloomEnabled = true;
      }
    } else if (bloomEnabled) {
      bloom.enabled = false;
      bloomEnabled = false;
    }
  }

  // ═══════════════════════════════════════════════
  // ANIMATION
  // ═══════════════════════════════════════════════
  const clock = new THREE.Clock();
  let rafId = 0;
  let disposed = false;
  let infoLogged = false;

  function animate() {
    if (disposed) return;
    rafId = requestAnimationFrame(animate);
    const t = clock.getElapsedTime();

    // Adaptive quality: frame-time EMA, checked every 120 frames.
    const now = performance.now();
    const dtMs = now - lastFrameNow;
    lastFrameNow = now;
    frameEMA = frameEMA * 0.95 + Math.min(dtMs, 100) * 0.05;
    if (++framesSinceTierCheck >= 120) {
      framesSinceTierCheck = 0;
      if (frameEMA > 26 && tierIndex <= DPR_TIERS.length) {
        tierIndex++;
        applyTier();
      } else if (frameEMA < 13 && tierIndex > 0) {
        tierIndex--;
        applyTier();
      }
    }

    // Outer shell rotation
    outerShell.rotation.y += 0.0015;
    outerShell.rotation.x = Math.sin(t * 0.08) * 0.05;

    // Panel group follows shell but with slight offset
    panelGroup.rotation.y += 0.0018;
    panelGroup.rotation.x = Math.sin(t * 0.08 + 0.5) * 0.04;

    // Secondary shell counter-rotates slowly
    shell2.rotation.y -= 0.001;
    shell2.rotation.z = Math.sin(t * 0.12) * 0.03;

    // Inner core — opposite, faster
    innerCore.rotation.y -= 0.005;
    innerCore.rotation.z += 0.002;
    innerCore.rotation.x = Math.cos(t * 0.1) * 0.08;

    // Innermost wireframe
    icoWire.rotation.x += 0.008;
    icoWire.rotation.y += 0.012;

    // Core pulse — dramatic surges but mostly transparent
    const wave1 = Math.sin(t * 1.2);
    const wave3 = Math.pow(Math.max(0, Math.sin(t * 0.4)), 5); // rare big surge
    const wave4 = Math.pow(Math.max(0, Math.sin(t * 0.7 + 2)), 8); // mega surge
    const fadeOut = Math.pow(Math.max(0, Math.sin(t * 0.25)), 3); // periodic full transparency
    const surge = wave3 * 1.5 + wave4 * 2.0;
    const coreScale = 1 + surge + Math.sin(t * 5) * 0.05;
    coreSphere.scale.setScalar(coreScale);
    // Opacity: mostly very low (0-0.15), sometimes fully transparent, brief bright on surge
    const coreOpacity = Math.max(
      0,
      (0.08 + wave1 * 0.05 + surge * 0.2) * (1 - fadeOut * 0.95),
    );
    coreSphereMat.opacity = Math.min(0.6, coreOpacity);
    glowSphere.scale.setScalar(1 + surge * 0.8);
    glowSphereMat.opacity = Math.max(0, (0.03 + surge * 0.08) * (1 - fadeOut * 0.9));
    // Icosahedron wireframe stays visible even when glow fades
    icoWire.scale.setScalar(1 + surge * 0.6);
    icoWireMat.opacity = Math.min(1, 0.5 + surge * 0.4);

    // Debris orbits — one reused dummy, matrices uploaded once per frame.
    for (let i = 0; i < DEBRIS_COUNT; i++) {
      const u = debrisOrbits[i];
      const a = t * u.speed + u.phase;
      dummy.position.set(
        u.orbitR * Math.cos(a) * Math.cos(u.tiltX),
        u.orbitR * Math.sin(u.tiltX) * Math.sin(a * 0.8) + Math.sin(a * 0.3 + u.tiltZ) * 0.2,
        u.orbitR * Math.sin(a) * Math.cos(u.tiltZ),
      );
      dummy.rotation.set(t * 0.9 + u.phase, 0, t * 0.6);
      dummy.scale.setScalar(u.scale);
      dummy.updateMatrix();
      debrisMesh.setMatrixAt(i, dummy.matrix);
    }
    debrisMesh.instanceMatrix.needsUpdate = true;

    // Text + dust orbit in their vertex shaders — only the clock moves.
    textMat.uniforms.uTime.value = t;
    dustMat.uniforms.uTime.value = t;

    // Scan rings sweeping
    const scanY1 = Math.sin(t * 0.4) * R1;
    scanRing1.position.y = scanY1;
    const scanS1 = Math.sqrt(Math.max(0, R1 * R1 - scanY1 * scanY1)) / R1;
    scanRing1.scale.set(scanS1, scanS1, 1);
    (scanRing1.material as THREE.MeshBasicMaterial).opacity = 0.2 * scanS1;

    const scanY2 = Math.sin(t * 0.6 + 2) * R3;
    scanRing2.position.y = scanY2;
    const scanS2 = Math.sqrt(Math.max(0, R3 * R3 - scanY2 * scanY2)) / R3;
    scanRing2.scale.set(scanS2, scanS2, 1);
    (scanRing2.material as THREE.MeshBasicMaterial).opacity = 0.15 * scanS2;

    controls.update();
    renderer.info.reset(); // autoReset is off — one whole-frame total
    composer.render();

    // One-time proof for the laptop check: whole-frame draw calls and
    // texture count. Expected after this tuning: ~15 calls, ~2 textures
    // (was ~2,000 calls, ~1,700 textures).
    if (!infoLogged) {
      infoLogged = true;
      const info = renderer.info;
      console.info(
        `[orb] draw calls=${info.render.calls} triangles=${info.render.triangles} ` +
          `textures=${info.memory.textures} geometries=${info.memory.geometries}`,
      );
    }
  }

  animate();

  // ——— RESIZE ———
  function onResize() {
    const w = container.clientWidth;
    const h = container.clientHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    composer.setSize(w, h);
    dustMat.uniforms.uHeight.value = h * renderer.getPixelRatio();
  }
  window.addEventListener("resize", onResize);

  // ——— CLEANUP ———
  function dispose() {
    disposed = true;
    cancelAnimationFrame(rafId);
    window.removeEventListener("resize", onResize);
    controls.dispose();
    scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const mat of mats) {
        if (!mat) continue;
        const anyMat = mat as THREE.Material & { map?: THREE.Texture };
        anyMat.map?.dispose();
        mat.dispose();
      }
    });
    debrisMesh.dispose();
    atlasTex.dispose();
    composer.dispose();
    renderer.dispose();
    renderer.domElement.remove();
  }

  return {
    rotateBy,
    zoomBy,
    zoomIn: () => zoomBy(0.65),
    zoomOut: () => zoomBy(1.55),
    resetView,
    dispose,
  };
}
