import * as THREE from 'three';

import {
  ACTS,
  BEATS,
  clamp01,
  easeInOutCubic,
  easeOutCubic,
  easeOutExpo,
  envelope,
  smootherstep,
} from '../timeline';
import {
  createBlueprintGridMaterial,
  createOpticalBeamMaterial,
  createScanPlaneMaterial,
} from './shaders';

export interface SpatialAnchor {
  readonly id: string;
  readonly worldPos: THREE.Vector3;
  opacity: number;
}

export interface WorldController {
  readonly scene: THREE.Scene;
  readonly anchors: readonly SpatialAnchor[];
  update(t: number): void;
}

function seededRandom(seed: number): number {
  const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

function createCircularDotTexture(): THREE.CanvasTexture {
  const size = 64;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grad.addColorStop(0.0, 'rgba(255,255,255,1.0)');
    grad.addColorStop(0.32, 'rgba(255,255,255,0.75)');
    grad.addColorStop(0.7, 'rgba(255,255,255,0.16)');
    grad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

interface StreamCurve {
  curve: THREE.CatmullRomCurve3;
  speed: number;
  phase: number;
}

interface ChaosCard {
  mesh: THREE.Mesh;
  basePos: THREE.Vector3;
  rotSpeed: THREE.Vector3;
  orbitSpeed: number;
  orbitRadius: number;
  phase: number;
  anchor?: SpatialAnchor;
}

export function createWorld(envMap: THREE.Texture): WorldController {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x050506);
  scene.fog = new THREE.FogExp2(0x050506, 0.024);
  scene.environment = envMap;

  // ── 1. Architectural Monochrome Lighting Rig ────────────────────────────────
  const keyLight = new THREE.DirectionalLight(0xffffff, 3.1);
  keyLight.position.set(5.5, 9.0, 6.5);
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0xeef2f7, 2.3);
  rimLight.position.set(-7.0, 3.5, -6.5);
  scene.add(rimLight);

  const frontFill = new THREE.DirectionalLight(0xdce1ea, 0.8);
  frontFill.position.set(0.0, 1.5, 9.0);
  scene.add(frontFill);

  const underFill = new THREE.PointLight(0xffffff, 1.4, 18, 1.5);
  underFill.position.set(0, -3.2, 2.5);
  scene.add(underFill);

  const alertLight = new THREE.PointLight(0xe5483b, 0, 16, 1.4);
  alertLight.position.set(0, 0.6, 2.6);
  scene.add(alertLight);

  // ── 2. Infinite Blueprint Grid Floor + Ambient Dust ─────────────────────────
  const gridMat = createBlueprintGridMaterial();
  const gridFloor = new THREE.Mesh(new THREE.PlaneGeometry(70, 70, 1, 1), gridMat);
  gridFloor.rotation.x = -Math.PI / 2;
  gridFloor.position.y = -2.85;
  scene.add(gridFloor);

  const dustCount = 340;
  const dustPositions = new Float32Array(dustCount * 3);
  for (let i = 0; i < dustCount; i++) {
    const r = 3.4 + seededRandom(i * 3 + 1) * 15.0;
    const theta = seededRandom(i * 3 + 2) * Math.PI * 2;
    const y = (seededRandom(i * 3 + 3) - 0.5) * 9.5;
    dustPositions[i * 3] = Math.cos(theta) * r;
    dustPositions[i * 3 + 1] = y;
    dustPositions[i * 3 + 2] = Math.sin(theta) * r - 1.5;
  }
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPositions, 3));
  const dotTex = createCircularDotTexture();
  const dustMat = new THREE.PointsMaterial({
    color: 0xd8dce4,
    size: 0.06,
    map: dotTex,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const dustField = new THREE.Points(dustGeo, dustMat);
  scene.add(dustField);

  // Anchor Registry
  const anchors: SpatialAnchor[] = [];
  const makeAnchor = (id: string, x = 0, y = 0, z = 0): SpatialAnchor => {
    const a: SpatialAnchor = { id, worldPos: new THREE.Vector3(x, y, z), opacity: 0 };
    anchors.push(a);
    return a;
  };

  // Shared helper for optical flow curves
  const addFlowCurve = (
    parent: THREE.Group,
    points: THREE.Vector3[],
    matList: THREE.ShaderMaterial[],
    curveList: StreamCurve[],
    radius: number,
    speed: number,
    phase: number,
    baseAlpha = 0.22,
    color?: THREE.Color,
  ): THREE.ShaderMaterial => {
    const curve = new THREE.CatmullRomCurve3(points);
    const mat = createOpticalBeamMaterial({ speed, phase, baseAlpha, color });
    matList.push(mat);
    curveList.push({ curve, speed, phase });
    parent.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 64, radius, 8, false), mat));
    return mat;
  };

  // Shared titanium & glass materials
  const darkMetalMat = new THREE.MeshPhysicalMaterial({
    color: 0x16171a,
    metalness: 0.92,
    roughness: 0.16,
    clearcoat: 1.0,
    clearcoatRoughness: 0.08,
    envMapIntensity: 1.5,
  });

  // ── 3. HERO SCULPTURE: The Norm Ring (○) ────────────────────────────────────
  const ringGroup = new THREE.Group();
  scene.add(ringGroup);

  const ringBodyMat = new THREE.MeshPhysicalMaterial({
    color: 0x1a1b1e,
    metalness: 0.94,
    roughness: 0.14,
    clearcoat: 1.0,
    clearcoatRoughness: 0.08,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 0.025,
    envMapIntensity: 1.6,
  });
  const ringBody = new THREE.Mesh(new THREE.TorusGeometry(1.88, 0.34, 64, 180), ringBodyMat);
  ringGroup.add(ringBody);

  const innerRimMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.94,
  });
  const innerRim = new THREE.Mesh(new THREE.TorusGeometry(1.535, 0.015, 16, 160), innerRimMat);
  ringGroup.add(innerRim);

  const chamferMat = new THREE.MeshBasicMaterial({
    color: 0xd4d8de,
    transparent: true,
    opacity: 0.38,
  });
  const frontChamfer = new THREE.Mesh(new THREE.TorusGeometry(1.88, 0.009, 12, 160), chamferMat);
  frontChamfer.position.z = 0.345;
  ringGroup.add(frontChamfer);

  const backChamfer = new THREE.Mesh(new THREE.TorusGeometry(1.88, 0.009, 12, 160), chamferMat);
  backChamfer.position.z = -0.345;
  ringGroup.add(backChamfer);

  const tickCount = 72;
  const tickGeo = new THREE.BoxGeometry(0.012, 0.14, 0.012);
  const tickMat = new THREE.MeshBasicMaterial({
    color: 0xcfd4dc,
    transparent: true,
    opacity: 0.55,
  });
  const vernierTicks = new THREE.InstancedMesh(tickGeo, tickMat, tickCount);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < tickCount; i++) {
    const angle = (i / tickCount) * Math.PI * 2;
    const isMajor = i % 9 === 0;
    const radius = isMajor ? 2.62 : 2.54;
    dummy.position.set(Math.cos(angle) * radius, Math.sin(angle) * radius, 0);
    dummy.rotation.set(0, 0, angle - Math.PI / 2);
    dummy.scale.set(isMajor ? 1.55 : 0.85, isMajor ? 1.95 : 0.72, 1);
    dummy.updateMatrix();
    vernierTicks.setMatrixAt(i, dummy.matrix);
  }
  vernierTicks.instanceMatrix.needsUpdate = true;
  ringGroup.add(vernierTicks);

  const outerHaloMat = new THREE.MeshBasicMaterial({
    color: 0x8e95a0,
    transparent: true,
    opacity: 0.22,
  });
  const outerHalo = new THREE.Mesh(new THREE.TorusGeometry(2.54, 0.005, 8, 160), outerHaloMat);
  ringGroup.add(outerHalo);

  const attestWireMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    wireframe: true,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const attestWire = new THREE.Mesh(new THREE.TorusGeometry(1.88, 0.352, 20, 64), attestWireMat);
  ringGroup.add(attestWire);

  const ringCenterAnchor = makeAnchor('finale_center', 0, 0, 0);

  // ── 4. ACT 01: .env Key Chaos + Razor Ring Collapse ─────────────────────────
  const chaosGroup = new THREE.Group();
  scene.add(chaosGroup);

  const chaosCards: ChaosCard[] = [];
  const chaosAnchorConfigs: Array<{ id: string; pos: [number, number, number]; alert?: boolean }> = [
    { id: 'chaos_1', pos: [-3.1, 1.55, 0.6] },
    { id: 'chaos_2', pos: [3.2, 1.35, -0.4] },
    { id: 'chaos_3', pos: [-2.7, -0.85, 0.9] },
    { id: 'chaos_4', pos: [2.85, -0.95, 0.5], alert: true },
    { id: 'chaos_5', pos: [-0.25, 2.05, -0.6] },
    { id: 'chaos_6', pos: [0.35, -1.55, 0.7] },
  ];

  const cardGeo = new THREE.BoxGeometry(1.32, 0.76, 0.06);
  const cardEdgeGeo = new THREE.EdgesGeometry(cardGeo);

  for (let i = 0; i < 14; i++) {
    const isHero = i < chaosAnchorConfigs.length;
    const isAlert = isHero && Boolean(chaosAnchorConfigs[i].alert);
    const mat = new THREE.MeshPhysicalMaterial({
      color: isAlert ? 0x260c0c : 0x111215,
      metalness: 0.75,
      roughness: 0.25,
      clearcoat: 0.9,
      transparent: true,
      opacity: 0.92,
      emissive: new THREE.Color(isAlert ? 0xe5483b : 0x333842),
      emissiveIntensity: isAlert ? 0.45 : 0.08,
    });
    const mesh = new THREE.Mesh(cardGeo, mat);
    const edgeMat = new THREE.LineBasicMaterial({
      color: isAlert ? 0xe5483b : 0x707684,
      transparent: true,
      opacity: isAlert ? 0.85 : 0.35,
    });
    mesh.add(new THREE.LineSegments(cardEdgeGeo, edgeMat));

    const bx = isHero
      ? chaosAnchorConfigs[i].pos[0]
      : (seededRandom(i * 11 + 1) - 0.5) * 8.2;
    const by = isHero
      ? chaosAnchorConfigs[i].pos[1]
      : (seededRandom(i * 11 + 2) - 0.5) * 4.4;
    const bz = isHero
      ? chaosAnchorConfigs[i].pos[2]
      : (seededRandom(i * 11 + 3) - 0.5) * 3.8 - 0.5;
    if (!isHero) {
      mesh.scale.setScalar(0.58 + seededRandom(i * 5) * 0.32);
    }
    mesh.position.set(bx, by, bz);
    chaosGroup.add(mesh);

    chaosCards.push({
      mesh,
      basePos: new THREE.Vector3(bx, by, bz),
      rotSpeed: new THREE.Vector3(
        (seededRandom(i * 3 + 1) - 0.5) * 0.8,
        (seededRandom(i * 3 + 2) - 0.5) * 1.1,
        (seededRandom(i * 3 + 3) - 0.5) * 0.6,
      ),
      orbitSpeed: 0.45 + seededRandom(i * 7) * 0.5,
      orbitRadius: 0.22 + seededRandom(i * 9) * 0.25,
      phase: seededRandom(i * 13) * Math.PI * 2,
      anchor: isHero ? makeAnchor(chaosAnchorConfigs[i].id, bx, by, bz) : undefined,
    });
  }

  // Tangled crimson chaos wires connecting the center mess
  const chaosBeams: THREE.ShaderMaterial[] = [];
  const chaosBeamCurves: StreamCurve[] = [];
  for (let i = 0; i < 6; i++) {
    const a = chaosCards[i].basePos;
    const b = chaosCards[(i + 2) % 6].basePos;
    const mid = new THREE.Vector3(
      (a.x + b.x) * 0.25 + Math.sin(i * 2.1) * 0.9,
      (a.y + b.y) * 0.25 + Math.cos(i * 1.7) * 0.7,
      (a.z + b.z) * 0.35,
    );
    addFlowCurve(
      chaosGroup,
      [a.clone(), mid, b.clone()],
      chaosBeams,
      chaosBeamCurves,
      0.018,
      0.7 + i * 0.08,
      i * 0.21,
      0.2,
      new THREE.Color(i % 2 === 0 ? 0xe5483b : 0x9aa0aa),
    );
  }

  // White razor slicer ring at 10.65s
  const slicerMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const slicerRing = new THREE.Mesh(new THREE.TorusGeometry(1.0, 0.025, 16, 128), slicerMat);
  scene.add(slicerRing);

  // Subtle hero reveal ambient beams (Act 01c)
  const revealBeamsGroup = new THREE.Group();
  scene.add(revealBeamsGroup);
  const revealBeamMats: THREE.ShaderMaterial[] = [];
  const revealCurves: StreamCurve[] = [];
  for (let i = 0; i < 3; i++) {
    const y = (i - 1) * 1.1;
    addFlowCurve(
      revealBeamsGroup,
      [
        new THREE.Vector3(-6.2, y * 0.55, 0),
        new THREE.Vector3(-2.4, y * 0.25, 0),
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(2.4, -y * 0.35, 0),
        new THREE.Vector3(6.2, -y * 0.95, 0),
      ],
      revealBeamMats,
      revealCurves,
      0.022,
      0.56 + i * 0.06,
      i * 0.31,
      0.18,
    );
  }

  // ── 5. ACT 02: Every Paid AI API (4 Distinct Geometric Modules) ─────────────
  const allApisGroup = new THREE.Group();
  scene.add(allApisGroup);
  const allApisBeamMats: THREE.ShaderMaterial[] = [];
  const allApisCurves: StreamCurve[] = [];

  // Single incoming key beam from left
  const keyNodeMesh = new THREE.Mesh(new THREE.OctahedronGeometry(0.28, 0), darkMetalMat);
  keyNodeMesh.position.set(-4.9, 0.0, 0.0);
  const keyWire = new THREE.Mesh(
    new THREE.OctahedronGeometry(0.35, 0),
    new THREE.MeshBasicMaterial({ color: 0xffffff, wireframe: true, transparent: true, opacity: 0.65 }),
  );
  keyNodeMesh.add(keyWire);
  allApisGroup.add(keyNodeMesh);
  const apiKeyInAnchor = makeAnchor('api_key_in', -4.9, 0.0, 0.0);

  addFlowCurve(
    allApisGroup,
    [new THREE.Vector3(-4.9, 0, 0), new THREE.Vector3(-2.6, 0, 0), new THREE.Vector3(0, 0, 0)],
    allApisBeamMats,
    allApisCurves,
    0.036,
    0.72,
    0.0,
    0.34,
  );

  // Four precision category modules on the right
  const modY = [1.85, 0.62, -0.62, -1.85];
  const modAnchors = [
    makeAnchor('api_llm', 3.95, modY[0], 0.0),
    makeAnchor('api_search', 3.95, modY[1], 0.0),
    makeAnchor('api_image', 3.95, modY[2], 0.0),
    makeAnchor('api_audio', 3.95, modY[3], 0.0),
  ];

  // Module 1: LLMs — Stacked faceted crystal layers
  const llmMod = new THREE.Group();
  llmMod.position.set(3.95, modY[0], 0);
  for (let k = 0; k < 3; k++) {
    const slab = new THREE.Mesh(new THREE.CylinderGeometry(0.36 - k * 0.06, 0.36 - k * 0.06, 0.12, 6), darkMetalMat);
    slab.position.y = (k - 1) * 0.18;
    const edge = new THREE.LineSegments(
      new THREE.EdgesGeometry(slab.geometry),
      new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.72 }),
    );
    slab.add(edge);
    llmMod.add(slab);
  }
  allApisGroup.add(llmMod);

  // Module 2: Web Search — Geodesic globe + tilted orbital radar ring
  const searchMod = new THREE.Group();
  searchMod.position.set(3.95, modY[1], 0);
  const globeWire = new THREE.Mesh(
    new THREE.IcosahedronGeometry(0.36, 1),
    new THREE.MeshBasicMaterial({ color: 0xffffff, wireframe: true, transparent: true, opacity: 0.72 }),
  );
  const globeRing = new THREE.Mesh(
    new THREE.TorusGeometry(0.5, 0.012, 8, 64),
    new THREE.MeshBasicMaterial({ color: 0xd8dce4, transparent: true, opacity: 0.65 }),
  );
  globeRing.rotation.x = Math.PI * 0.36;
  searchMod.add(globeWire, globeRing);
  allApisGroup.add(searchMod);

  // Module 3: Image Gen — Layered optical lens frames
  const imageMod = new THREE.Group();
  imageMod.position.set(3.95, modY[2], 0);
  for (let k = 0; k < 3; k++) {
    const frameGeo = new THREE.BoxGeometry(0.62 - k * 0.12, 0.44 - k * 0.08, 0.025);
    const frame = new THREE.LineSegments(
      new THREE.EdgesGeometry(frameGeo),
      new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 - k * 0.18 }),
    );
    frame.position.z = (k - 1) * 0.16;
    imageMod.add(frame);
  }
  const lensCore = new THREE.Mesh(
    new THREE.RingGeometry(0.08, 0.14, 32),
    new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }),
  );
  imageMod.add(lensCore);
  allApisGroup.add(imageMod);

  // Module 4: Audio — 7 kinetic titanium waveform bars
  const audioMod = new THREE.Group();
  audioMod.position.set(3.95, modY[3], 0);
  const audioBars: THREE.Mesh[] = [];
  for (let k = 0; k < 7; k++) {
    const bar = new THREE.Mesh(
      new THREE.BoxGeometry(0.06, 0.55, 0.06),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.88 }),
    );
    bar.position.x = (k - 3) * 0.11;
    audioMod.add(bar);
    audioBars.push(bar);
  }
  allApisGroup.add(audioMod);

  const apiModules = [llmMod, searchMod, imageMod, audioMod];
  for (let i = 0; i < 4; i++) {
    addFlowCurve(
      allApisGroup,
      [
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(1.9, modY[i] * 0.55, 0),
        new THREE.Vector3(3.3, modY[i] * 0.96, 0),
        new THREE.Vector3(3.55, modY[i], 0),
      ],
      allApisBeamMats,
      allApisCurves,
      0.024,
      0.62 + i * 0.06,
      i * 0.24,
      0.24,
    );
  }

  // ── 6. ACT 03: Subscriptions -> Standard API (Mode B Private Rail) ──────────
  const subsGroup = new THREE.Group();
  scene.add(subsGroup);
  const subsBeamMats: THREE.ShaderMaterial[] = [];
  const subsCurves: StreamCurve[] = [];

  const subCardGeo = new THREE.BoxGeometry(1.48, 0.86, 0.09);
  const subCardEdgeGeo = new THREE.EdgesGeometry(subCardGeo);

  const makeSubCard = (): THREE.Mesh => {
    const m = new THREE.Mesh(subCardGeo, darkMetalMat.clone());
    const edges = new THREE.LineSegments(
      subCardEdgeGeo,
      new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.82 }),
    );
    const chip = new THREE.Mesh(
      new THREE.BoxGeometry(0.26, 0.18, 0.105),
      new THREE.MeshBasicMaterial({ color: 0xffffff }),
    );
    chip.position.set(-0.44, 0.14, 0);
    m.add(edges, chip);
    return m;
  };

  const subCard1 = makeSubCard();
  const subCard2 = makeSubCard();
  subsGroup.add(subCard1, subCard2);

  const sub1Anchor = makeAnchor('sub_chatgpt', -4.8, 1.05, 0);
  const sub2Anchor = makeAnchor('sub_copilot', -4.8, -1.05, 0);

  // Inner Mode B Private Ring glow
  const modeBRailMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
  });
  const modeBRail = new THREE.Mesh(new THREE.TorusGeometry(1.66, 0.026, 16, 160), modeBRailMat);
  subsGroup.add(modeBRail);

  // Right-side dev tool target nodes: Claude Code, Cursor, Agents
  const toolY = [1.45, 0.0, -1.45];
  const toolAnchors = [
    makeAnchor('tool_claude', 4.65, toolY[0], 0),
    makeAnchor('tool_cursor', 4.65, toolY[1], 0),
    makeAnchor('tool_agents', 4.65, toolY[2], 0),
  ];
  const toolNodes: THREE.Mesh[] = [];
  for (let i = 0; i < 3; i++) {
    const node = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.46, 0.46), darkMetalMat);
    node.position.set(4.65, toolY[i], 0);
    node.add(
      new THREE.LineSegments(
        new THREE.EdgesGeometry(node.geometry),
        new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.78 }),
      ),
    );
    subsGroup.add(node);
    toolNodes.push(node);

    addFlowCurve(
      subsGroup,
      [
        new THREE.Vector3(1.55, toolY[i] * 0.25, 0),
        new THREE.Vector3(2.9, toolY[i] * 0.85, 0),
        new THREE.Vector3(4.35, toolY[i], 0),
      ],
      subsBeamMats,
      subsCurves,
      0.026,
      0.74 + i * 0.07,
      i * 0.28,
      0.25,
    );
  }

  // ── 7. ACT 04: Agent Hard Spend Caps ($5.00 Guillotine Cutoff) ──────────────
  const capsGroup = new THREE.Group();
  scene.add(capsGroup);

  const glassTubeMat = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    metalness: 0.05,
    roughness: 0.08,
    transmission: 0.82,
    transparent: true,
    opacity: 0.34,
    thickness: 0.4,
    envMapIntensity: 1.4,
  });

  const makeMeterColumn = (x: number, radius: number, height: number, isHero: boolean) => {
    const col = new THREE.Group();
    col.position.set(x, -2.05, isHero ? 0.6 : -0.4);

    // Base plinth
    const base = new THREE.Mesh(new THREE.CylinderGeometry(radius * 1.24, radius * 1.32, 0.16, 36), darkMetalMat);
    base.position.y = 0.08;
    col.add(base);

    // Outer glass cylinder
    const glass = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, height, 36, 1, true), glassTubeMat);
    glass.position.y = 0.16 + height / 2;
    col.add(glass);

    // Ceiling limit ring
    const ceilMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: isHero ? 0.95 : 0.55,
    });
    const ceilRing = new THREE.Mesh(new THREE.TorusGeometry(radius * 1.06, isHero ? 0.028 : 0.016, 16, 64), ceilMat);
    ceilRing.rotation.x = Math.PI / 2;
    ceilRing.position.y = 0.16 + height;
    col.add(ceilRing);

    // Luminous inner liquid fill core (scaleY driven dynamically)
    const fillGeo = new THREE.CylinderGeometry(radius * 0.78, radius * 0.78, 1.0, 32);
    fillGeo.translate(0, 0.5, 0);
    const fillMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: isHero ? 0.92 : 0.55,
    });
    const fillMesh = new THREE.Mesh(fillGeo, fillMat);
    fillMesh.position.y = 0.16;
    col.add(fillMesh);

    capsGroup.add(col);
    return { col, fillMesh, fillMat, ceilRing, ceilMat, height };
  };

  const meterLeft = makeMeterColumn(-3.15, 0.36, 2.75, false);
  const meterHero = makeMeterColumn(0.0, 0.54, 3.2, true);
  const meterRight = makeMeterColumn(3.15, 0.36, 2.45, false);

  // Heavy machined titanium Guillotine Gate Blade over Hero Meter
  const gateGroup = new THREE.Group();
  const gateBlade = new THREE.Mesh(new THREE.BoxGeometry(2.15, 0.22, 1.25), darkMetalMat);
  const gateEdgeMat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9 });
  gateBlade.add(new THREE.LineSegments(new THREE.EdgesGeometry(gateBlade.geometry), gateEdgeMat));
  const gateAlertStripMat = new THREE.MeshBasicMaterial({ color: 0xe5483b, transparent: true, opacity: 0 });
  const gateAlertStrip = new THREE.Mesh(new THREE.BoxGeometry(2.18, 0.045, 1.28), gateAlertStripMat);
  gateAlertStrip.position.y = -0.105;
  gateBlade.add(gateAlertStrip);
  gateGroup.add(gateBlade);
  gateGroup.position.set(0.0, 3.5, 0.6);
  capsGroup.add(gateGroup);

  // Runaway top beam feeding Hero Meter until cutoff at 49.65s
  const runawayBeamMat = createOpticalBeamMaterial({
    speed: 1.6,
    phase: 0,
    baseAlpha: 0.45,
    color: new THREE.Color(0xffffff),
  });
  const runawayCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 4.4, 0.6),
    new THREE.Vector3(0, 1.4, 0.6),
  ]);
  const runawayBeam = new THREE.Mesh(new THREE.TubeGeometry(runawayCurve, 32, 0.08, 12, false), runawayBeamMat);
  capsGroup.add(runawayBeam);

  // Crimson shockwave ring triggered at Cap Slam
  const slamWaveMat = new THREE.MeshBasicMaterial({
    color: 0xe5483b,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const slamWave = new THREE.Mesh(new THREE.TorusGeometry(1.0, 0.032, 12, 96), slamWaveMat);
  slamWave.rotation.x = Math.PI / 2;
  slamWave.position.set(0, 1.32, 0.6);
  capsGroup.add(slamWave);

  const capLeftAnchor = makeAnchor('cap_agent2', -3.15, 1.15, -0.4);
  const capHeroAnchor = makeAnchor('cap_hero', 0.0, 1.85, 0.6);
  const capRightAnchor = makeAnchor('cap_bot3', 3.15, 0.85, -0.4);

  // ── 8. ACT 05: 4 Native Dialects Canonical Prism ────────────────────────────
  const dialectGroup = new THREE.Group();
  scene.add(dialectGroup);
  const dialectBeamMats: THREE.ShaderMaterial[] = [];
  const dialectCurves: StreamCurve[] = [];

  const prismGeo = new THREE.OctahedronGeometry(0.92, 0);
  const prismMat = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    metalness: 0.1,
    roughness: 0.06,
    transmission: 0.88,
    thickness: 1.2,
    ior: 1.52,
    transparent: true,
    opacity: 0.9,
  });
  const prismMesh = new THREE.Mesh(prismGeo, prismMat);
  const prismWire = new THREE.LineSegments(
    new THREE.EdgesGeometry(prismGeo),
    new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 }),
  );
  prismMesh.add(prismWire);
  dialectGroup.add(prismMesh);

  const leftDialectY = [1.8, 0.6, -0.6, -1.8];
  const rightUpstreamY = [2.0, 1.0, 0.0, -1.0, -2.0];
  const dialectLeftAnchors = leftDialectY.map((y, i) => makeAnchor(`dial_l_${i}`, -5.3, y, 0));
  const dialectRightAnchors = rightUpstreamY.map((y, i) => makeAnchor(`dial_r_${i}`, 5.3, y, 0));

  for (let i = 0; i < 4; i++) {
    const node = new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 16), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    node.position.set(-5.3, leftDialectY[i], 0);
    dialectGroup.add(node);
    addFlowCurve(
      dialectGroup,
      [
        new THREE.Vector3(-5.3, leftDialectY[i], 0),
        new THREE.Vector3(-2.7, leftDialectY[i] * 0.72, 0),
        new THREE.Vector3(0, 0, 0),
      ],
      dialectBeamMats,
      dialectCurves,
      0.022,
      0.66 + i * 0.05,
      i * 0.25,
      0.24,
    );
  }
  for (let i = 0; i < 5; i++) {
    const node = new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 16), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    node.position.set(5.3, rightUpstreamY[i], 0);
    dialectGroup.add(node);
    addFlowCurve(
      dialectGroup,
      [
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(2.7, rightUpstreamY[i] * 0.72, 0),
        new THREE.Vector3(5.3, rightUpstreamY[i], 0),
      ],
      dialectBeamMats,
      dialectCurves,
      0.022,
      0.66 + i * 0.04,
      0.15 + i * 0.2,
      0.24,
    );
  }

  // ── 9. ACT 06: 0% Markup P2P Market + Comparison Pillars ────────────────────
  const marketGroup = new THREE.Group();
  scene.add(marketGroup);
  const marketBeamMats: THREE.ShaderMaterial[] = [];
  const marketCurves: StreamCurve[] = [];

  // Outer calibrated Mode A Exchange Ring
  const exchangeDialMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.45,
  });
  const exchangeDial = new THREE.Mesh(new THREE.TorusGeometry(2.96, 0.016, 12, 180), exchangeDialMat);
  marketGroup.add(exchangeDial);

  const marketOrderGroup = new THREE.Group();
  marketGroup.add(marketOrderGroup);

  const offerY = [1.45, 0.0, -1.45];
  const supplyAnchors = offerY.map((y, i) => makeAnchor(`mkt_s_${i}`, -4.9, y, 0));
  const demandAnchors = offerY.map((y, i) => makeAnchor(`mkt_d_${i}`, 4.9, y, 0));

  for (let i = 0; i < 3; i++) {
    const sSlab = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.56, 0.08), darkMetalMat);
    sSlab.position.set(-4.9, offerY[i], 0);
    sSlab.add(
      new THREE.LineSegments(
        new THREE.EdgesGeometry(sSlab.geometry),
        new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: i === 0 ? 0.95 : 0.55 }),
      ),
    );
    marketOrderGroup.add(sSlab);

    const dNode = new THREE.Mesh(new THREE.OctahedronGeometry(0.24, 0), darkMetalMat);
    dNode.position.set(4.9, offerY[i], 0);
    dNode.add(
      new THREE.LineSegments(
        new THREE.EdgesGeometry(dNode.geometry),
        new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 }),
      ),
    );
    marketOrderGroup.add(dNode);

    addFlowCurve(
      marketOrderGroup,
      [
        new THREE.Vector3(-4.4, offerY[i], 0),
        new THREE.Vector3(-1.9, offerY[i] * 0.35, 0.25),
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(1.9, offerY[i] * 0.35, -0.25),
        new THREE.Vector3(4.5, offerY[i], 0),
      ],
      marketBeamMats,
      marketCurves,
      0.025,
      0.68 + i * 0.07,
      i * 0.31,
      0.24,
    );
  }

  // Act 06-B: 0% Markup Comparison Pillars (rise at 74.15s)
  const compareGroup = new THREE.Group();
  scene.add(compareGroup);

  const ghostPillarGeo = new THREE.BoxGeometry(1.15, 1.0, 1.15);
  ghostPillarGeo.translate(0, 0.5, 0);
  const ghostPillar = new THREE.Mesh(
    ghostPillarGeo,
    new THREE.MeshPhysicalMaterial({
      color: 0x252830,
      metalness: 0.4,
      roughness: 0.4,
      transparent: true,
      opacity: 0.42,
    }),
  );
  ghostPillar.add(
    new THREE.LineSegments(
      new THREE.EdgesGeometry(ghostPillarGeo),
      new THREE.LineBasicMaterial({ color: 0x8a909d, transparent: true, opacity: 0.55 }),
    ),
  );
  ghostPillar.position.set(-2.45, -2.55, 0.8);
  compareGroup.add(ghostPillar);

  const heroPillarGeo = new THREE.BoxGeometry(1.15, 1.0, 1.15);
  heroPillarGeo.translate(0, 0.5, 0);
  const heroPillar = new THREE.Mesh(
    heroPillarGeo,
    new THREE.MeshPhysicalMaterial({
      color: 0xf4f6fa,
      metalness: 0.15,
      roughness: 0.12,
      emissive: new THREE.Color(0xffffff),
      emissiveIntensity: 0.28,
      clearcoat: 1.0,
    }),
  );
  heroPillar.position.set(2.45, -2.55, 0.8);
  compareGroup.add(heroPillar);

  const cmpLeftAnchor = makeAnchor('cmp_left', -2.45, 0.35, 0.8);
  const cmpRightAnchor = makeAnchor('cmp_right', 2.45, 1.65, 0.8);

  // ── 10. ACT 07: ZDR Aperture Tunnel + SHA-256 Laser Sweep ───────────────────
  const zdrGroup = new THREE.Group();
  scene.add(zdrGroup);
  const zdrBeamMats: THREE.ShaderMaterial[] = [];
  const zdrCurves: StreamCurve[] = [];

  for (let i = 0; i < 14; i++) {
    const angle = (i / 14) * Math.PI * 2;
    const rad = 0.55 + (i % 3) * 0.28;
    const x = Math.cos(angle) * rad;
    const y = Math.sin(angle) * rad;
    addFlowCurve(
      zdrGroup,
      [
        new THREE.Vector3(x * 1.4, y * 1.4, 6.0),
        new THREE.Vector3(x, y, 0.0),
        new THREE.Vector3(x * 1.6, y * 1.6, -9.5),
      ],
      zdrBeamMats,
      zdrCurves,
      0.015,
      1.35 + (i % 4) * 0.18,
      i * 0.19,
      0.16,
    );
  }

  const scanPlaneMat = createScanPlaneMaterial();
  const scanPlane = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 5.6), scanPlaneMat);
  scanPlane.rotation.y = Math.PI / 2;
  scene.add(scanPlane);

  // ── 11. Shared Photons Travelling Across Active Optical Curves ──────────────
  const photonCount = 48;
  const photonGeo = new THREE.SphereGeometry(0.052, 10, 10);
  const photonMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.95,
    blending: THREE.AdditiveBlending,
  });
  const photonMesh = new THREE.InstancedMesh(photonGeo, photonMat, photonCount);
  scene.add(photonMesh);
  const pPos = new THREE.Vector3();

  // ── MASTER DETERMINISTIC UPDATE(t) ──────────────────────────────────────────
  const update = (t: number): void => {
    gridMat.uniforms.uTime.value = t;
    dustField.rotation.y = t * 0.025;

    // Reset all anchors cleanly every frame
    for (let i = 0; i < anchors.length; i++) {
      anchors[i].opacity = 0;
    }

    // Compute synchronized grid radial shockwaves on key beat hits
    let pulseRadius = 0;
    let pulseStrength = 0;
    let alertMix = 0;
    for (const hit of [BEATS.chaosSlice, BEATS.subsSnap, BEATS.capSlam, BEATS.marketCompare, BEATS.attestLock]) {
      const dt = t - hit;
      if (dt >= 0 && dt < 2.2) {
        pulseRadius = dt * 7.8;
        pulseStrength = Math.max(pulseStrength, (1 - dt / 2.2) * 1.45);
      }
    }

    // ── ACT 01: Chaos -> Razor Slice -> Norm Ring Reveal (0 -> 17.69s) ────────
    const chaosVis = 1 - smootherstep(BEATS.chaosSlice + 0.35, BEATS.chaosSlice + 0.95, t);
    chaosGroup.visible = chaosVis > 0.002;
    if (chaosGroup.visible) {
      const collapse = easeInOutCubic(smootherstep(BEATS.chaosSlice - 0.15, BEATS.chaosSlice + 0.72, t));
      const spikePulse = 0.5 + 0.5 * Math.sin(t * 7.5);
      alertMix = (1 - collapse) * (0.45 + 0.45 * spikePulse);
      alertLight.intensity = (1 - collapse) * (1.8 + 1.6 * spikePulse);

      for (let i = 0; i < chaosCards.length; i++) {
        const c = chaosCards[i];
        const ox = c.basePos.x + Math.sin(t * c.orbitSpeed + c.phase) * c.orbitRadius;
        const oy = c.basePos.y + Math.cos(t * c.orbitSpeed * 1.15 + c.phase) * c.orbitRadius * 0.75;
        const oz = c.basePos.z + Math.sin(t * 0.7 + c.phase) * 0.18;
        c.mesh.position.set(ox * (1 - collapse), oy * (1 - collapse), oz * (1 - collapse));
        c.mesh.rotation.set(
          Math.sin(t * 0.6 + c.phase) * 0.25 + c.rotSpeed.x * collapse * 3.5,
          Math.cos(t * 0.5 + c.phase) * 0.32 + c.rotSpeed.y * collapse * 3.5,
          c.rotSpeed.z * 0.4,
        );
        const s = (i < 6 ? 1.0 : 0.72) * (1 - collapse * 0.92);
        c.mesh.scale.setScalar(Math.max(0.001, s));
        if (c.anchor) {
          c.anchor.worldPos.copy(c.mesh.position);
          c.anchor.opacity = envelope(t, 0.3 + i * 0.28, BEATS.chaosSlice + 0.1, 0.45, 0.35);
        }
      }
      for (const m of chaosBeams) {
        m.uniforms.uTime.value = t;
        m.uniforms.uOpacity.value = (1 - collapse) * 0.75;
      }
    } else {
      alertLight.intensity = 0;
    }

    // Slicer Ring burst at 10.65s
    const sliceDt = t - BEATS.chaosSlice;
    if (sliceDt >= 0 && sliceDt < 1.35) {
      slicerRing.visible = true;
      const u = easeOutExpo(sliceDt / 1.35);
      slicerRing.scale.setScalar(0.35 + u * 13.5);
      slicerMat.opacity = (1 - u) * 0.95;
    } else {
      slicerRing.visible = false;
    }

    // Hero Norm Ring visibility, positioning & rotation across Acts 01c -> 07
    const ringBorn = easeOutExpo(smootherstep(BEATS.chaosSlice + 0.05, BEATS.chaosSlice + 1.15, t));
    ringGroup.visible = ringBorn > 0.002;

    // Position the Norm Ring cleanly per act
    const capsRecede = envelope(t, BEATS.capsStart - 0.2, BEATS.dialectsStart + 0.3, 0.7, 0.7);
    const marketScaleDown = envelope(t, BEATS.marketCompare - 0.1, BEATS.trustStart + 0.2, 0.65, 0.65);
    const baseRingScale = ringBorn * (1 - capsRecede * 0.22 - marketScaleDown * 0.25);
    ringGroup.scale.setScalar(Math.max(0.001, baseRingScale));
    ringGroup.position.set(0, 0, -capsRecede * 3.1 - marketScaleDown * 2.4);

    const finaleLock = smootherstep(BEATS.finaleStart - 0.4, BEATS.finaleStart + 1.8, t);
    const zdrAlign = envelope(t, BEATS.trustStart - 0.3, BEATS.zdrEnd + 0.3, 0.7, 0.7);
    const lockFactor = Math.max(finaleLock, zdrAlign);
    ringGroup.rotation.y = Math.sin(t * 0.34) * 0.28 * (1 - lockFactor);
    ringGroup.rotation.x = Math.cos(t * 0.27) * 0.12 * (1 - lockFactor);
    vernierTicks.rotation.z = t * 0.08 * (1 - finaleLock * 0.7);

    // Act 01c hero ambient beams
    const revVis = envelope(t, BEATS.ringReveal, ACTS[1].start + 0.4, 0.65, 0.65);
    revealBeamsGroup.visible = revVis > 0.002;
    for (const m of revealBeamMats) {
      m.uniforms.uTime.value = t;
      m.uniforms.uOpacity.value = revVis * 0.88;
    }

    // ── ACT 02: Every Paid AI API (17.69 -> 29.914s) ──────────────────────────
    const allApisVis = envelope(t, ACTS[1].start - 0.2, ACTS[1].end + 0.3, 0.65, 0.65);
    allApisGroup.visible = allApisVis > 0.002;
    if (allApisGroup.visible) {
      keyNodeMesh.rotation.y = t * 1.1;
      keyNodeMesh.rotation.x = t * 0.6;
      keyNodeMesh.scale.setScalar(easeOutCubic(smootherstep(ACTS[1].start, ACTS[1].start + 0.9, t)));
      apiKeyInAnchor.opacity = allApisVis;

      llmMod.rotation.y = t * 0.55;
      searchMod.rotation.y = t * 0.65;
      globeRing.rotation.z = t * 0.9;
      imageMod.rotation.y = Math.sin(t * 0.9) * 0.35;
      for (let b = 0; b < audioBars.length; b++) {
        const h = 0.28 + 0.72 * Math.abs(Math.sin(t * 4.2 + b * 0.72));
        audioBars[b].scale.y = h;
      }

      for (let i = 0; i < 4; i++) {
        const appear = easeOutCubic(smootherstep(ACTS[1].start + 0.5 + i * 0.75, ACTS[1].start + 1.3 + i * 0.75, t));
        apiModules[i].scale.setScalar(Math.max(0.001, appear * allApisVis));
        modAnchors[i].opacity = appear * allApisVis;
      }
      for (let i = 0; i < allApisBeamMats.length; i++) {
        allApisBeamMats[i].uniforms.uTime.value = t;
        allApisBeamMats[i].uniforms.uOpacity.value = allApisVis * 0.95;
      }
    }

    // ── ACT 03: Subscriptions -> Standard API (29.914 -> 43.146s) ─────────────
    const subsVis = envelope(t, ACTS[2].start - 0.2, ACTS[2].end + 0.3, 0.65, 0.65);
    subsGroup.visible = subsVis > 0.002;
    if (subsGroup.visible) {
      const snap1 = easeInOutCubic(smootherstep(BEATS.subsSnap - 0.55, BEATS.subsSnap + 0.08, t));
      const snap2 = easeInOutCubic(smootherstep(BEATS.subsSnap - 0.25, BEATS.subsSnap + 0.38, t));

      // Cards glide from idle left (-5.0) straight into Mode B private docking slots (-2.45)
      subCard1.position.set(-5.0 + snap1 * 2.45, 1.05 - snap1 * 0.22 + Math.sin(t * 1.4) * (1 - snap1) * 0.1, 0.15);
      subCard1.rotation.set(0.1 * (1 - snap1), 0.25 - snap1 * 0.18, -0.06 * (1 - snap1));
      subCard1.scale.setScalar(subsVis);

      subCard2.position.set(-5.0 + snap2 * 2.45, -1.05 + snap2 * 0.22 + Math.cos(t * 1.3) * (1 - snap2) * 0.1, 0.15);
      subCard2.rotation.set(-0.1 * (1 - snap2), 0.25 - snap2 * 0.18, 0.06 * (1 - snap2));
      subCard2.scale.setScalar(subsVis);

      sub1Anchor.worldPos.set(subCard1.position.x - 0.95, subCard1.position.y + 0.72, subCard1.position.z);
      sub1Anchor.opacity = subsVis;
      sub2Anchor.worldPos.set(subCard2.position.x - 0.95, subCard2.position.y - 0.72, subCard2.position.z);
      sub2Anchor.opacity = subsVis;

      const ignited = easeOutCubic(smootherstep(BEATS.subsSnap, BEATS.subsSnap + 0.9, t));
      modeBRailMat.opacity = subsVis * (0.2 + ignited * 0.72);

      for (let i = 0; i < 3; i++) {
        toolNodes[i].rotation.y = t * 0.8 + i;
        toolNodes[i].rotation.x = t * 0.45;
        toolNodes[i].scale.setScalar(Math.max(0.001, subsVis * (0.35 + ignited * 0.65)));
        toolAnchors[i].opacity = subsVis * ignited;
      }
      for (const m of subsBeamMats) {
        m.uniforms.uTime.value = t;
        m.uniforms.uOpacity.value = subsVis * ignited * 0.95;
      }
    }

    // ── ACT 04: Agent Hard Spend Caps ($5.00 Guillotine Cutoff) ───────────────
    const capsVis = envelope(t, ACTS[3].start - 0.2, ACTS[3].end + 0.3, 0.65, 0.65);
    capsGroup.visible = capsVis > 0.002;
    if (capsGroup.visible) {
      // Calm neighbor agents
      meterLeft.fillMesh.scale.y = meterLeft.height * (0.32 + 0.04 * Math.sin(t * 2.1));
      meterRight.fillMesh.scale.y = meterRight.height * (0.24 + 0.03 * Math.cos(t * 1.8));
      capLeftAnchor.opacity = capsVis * 0.9;
      capRightAnchor.opacity = capsVis * 0.9;

      // Hero Agent #1 runaway spend surge -> slammed at 49.65s!
      const surge = smootherstep(ACTS[3].start + 0.6, BEATS.capSlam, t);
      const slammed = t >= BEATS.capSlam;
      const slamDt = t - BEATS.capSlam;

      meterHero.fillMesh.scale.y = Math.max(0.08, meterHero.height * (0.14 + surge * 0.86));

      // Flash warning crimson right on ceiling impact, then settle to clean hard-locked state
      const postFlash = slammed ? Math.exp(-Math.max(0, slamDt) * 1.4) : 0;
      const preHeat = smootherstep(BEATS.capSlam - 1.4, BEATS.capSlam, t) * (slammed ? 0 : 1);
      const redMix = Math.max(preHeat * 0.65, postFlash);

      meterHero.fillMat.color.setRGB(1.0, 1.0 - redMix * 0.72, 1.0 - redMix * 0.77);
      meterHero.ceilMat.color.setRGB(1.0, 1.0 - redMix * 0.72, 1.0 - redMix * 0.77);
      gateAlertStripMat.opacity = slammed ? 0.95 : preHeat * 0.45;
      alertMix = Math.max(alertMix, postFlash * 0.95);
      alertLight.intensity = Math.max(alertLight.intensity, postFlash * 4.2);

      // Guillotine gate drops brutally from y=3.6 -> y=1.42 in 120ms!
      const dropU = easeOutExpo(clamp01((t - (BEATS.capSlam - 0.1)) / 0.14));
      gateGroup.position.y = 3.6 - dropU * 2.18;

      // Runaway top feed beam cuts dead instantaneously at slam!
      runawayBeam.visible = !slammed && capsVis > 0.05;
      runawayBeamMat.uniforms.uTime.value = t;
      runawayBeamMat.uniforms.uOpacity.value = capsVis * (0.5 + preHeat * 0.5);

      // Horizontal crimson shockwave ring on slam
      if (slammed && slamDt < 1.5) {
        slamWave.visible = true;
        const wu = easeOutExpo(slamDt / 1.5);
        slamWave.scale.setScalar(0.65 + wu * 4.8);
        slamWaveMat.opacity = (1 - wu) * 0.95;
      } else {
        slamWave.visible = false;
      }

      capHeroAnchor.opacity = capsVis;
    }

    // ── ACT 05: 4 Native Dialects Canonical Prism (54.15 -> 67.33s) ───────────
    const dialVis = envelope(t, ACTS[4].start - 0.2, ACTS[4].end + 0.3, 0.65, 0.65);
    dialectGroup.visible = dialVis > 0.002;
    if (dialectGroup.visible) {
      prismMesh.rotation.y = t * 0.75;
      prismMesh.rotation.x = Math.sin(t * 0.5) * 0.35;
      prismMesh.scale.setScalar(Math.max(0.001, dialVis));
      for (const a of dialectLeftAnchors) a.opacity = dialVis;
      for (const a of dialectRightAnchors) a.opacity = dialVis;
      for (const m of dialectBeamMats) {
        m.uniforms.uTime.value = t;
        m.uniforms.uOpacity.value = dialVis * 0.92;
      }
    }

    // ── ACT 06: 0% Markup P2P Market + Pillars (67.33 -> 81.48s) ──────────────
    const mktVis = envelope(t, ACTS[5].start - 0.2, ACTS[5].end + 0.3, 0.65, 0.65);
    marketGroup.visible = mktVis > 0.002;
    if (marketGroup.visible) {
      exchangeDial.rotation.z = -t * 0.22;
      exchangeDialMat.opacity = mktVis * 0.55;

      const orderVis = envelope(t, ACTS[5].start - 0.1, BEATS.marketCompare + 0.75, 0.6, 0.65);
      marketOrderGroup.visible = orderVis > 0.002;
      for (let i = 0; i < 3; i++) {
        supplyAnchors[i].opacity = orderVis;
        demandAnchors[i].opacity = orderVis;
      }
      for (const m of marketBeamMats) {
        m.uniforms.uTime.value = t;
        m.uniforms.uOpacity.value = orderVis * 0.9;
      }
    }

    const cmpVis = envelope(t, BEATS.marketCompare - 0.15, ACTS[5].end + 0.3, 0.65, 0.6);
    compareGroup.visible = cmpVis > 0.002;
    if (compareGroup.visible) {
      const rise = easeOutCubic(smootherstep(BEATS.marketCompare, BEATS.marketCompare + 1.25, t));
      ghostPillar.scale.y = Math.max(0.01, rise * 2.35);
      heroPillar.scale.y = Math.max(0.01, rise * 3.85);
      cmpLeftAnchor.worldPos.set(-2.45, -2.55 + ghostPillar.scale.y + 0.35, 0.8);
      cmpRightAnchor.worldPos.set(2.45, -2.55 + heroPillar.scale.y + 0.35, 0.8);
      cmpLeftAnchor.opacity = cmpVis * rise;
      cmpRightAnchor.opacity = cmpVis * rise;
    }

    // ── ACT 07: ZDR Aperture Tunnel -> SHA-256 Laser Sweep -> Finale ──────────
    const zdrVis = envelope(t, ACTS[6].start - 0.2, BEATS.zdrEnd + 0.35, 0.55, 0.65);
    zdrGroup.visible = zdrVis > 0.002;
    for (const m of zdrBeamMats) {
      m.uniforms.uTime.value = t;
      m.uniforms.uOpacity.value = zdrVis * 0.92;
    }

    const scanVis = envelope(t, BEATS.attestStart, BEATS.finaleStart + 0.2, 0.4, 0.55);
    scanPlane.visible = scanVis > 0.002;
    if (scanPlane.visible) {
      const sweepU = smootherstep(BEATS.attestStart + 0.1, BEATS.attestLock + 0.5, t);
      scanPlane.position.set(-3.1 + sweepU * 6.2, 0, 0);
      scanPlaneMat.uniforms.uTime.value = t;
      scanPlaneMat.uniforms.uOpacity.value = scanVis * 0.95;
      attestWireMat.opacity = scanVis * (0.38 + 0.22 * Math.sin(t * 14));
    } else {
      attestWireMat.opacity = 0;
    }

    // Finale center anchor
    ringCenterAnchor.worldPos.set(0, 0, 0);
    ringCenterAnchor.opacity = smootherstep(BEATS.finaleStart, BEATS.finaleStart + 1.35, t);

    // ── Update Shared Photons along whichever Stream Act is active ────────────
    let activeCurves: StreamCurve[] = [];
    let activeStreamOpacity = 0;
    if (allApisVis > 0.15) {
      activeCurves = allApisCurves;
      activeStreamOpacity = allApisVis;
    } else if (subsVis > 0.15 && t >= BEATS.subsSnap) {
      activeCurves = subsCurves;
      activeStreamOpacity = subsVis;
    } else if (dialVis > 0.15) {
      activeCurves = dialectCurves;
      activeStreamOpacity = dialVis;
    } else if (mktVis > 0.15 && t < BEATS.marketCompare + 0.3) {
      activeCurves = marketCurves;
      activeStreamOpacity = mktVis;
    } else if (revVis > 0.15) {
      activeCurves = revealCurves;
      activeStreamOpacity = revVis;
    }

    photonMesh.visible = activeCurves.length > 0 && activeStreamOpacity > 0.05;
    if (photonMesh.visible) {
      photonMat.opacity = activeStreamOpacity * 0.92;
      for (let i = 0; i < photonCount; i++) {
        const sc = activeCurves[i % activeCurves.length];
        const frac = (t * sc.speed * 0.8 + sc.phase + (i / photonCount)) % 1.0;
        sc.curve.getPointAt(clamp01(frac), pPos);
        dummy.position.copy(pPos);
        const edgeScale = Math.sin(frac * Math.PI);
        dummy.scale.setScalar(0.45 + edgeScale * 0.85);
        dummy.rotation.set(0, 0, 0);
        dummy.updateMatrix();
        photonMesh.setMatrixAt(i, dummy.matrix);
      }
      photonMesh.instanceMatrix.needsUpdate = true;
    }

    // Update Grid Shader Uniforms
    gridMat.uniforms.uPulseRadius.value = pulseRadius;
    gridMat.uniforms.uPulseStrength.value = pulseStrength;
    gridMat.uniforms.uAlertMix.value = alertMix;
  };

  return { scene, anchors, update };
}
