import * as THREE from 'three';

import {
  clamp01,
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
  id: string;
  world: THREE.Vector3;
  visibleOpacity: number;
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

/** Soft circular bokeh dot sprite texture so spatial dust never renders as harsh squares. */
function createCircularDotTexture(): THREE.CanvasTexture {
  const size = 64;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grad.addColorStop(0.0, 'rgba(255,255,255,1.0)');
    grad.addColorStop(0.32, 'rgba(255,255,255,0.65)');
    grad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

interface ShatterPiece {
  origin: THREE.Vector3;
  velocity: THREE.Vector3;
  spin: THREE.Vector3;
}

interface StreamCurve {
  curve: THREE.CatmullRomCurve3;
  speed: number;
  phase: number;
}

export function createWorld(envMap: THREE.Texture): WorldController {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x050506);
  scene.fog = new THREE.FogExp2(0x050506, 0.032);
  scene.environment = envMap;

  // ── Architectural Studio Lighting ──────────────────────────────────────────
  const keyLight = new THREE.DirectionalLight(0xffffff, 3.0);
  keyLight.position.set(5.5, 8.5, 6.5);
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0xeef2f7, 2.2);
  rimLight.position.set(-7.0, 3.5, -5.5);
  scene.add(rimLight);

  const frontFill = new THREE.DirectionalLight(0xdce1ea, 0.75);
  frontFill.position.set(-3.5, 1.8, 7.5);
  scene.add(frontFill);

  const underFill = new THREE.PointLight(0xffffff, 1.4, 16, 1.6);
  underFill.position.set(0, -2.2, 2.2);
  scene.add(underFill);

  const alertLight = new THREE.PointLight(0xd93829, 0, 14, 1.4);
  alertLight.position.set(0, 0.2, 1.6);
  scene.add(alertLight);

  // ── 1. Infinite Architectural Blueprint Floor ──────────────────────────────
  const gridMat = createBlueprintGridMaterial();
  const gridFloor = new THREE.Mesh(new THREE.PlaneGeometry(64, 64, 1, 1), gridMat);
  gridFloor.rotation.x = -Math.PI / 2;
  gridFloor.position.y = -2.45;
  scene.add(gridFloor);

  // ── 2. Ambient Spatial Calibration Bokeh Dust Field ────────────────────────
  const dustCount = 380;
  const dustPositions = new Float32Array(dustCount * 3);
  for (let i = 0; i < dustCount; i++) {
    const r = 3.2 + seededRandom(i * 3 + 1) * 14.5;
    const theta = seededRandom(i * 3 + 2) * Math.PI * 2;
    const y = (seededRandom(i * 3 + 3) - 0.5) * 9.0;
    dustPositions[i * 3] = Math.cos(theta) * r;
    dustPositions[i * 3 + 1] = y;
    dustPositions[i * 3 + 2] = Math.sin(theta) * r;
  }
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPositions, 3));
  const dotTex = createCircularDotTexture();
  const dustMat = new THREE.PointsMaterial({
    color: 0xdce0e8,
    map: dotTex,
    size: 0.08,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const dustField = new THREE.Points(dustGeo, dustMat);
  scene.add(dustField);

  // ── 3. ACT I: The Black-Box Monolith (64 shattering obsidian sub-cubes) ────
  const blackBoxGroup = new THREE.Group();
  scene.add(blackBoxGroup);

  const pieceCount = 64;
  const pieces: ShatterPiece[] = [];
  const subSize = 0.46;
  const gap = 0.535;
  for (let ix = 0; ix < 4; ix++) {
    for (let iy = 0; iy < 4; iy++) {
      for (let iz = 0; iz < 4; iz++) {
        const ox = (ix - 1.5) * gap;
        const oy = (iy - 1.5) * gap;
        const oz = (iz - 1.5) * gap;
        const origin = new THREE.Vector3(ox, oy, oz);
        const seed = ix * 16 + iy * 4 + iz + 1;
        const radial = origin.clone().normalize();
        const speed = 2.6 + seededRandom(seed * 7) * 3.8;
        pieces.push({
          origin,
          velocity: radial
            .multiplyScalar(speed)
            .add(
              new THREE.Vector3(
                (seededRandom(seed * 11) - 0.5) * 1.6,
                (seededRandom(seed * 13) - 0.5) * 1.6,
                (seededRandom(seed * 17) - 0.5) * 1.6,
              ),
            ),
          spin: new THREE.Vector3(
            (seededRandom(seed * 19) - 0.5) * 4.2,
            (seededRandom(seed * 23) - 0.5) * 4.2,
            (seededRandom(seed * 29) - 0.5) * 4.2,
          ),
        });
      }
    }
  }

  const shardGeo = new THREE.BoxGeometry(subSize, subSize, subSize);
  const shardMat = new THREE.MeshPhysicalMaterial({
    color: 0x17181c,
    metalness: 0.82,
    roughness: 0.22,
    clearcoat: 0.85,
    clearcoatRoughness: 0.14,
    emissive: new THREE.Color(0x3a0705),
    emissiveIntensity: 0.65,
    transparent: true,
    opacity: 1,
  });
  const shardMesh = new THREE.InstancedMesh(shardGeo, shardMat, pieceCount);
  blackBoxGroup.add(shardMesh);

  const coreMat = new THREE.MeshBasicMaterial({
    color: 0xe5483b,
    transparent: true,
    opacity: 0.85,
    blending: THREE.AdditiveBlending,
  });
  const crimsonCore = new THREE.Mesh(new THREE.BoxGeometry(1.42, 1.42, 1.42), coreMat);
  blackBoxGroup.add(crimsonCore);

  const cageGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(2.3, 2.3, 2.3));
  const cageMat = new THREE.LineBasicMaterial({
    color: 0xe5483b,
    transparent: true,
    opacity: 0.9,
  });
  const cageLines = new THREE.LineSegments(cageGeo, cageMat);
  blackBoxGroup.add(cageLines);

  const crimsonBeams: THREE.ShaderMaterial[] = [];
  const leakGroup = new THREE.Group();
  blackBoxGroup.add(leakGroup);
  const leakDirs: Array<[number, number, number]> = [
    [-4.8, 1.2, -0.5],
    [-4.4, -1.1, 0.7],
    [4.6, 1.4, 0.3],
    [4.9, -0.9, -0.6],
    [0.5, 3.3, -0.8],
    [-0.7, -2.3, 0.8],
  ];
  for (let i = 0; i < leakDirs.length; i++) {
    const [dx, dy, dz] = leakDirs[i];
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(dx * 0.45, dy * 0.55 + (i % 2 === 0 ? 0.35 : -0.35), dz * 0.5),
      new THREE.Vector3(dx, dy, dz),
    ]);
    const mat = createOpticalBeamMaterial({
      speed: 0.85 + i * 0.11,
      phase: i * 0.23,
      baseAlpha: 0.18,
      color: new THREE.Color(0xe5483b),
    });
    crimsonBeams.push(mat);
    leakGroup.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 36, 0.015, 8, false), mat));
  }

  const slicerMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const slicerRing = new THREE.Mesh(new THREE.TorusGeometry(1.0, 0.022, 16, 128), slicerMat);
  scene.add(slicerRing);

  // ── 4. HERO SCULPTURE: The Norm Ring (○) ───────────────────────────────────
  const ringGroup = new THREE.Group();
  scene.add(ringGroup);

  const ringBodyMat = new THREE.MeshPhysicalMaterial({
    color: 0x1a1b1e,
    metalness: 0.94,
    roughness: 0.14,
    clearcoat: 1.0,
    clearcoatRoughness: 0.08,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 0.02,
    envMapIntensity: 1.55,
  });
  const ringBody = new THREE.Mesh(new THREE.TorusGeometry(1.88, 0.34, 64, 180), ringBodyMat);
  ringGroup.add(ringBody);

  const innerRimMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.92,
  });
  const innerRim = new THREE.Mesh(new THREE.TorusGeometry(1.535, 0.014, 16, 160), innerRimMat);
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

  // ── 5. ACT II: Hero Flow Beams ("进来 -> 穿过环 -> 出去") ──────────────────
  const revealBeamsGroup = new THREE.Group();
  scene.add(revealBeamsGroup);
  const revealBeamMats: THREE.ShaderMaterial[] = [];
  const revealCurves: StreamCurve[] = [];

  const addFlowCurve = (
    parent: THREE.Group,
    points: THREE.Vector3[],
    matList: THREE.ShaderMaterial[],
    curveList: StreamCurve[],
    radius: number,
    speed: number,
    phase: number,
    baseAlpha = 0.2,
  ): void => {
    const curve = new THREE.CatmullRomCurve3(points);
    const mat = createOpticalBeamMaterial({ speed, phase, baseAlpha });
    matList.push(mat);
    curveList.push({ curve, speed, phase });
    parent.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 64, radius, 8, false), mat));
  };

  addFlowCurve(
    revealBeamsGroup,
    [new THREE.Vector3(-6.2, 0.95, 0), new THREE.Vector3(-3.2, 0.92, 0), new THREE.Vector3(-1.3, 0.12, 0), new THREE.Vector3(0, 0, 0)],
    revealBeamMats,
    revealCurves,
    0.016,
    0.44,
    0.0,
    0.24,
  );
  addFlowCurve(
    revealBeamsGroup,
    [new THREE.Vector3(-6.2, -0.95, 0), new THREE.Vector3(-3.2, -0.92, 0), new THREE.Vector3(-1.3, -0.12, 0), new THREE.Vector3(0, 0, 0)],
    revealBeamMats,
    revealCurves,
    0.016,
    0.44,
    0.32,
    0.24,
  );

  const revealOutY = [1.55, 0.52, -0.52, -1.55];
  revealOutY.forEach((y, idx) => {
    addFlowCurve(
      revealBeamsGroup,
      [new THREE.Vector3(0, 0, 0), new THREE.Vector3(1.5, y * 0.25, 0), new THREE.Vector3(3.4, y * 0.96, 0), new THREE.Vector3(6.2, y, 0)],
      revealBeamMats,
      revealCurves,
      0.014,
      0.48 + idx * 0.04,
      0.16 * idx,
      0.2,
    );
  });

  // ── 6. ACT III: Dual-Plane Identity Isolation (Ed25519 vs sk-norm-…) ────────
  const identityGroup = new THREE.Group();
  scene.add(identityGroup);

  const dividerMat = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    roughness: 0.08,
    metalness: 0.1,
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const dividerPlane = new THREE.Mesh(new THREE.PlaneGeometry(11.6, 5.2), dividerMat);
  dividerPlane.rotation.x = -Math.PI / 2;
  identityGroup.add(dividerPlane);

  const dividerEdgeMat = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
  });
  const dividerEdge = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.PlaneGeometry(11.6, 5.2)),
    dividerEdgeMat,
  );
  dividerEdge.rotation.x = -Math.PI / 2;
  identityGroup.add(dividerEdge);

  const edKeyGroup = new THREE.Group();
  edKeyGroup.position.set(-3.1, 1.32, 0.4);
  identityGroup.add(edKeyGroup);

  const edBitCount = 64;
  const edBitMat = new THREE.MeshStandardMaterial({
    color: 0xf0f2f5,
    metalness: 0.85,
    roughness: 0.18,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 0.35,
    transparent: true,
    opacity: 0,
  });
  const edBits = new THREE.InstancedMesh(new THREE.BoxGeometry(0.032, 0.18, 0.032), edBitMat, edBitCount);
  for (let i = 0; i < edBitCount; i++) {
    const a = (i / edBitCount) * Math.PI * 2;
    const h = 0.55 + seededRandom(i * 5 + 3) * 1.15;
    dummy.position.set(Math.cos(a) * 0.82, 0, Math.sin(a) * 0.82);
    dummy.rotation.set(0, -a, 0);
    dummy.scale.set(1, h, 1);
    dummy.updateMatrix();
    edBits.setMatrixAt(i, dummy.matrix);
  }
  edBits.instanceMatrix.needsUpdate = true;
  edKeyGroup.add(edBits);

  const edHaloMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
  });
  const edHalo = new THREE.Mesh(new THREE.TorusGeometry(0.82, 0.012, 12, 96), edHaloMat);
  edHalo.rotation.x = Math.PI / 2;
  edKeyGroup.add(edHalo);

  const mgmtBeamMats: THREE.ShaderMaterial[] = [];
  const mgmtCurves: StreamCurve[] = [];
  addFlowCurve(
    identityGroup,
    [
      new THREE.Vector3(-2.3, 1.32, 0.4),
      new THREE.Vector3(-1.2, 1.85, 0.2),
      new THREE.Vector3(0.0, 1.88, 0.0),
    ],
    mgmtBeamMats,
    mgmtCurves,
    0.02,
    0.55,
    0.1,
    0.26,
  );

  const tokenBeamMats: THREE.ShaderMaterial[] = [];
  const tokenCurves: StreamCurve[] = [];
  addFlowCurve(
    identityGroup,
    [
      new THREE.Vector3(-5.8, -0.92, 0),
      new THREE.Vector3(-1.8, -0.92, 0),
      new THREE.Vector3(0.0, -0.92, 0),
      new THREE.Vector3(5.8, -0.92, 0),
    ],
    tokenBeamMats,
    tokenCurves,
    0.024,
    0.72,
    0.0,
    0.34,
  );

  const tokenGateMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
  });
  const tokenGate = new THREE.Mesh(new THREE.TorusGeometry(0.38, 0.015, 12, 64), tokenGateMat);
  tokenGate.position.set(-3.1, -0.92, 0);
  tokenGate.rotation.y = Math.PI / 2;
  identityGroup.add(tokenGate);

  // ── 7. ACT IV: 4 + 4 Dialect Canonical Bridge & Crystal Octahedron Hub ────
  const dialectGroup = new THREE.Group();
  scene.add(dialectGroup);

  const prismGroup = new THREE.Group();
  dialectGroup.add(prismGroup);

  const prismMat = new THREE.MeshPhysicalMaterial({
    color: 0xeaf0ff,
    metalness: 0.25,
    roughness: 0.06,
    transmission: 0.72,
    ior: 1.55,
    thickness: 1.4,
    clearcoat: 1.0,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 0.14,
    transparent: true,
    opacity: 0,
  });
  const prismGeo = new THREE.OctahedronGeometry(0.84, 0);
  const prismMesh = new THREE.Mesh(prismGeo, prismMat);
  prismGroup.add(prismMesh);

  const prismEdgesMat = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
  });
  const prismEdges = new THREE.LineSegments(new THREE.EdgesGeometry(prismGeo), prismEdgesMat);
  prismGroup.add(prismEdges);

  const prismCoreMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
  });
  const prismCore = new THREE.Mesh(new THREE.OctahedronGeometry(0.28, 0), prismCoreMat);
  prismGroup.add(prismCore);

  const portalX = 4.15;
  const inYs = [1.55, 0.52, -0.52, -1.55];
  const outYs = [1.75, 0.875, 0.0, -0.875, -1.75];
  const dialectBeamMats: THREE.ShaderMaterial[] = [];
  const dialectCurves: StreamCurve[] = [];

  const portalRingGeo = new THREE.TorusGeometry(0.13, 0.015, 10, 36);
  const portalMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
  });

  inYs.forEach((y, i) => {
    const portal = new THREE.Mesh(portalRingGeo, portalMat);
    portal.position.set(-portalX, y, 0);
    portal.rotation.y = Math.PI / 2;
    dialectGroup.add(portal);

    addFlowCurve(
      dialectGroup,
      [
        new THREE.Vector3(-portalX, y, 0),
        new THREE.Vector3(-2.5, y * 0.88, (i % 2 === 0 ? 1 : -1) * 0.2),
        new THREE.Vector3(-1.05, y * 0.2, 0),
        new THREE.Vector3(0, 0, 0),
      ],
      dialectBeamMats,
      dialectCurves,
      0.016,
      0.56 + i * 0.04,
      i * 0.24,
      0.24,
    );
  });

  outYs.forEach((y, i) => {
    const portal = new THREE.Mesh(portalRingGeo, portalMat);
    portal.position.set(portalX, y, 0);
    portal.rotation.y = Math.PI / 2;
    dialectGroup.add(portal);

    addFlowCurve(
      dialectGroup,
      [
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(1.05, y * 0.22, 0),
        new THREE.Vector3(2.55, y * 0.88, (i % 2 === 0 ? -1 : 1) * 0.2),
        new THREE.Vector3(portalX, y, 0),
      ],
      dialectBeamMats,
      dialectCurves,
      0.016,
      0.58 + i * 0.035,
      0.1 + i * 0.19,
      0.24,
    );
  });

  // ── 8. ACT V: P2P Open Market Under Specifications ─────────────────────────
  // Left: Upstream Provider Peer Nodes (listing per-model at <= 100% official price)
  // Center (inside Ring): Open Specification Caliper Frame + Whitelist Optical Lens
  // Right: Downstream Consumer Peer Nodes (calling & settling 100% Token value directly P2P)
  const marketGroup = new THREE.Group();
  scene.add(marketGroup);

  const mktPeerX = 4.25;
  const mktSupplyYs = [1.35, 0.45, -0.45, -1.35];
  const mktRates = [0.85, 0.8, 0.7, 0.65]; // price_rate_bps / 10000 (all <= 100% official)
  const mktConsumerYs = [1.05, 0.0, -1.05];

  const mktSlabMat = new THREE.MeshPhysicalMaterial({
    color: 0x15161a,
    metalness: 0.78,
    roughness: 0.2,
    clearcoat: 0.9,
    transparent: true,
    opacity: 0,
  });
  const mktEdgeMat = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
  });
  const mktRateFillMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
  });
  const mktPeerRingMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
  });

  // Left: 4 sculptural per-model listing slabs with calibrated <=100% price gauge bars
  const mktSlabs: THREE.Group[] = [];
  mktSupplyYs.forEach((y, i) => {
    const slab = new THREE.Group();
    slab.position.set(-mktPeerX, y, (i % 2 === 0 ? 1 : -1) * 0.22);

    const frameMesh = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.34, 0.08), mktSlabMat);
    slab.add(frameMesh);
    slab.add(new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1.2, 0.36, 0.1)), mktEdgeMat));

    // Calibrated rate fill bar inside the slab (width proportional to official price %)
    const fillW = 1.04 * mktRates[i];
    const fillBar = new THREE.Mesh(new THREE.BoxGeometry(fillW, 0.075, 0.095), mktRateFillMat);
    fillBar.position.set(-0.52 + fillW * 0.5, -0.07, 0);
    slab.add(fillBar);

    marketGroup.add(slab);
    mktSlabs.push(slab);
  });

  // Right: 3 sculptural downstream consumer peer nodes (octahedral + orbital ring)
  const mktConsumerNodes: THREE.Group[] = [];
  mktConsumerYs.forEach((y, i) => {
    const node = new THREE.Group();
    node.position.set(mktPeerX, y, (i - 1) * 0.28);

    const core = new THREE.Mesh(new THREE.OctahedronGeometry(0.2, 0), mktSlabMat);
    node.add(core);
    node.add(new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.OctahedronGeometry(0.21, 0)), mktEdgeMat));

    const halo = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.012, 10, 48), mktPeerRingMat);
    halo.rotation.y = Math.PI / 2;
    node.add(halo);

    marketGroup.add(node);
    mktConsumerNodes.push(node);
  });

  // Center inside Ring: Precision Open Specification Frame (dual counter-rotating caliper rings + crosshair grid)
  const specLensGroup = new THREE.Group();
  marketGroup.add(specLensGroup);

  const specRingMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
  });
  const specRingOuter = new THREE.Mesh(new THREE.TorusGeometry(1.18, 0.012, 12, 96), specRingMat);
  specLensGroup.add(specRingOuter);

  const specRingInner = new THREE.Mesh(new THREE.TorusGeometry(0.82, 0.01, 12, 64), specRingMat);
  specRingInner.rotation.y = Math.PI / 6;
  specLensGroup.add(specRingInner);

  // Subtle horizontal specification boundary lines (<= 100% ceiling & trusted whitelist frame)
  const specFrameGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(1.75, 1.75, 0.02));
  const specFrameMat = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
  });
  const specFrame = new THREE.LineSegments(specFrameGeo, specFrameMat);
  specLensGroup.add(specFrame);

  // Bidirectional P2P Arcs passing cleanly through the Specification Aperture:
  // Upper arcs: Inference (Provider -> Consumer); Lower arcs: Direct 100% Value Settlement (Consumer -> Provider)
  const mktBeamMats: THREE.ShaderMaterial[] = [];
  const mktCurves: StreamCurve[] = [];

  const p2pPairs: Array<[number, number, number]> = [
    [0, 0, 0.38],
    [1, 0, 0.14],
    [2, 1, -0.14],
    [3, 2, -0.38],
  ];
  p2pPairs.forEach(([si, ci, zArc], idx) => {
    const sy = mktSupplyYs[si];
    const cy = mktConsumerYs[ci];
    // Forward P2P inference arc: Supply -> Spec Aperture -> Consumer
    addFlowCurve(
      marketGroup,
      [
        new THREE.Vector3(-mktPeerX + 0.62, sy, 0),
        new THREE.Vector3(-1.85, sy * 0.55 + 0.25, zArc),
        new THREE.Vector3(0.0, (sy + cy) * 0.22 + 0.18, zArc * 0.6),
        new THREE.Vector3(1.85, cy * 0.55 + 0.22, zArc),
        new THREE.Vector3(mktPeerX - 0.34, cy + 0.08, 0),
      ],
      mktBeamMats,
      mktCurves,
      0.015,
      0.56 + idx * 0.04,
      idx * 0.22,
      0.22,
    );
  });

  // Direct P2P Value Return Arcs: Consumer -> Spec Aperture -> Supply (100% Token Value, 0% Cut)
  [
    [0, 0, -0.35],
    [1, 2, 0.0],
    [2, 3, 0.35],
  ].forEach(([ci, si, zArc], idx) => {
    const cy = mktConsumerYs[ci];
    const sy = mktSupplyYs[si];
    addFlowCurve(
      marketGroup,
      [
        new THREE.Vector3(mktPeerX - 0.34, cy - 0.08, 0),
        new THREE.Vector3(1.9, cy * 0.55 - 0.35, zArc),
        new THREE.Vector3(0.0, (sy + cy) * 0.22 - 0.28, zArc * 0.6),
        new THREE.Vector3(-1.9, sy * 0.55 - 0.35, zArc),
        new THREE.Vector3(-mktPeerX + 0.62, sy - 0.08, 0),
      ],
      mktBeamMats,
      mktCurves,
      0.017,
      0.66 + idx * 0.05,
      0.15 + idx * 0.31,
      0.28,
    );
  });

  // Evenly-spaced glowing photon packets (shared cleanly across Act II, Act IV, and Act V)
  const packetCount = 42;
  const packetGeo = new THREE.SphereGeometry(0.032, 10, 10);
  const packetMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const packetMesh = new THREE.InstancedMesh(packetGeo, packetMat, packetCount);
  scene.add(packetMesh);

  // ── 9. ACT VI: Zero Data Retention Tunnel + AES-256-GCM Seal + D1 Slab ─────
  const zdrGroup = new THREE.Group();
  scene.add(zdrGroup);

  const streakCount = 130;
  const streakMeta: Array<{ r: number; angle: number; z0: number; speed: number; len: number }> = [];
  for (let i = 0; i < streakCount; i++) {
    streakMeta.push({
      r: 0.18 + seededRandom(i * 11 + 1) * 1.18,
      angle: seededRandom(i * 11 + 2) * Math.PI * 2,
      z0: (seededRandom(i * 11 + 3) - 0.5) * 18.0,
      speed: 5.5 + seededRandom(i * 11 + 4) * 5.0,
      len: 0.45 + seededRandom(i * 11 + 5) * 1.25,
    });
  }
  const streakMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const streakMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.012, 0.012, 1.0), streakMat, streakCount);
  zdrGroup.add(streakMesh);

  const sealGeo = new THREE.IcosahedronGeometry(0.76, 1);
  const sealMat = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
  });
  const sealCage = new THREE.LineSegments(new THREE.EdgesGeometry(sealGeo), sealMat);
  zdrGroup.add(sealCage);

  const d1Group = new THREE.Group();
  d1Group.position.set(0, -2.28, -1.2);
  zdrGroup.add(d1Group);

  const d1Mat = new THREE.MeshPhysicalMaterial({
    color: 0x0f1012,
    metalness: 0.85,
    roughness: 0.16,
    clearcoat: 1.0,
    transparent: true,
    opacity: 0,
  });
  const d1Slab = new THREE.Mesh(new THREE.BoxGeometry(4.4, 0.12, 3.2), d1Mat);
  d1Group.add(d1Slab);

  const d1EdgeMat = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
  });
  d1Group.add(new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(4.42, 0.14, 3.22)), d1EdgeMat));

  const dropCount = 12;
  const dropMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
  });
  const dropMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.016, 0.24, 0.016), dropMat, dropCount);
  zdrGroup.add(dropMesh);

  // ── 10. ACT VII: Nano-USD Conservation Pillars & SHA-256 Laser Scanner ─────
  const econGroup = new THREE.Group();
  scene.add(econGroup);

  const gasPillarMat = new THREE.MeshPhysicalMaterial({
    color: 0xc8ccd4,
    metalness: 0.65,
    roughness: 0.18,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 0.28,
    transparent: true,
    opacity: 0,
  });
  const gasPillar = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.52, 0.36), gasPillarMat);
  gasPillar.position.set(-4.1, -2.16, 0);
  econGroup.add(gasPillar);

  const gasPillarWireMat = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
  });
  const gasPillarWire = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(0.4, 0.56, 0.4)),
    gasPillarWireMat,
  );
  gasPillarWire.position.copy(gasPillar.position);
  econGroup.add(gasPillarWire);

  const tokenPillarMat = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    metalness: 0.3,
    roughness: 0.1,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 0.52,
    transparent: true,
    opacity: 0,
  });
  const tokenPillar = new THREE.Mesh(new THREE.BoxGeometry(0.56, 3.1, 0.56), tokenPillarMat);
  tokenPillar.position.set(4.1, -0.87, 0);
  econGroup.add(tokenPillar);

  const tokenPillarWireMat = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
  });
  const tokenPillarWire = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(0.62, 3.14, 0.62)),
    tokenPillarWireMat,
  );
  tokenPillarWire.position.copy(tokenPillar.position);
  econGroup.add(tokenPillarWire);

  const econArcMats: THREE.ShaderMaterial[] = [];
  const econCurves: StreamCurve[] = [];
  addFlowCurve(
    econGroup,
    [
      new THREE.Vector3(-4.1, -1.85, 0),
      new THREE.Vector3(-1.9, -0.8, 0),
      new THREE.Vector3(0.0, 0.0, 0),
      new THREE.Vector3(2.1, 0.35, 0),
      new THREE.Vector3(4.1, 0.55, 0),
    ],
    econArcMats,
    econCurves,
    0.015,
    0.62,
    0.0,
    0.26,
  );

  const scanMat = createScanPlaneMaterial();
  const scanPlane = new THREE.Mesh(new THREE.PlaneGeometry(0.95, 5.8), scanMat);
  scanPlane.rotation.y = Math.PI / 2;
  scene.add(scanPlane);

  // ── 11. Projected 3D Spatial Anchors ───────────────────────────────────────
  const anchors: SpatialAnchor[] = [
    // Act IV Dialects
    { id: 'in-chat', world: new THREE.Vector3(-portalX - 0.12, inYs[0], 0), visibleOpacity: 0 },
    { id: 'in-responses', world: new THREE.Vector3(-portalX - 0.12, inYs[1], 0), visibleOpacity: 0 },
    { id: 'in-anthropic', world: new THREE.Vector3(-portalX - 0.12, inYs[2], 0), visibleOpacity: 0 },
    { id: 'in-gemini', world: new THREE.Vector3(-portalX - 0.12, inYs[3], 0), visibleOpacity: 0 },
    { id: 'out-openai', world: new THREE.Vector3(portalX + 0.12, outYs[0], 0), visibleOpacity: 0 },
    { id: 'out-anthropic', world: new THREE.Vector3(portalX + 0.12, outYs[1], 0), visibleOpacity: 0 },
    { id: 'out-gemini', world: new THREE.Vector3(portalX + 0.12, outYs[2], 0), visibleOpacity: 0 },
    { id: 'out-deepseek', world: new THREE.Vector3(portalX + 0.12, outYs[3], 0), visibleOpacity: 0 },
    { id: 'out-qwen', world: new THREE.Vector3(portalX + 0.12, outYs[4], 0), visibleOpacity: 0 },
    // Act III Identity
    { id: 'id-ed25519', world: new THREE.Vector3(-3.1, 2.22, 0.4), visibleOpacity: 0 },
    { id: 'id-token', world: new THREE.Vector3(-3.1, -1.58, 0), visibleOpacity: 0 },
    // Act V P2P Open Market
    { id: 'mkt-supply-head', world: new THREE.Vector3(-mktPeerX, 2.02, 0), visibleOpacity: 0 },
    { id: 'mkt-m0', world: new THREE.Vector3(-mktPeerX - 0.65, mktSupplyYs[0], 0), visibleOpacity: 0 },
    { id: 'mkt-m1', world: new THREE.Vector3(-mktPeerX - 0.65, mktSupplyYs[1], 0), visibleOpacity: 0 },
    { id: 'mkt-m2', world: new THREE.Vector3(-mktPeerX - 0.65, mktSupplyYs[2], 0), visibleOpacity: 0 },
    { id: 'mkt-m3', world: new THREE.Vector3(-mktPeerX - 0.65, mktSupplyYs[3], 0), visibleOpacity: 0 },
    { id: 'mkt-consumer-head', world: new THREE.Vector3(mktPeerX, 1.85, 0), visibleOpacity: 0 },
    { id: 'mkt-c0', world: new THREE.Vector3(mktPeerX + 0.4, mktConsumerYs[0], 0), visibleOpacity: 0 },
    { id: 'mkt-c1', world: new THREE.Vector3(mktPeerX + 0.4, mktConsumerYs[1], 0), visibleOpacity: 0 },
    { id: 'mkt-c2', world: new THREE.Vector3(mktPeerX + 0.4, mktConsumerYs[2], 0), visibleOpacity: 0 },
    // Act VII Economics
    { id: 'econ-gas', world: new THREE.Vector3(-4.1, -1.42, 0), visibleOpacity: 0 },
    { id: 'econ-token', world: new THREE.Vector3(4.1, 1.05, 0), visibleOpacity: 0 },
    // Act VIII Finale
    { id: 'finale-center', world: new THREE.Vector3(0, 0, 0), visibleOpacity: 0 },
  ];

  // ── Frame Update (100% deterministic pure function of time `t`) ────────────
  const update = (t: number): void => {
    // 1. Blueprint Grid Floor
    gridMat.uniforms.uTime.value = t;
    const alertPhase = 1 - smootherstep(4.9, 6.2, t);
    gridMat.uniforms.uAlertMix.value = alertPhase;
    gridMat.uniforms.uOpacity.value =
      (0.55 + 0.45 * smootherstep(6.0, 9.0, t)) * (1 - 0.65 * smootherstep(60.5, 64.2, t));

    if (t >= 5.1 && t < 11.5) {
      const p = clamp01((t - 5.1) / 3.2);
      gridMat.uniforms.uPulseRadius.value = p * 12.0;
      gridMat.uniforms.uPulseStrength.value = (1 - p) * 1.1;
    } else if (t >= 34.4 && t < 38.0) {
      const p = clamp01((t - 34.4) / 2.8);
      gridMat.uniforms.uPulseRadius.value = p * 11.5;
      gridMat.uniforms.uPulseStrength.value = (1 - p) * 0.72;
    } else if (t >= 55.8 && t < 60.0) {
      const p = clamp01((t - 55.8) / 2.6);
      gridMat.uniforms.uPulseRadius.value = p * 12.5;
      gridMat.uniforms.uPulseStrength.value = (1 - p) * 1.25;
    } else {
      gridMat.uniforms.uPulseStrength.value = 0;
    }

    dustField.rotation.y = t * 0.025;
    dustMat.opacity = 0.4 * (1 - 0.55 * smootherstep(60.0, 64.5, t));

    // 2. Act I: Black-Box Monolith & Shatter (0–8.4s)
    const boxVisible = t < 8.4;
    blackBoxGroup.visible = boxVisible;
    alertLight.intensity = alertPhase * (3.2 + Math.sin(t * 7.5) * 0.75);

    if (boxVisible) {
      const shatterP = clamp01((t - 5.05) / 2.55);
      const shatterEase = easeOutExpo(shatterP);
      const fadeOut = 1 - smootherstep(6.2, 8.1, t);

      blackBoxGroup.rotation.y = t * 0.24 + shatterEase * 0.45;
      blackBoxGroup.rotation.x = Math.sin(t * 0.35) * 0.14;

      shardMat.opacity = fadeOut;
      shardMat.emissiveIntensity = (0.55 + 0.25 * Math.sin(t * 6.0)) * (1 - shatterP);
      coreMat.opacity = (0.75 + 0.2 * Math.sin(t * 6.5)) * (1 - smootherstep(4.8, 5.3, t));
      cageMat.opacity = 0.9 * (1 - smootherstep(4.85, 5.45, t));

      for (let i = 0; i < pieceCount; i++) {
        const piece = pieces[i];
        dummy.position.copy(piece.origin).addScaledVector(piece.velocity, shatterEase * 1.65);
        dummy.rotation.set(piece.spin.x * shatterEase, piece.spin.y * shatterEase, piece.spin.z * shatterEase);
        const s = Math.max(0.001, 1 - shatterP * 0.82);
        dummy.scale.setScalar(s);
        dummy.updateMatrix();
        shardMesh.setMatrixAt(i, dummy.matrix);
      }
      shardMesh.instanceMatrix.needsUpdate = true;

      const leakOp = 1 - smootherstep(4.9, 5.6, t);
      for (const m of crimsonBeams) {
        m.uniforms.uTime.value = t;
        m.uniforms.uOpacity.value = leakOp;
      }
    }

    const sliceP = clamp01((t - 4.95) / 1.9);
    const sliceActive = t >= 4.95 && t <= 7.4;
    slicerRing.visible = sliceActive;
    if (sliceActive) {
      const r = 0.12 + easeOutExpo(sliceP) * 5.8;
      slicerRing.scale.setScalar(r);
      slicerMat.opacity = Math.sin(sliceP * Math.PI) * 1.15;
    }

    // 3. HERO SCULPTURE: The Norm Ring
    const ringAppear = easeOutCubic(clamp01((t - 5.35) / 2.1));
    ringGroup.visible = ringAppear > 0.001;
    if (ringGroup.visible) {
      const finaleMix = smootherstep(58.5, 62.2, t);
      const scale = 0.25 + ringAppear * 0.75;
      ringGroup.scale.setScalar(scale);

      let targetRotY = Math.sin(t * 0.26) * 0.24;
      let targetRotX = Math.cos(t * 0.21) * 0.08;

      const act4Mix = envelope(t, 24.0, 34.2, 1.2, 1.0);
      targetRotY = THREE.MathUtils.lerp(targetRotY, 0.22, act4Mix * 0.7);

      const act5Mix = envelope(t, 33.8, 43.2, 1.0, 1.0);
      targetRotY = THREE.MathUtils.lerp(targetRotY, -0.14, act5Mix * 0.75);
      targetRotX = THREE.MathUtils.lerp(targetRotX, 0.04, act5Mix * 0.75);

      const act6Mix = envelope(t, 42.8, 50.2, 1.0, 1.0);
      targetRotY = THREE.MathUtils.lerp(targetRotY, 0.0, act6Mix);
      targetRotX = THREE.MathUtils.lerp(targetRotX, 0.0, act6Mix);

      ringGroup.rotation.y = THREE.MathUtils.lerp(targetRotY, 0.0, finaleMix);
      ringGroup.rotation.x = THREE.MathUtils.lerp(targetRotX, 0.0, finaleMix);

      vernierTicks.rotation.z = t * 0.045 * (1 - finaleMix * 0.85);
      tickMat.opacity = 0.52 * ringAppear * (1 - finaleMix * 0.82);
      outerHaloMat.opacity = 0.24 * ringAppear * (1 - finaleMix * 0.78);

      ringBodyMat.emissiveIntensity = 0.025 + finaleMix * 0.42;
      ringBodyMat.roughness = THREE.MathUtils.lerp(0.14, 0.18, finaleMix);
      innerRimMat.opacity = 0.9 + finaleMix * 0.1;
      chamferMat.opacity = 0.38 * (1 - finaleMix * 0.45);
    }

    // 4. Act II Hero Flow Beams + subtle Finale ambient echo
    const revealActEnv = envelope(t, 7.6, 16.5, 1.1, 0.9);
    const finaleEchoEnv = envelope(t, 59.2, 65.5, 1.8, 0.01) * 0.28;
    const revealEnv = Math.max(revealActEnv, finaleEchoEnv);
    revealBeamsGroup.visible = revealEnv > 0.002;
    if (revealBeamsGroup.visible) {
      for (const m of revealBeamMats) {
        m.uniforms.uTime.value = t;
        m.uniforms.uOpacity.value = revealEnv;
      }
    }

    // 5. Act III: Dual-Plane Identity Isolation (16–24.5s)
    const idEnv = envelope(t, 15.8, 24.8, 0.9, 0.9);
    identityGroup.visible = idEnv > 0.002;
    if (identityGroup.visible) {
      dividerMat.opacity = idEnv * 0.055;
      dividerEdgeMat.opacity = idEnv * 0.34;
      edBitMat.opacity = idEnv * 0.92;
      edHaloMat.opacity = idEnv * 0.75;
      tokenGateMat.opacity = idEnv * 0.85;

      edKeyGroup.rotation.y = t * 0.42;
      edKeyGroup.position.y = 1.32 + Math.sin(t * 1.4) * 0.06;
      tokenGate.rotation.z = -t * 0.85;

      for (const m of mgmtBeamMats) {
        m.uniforms.uTime.value = t;
        m.uniforms.uOpacity.value = idEnv;
      }
      for (const m of tokenBeamMats) {
        m.uniforms.uTime.value = t;
        m.uniforms.uOpacity.value = idEnv;
      }
    }

    // 6. Act IV: 4 + 4 Dialect Canonical Bridge (24.5–34s)
    const dxEnv = envelope(t, 24.3, 34.2, 0.9, 0.8);
    dialectGroup.visible = dxEnv > 0.002;
    if (dialectGroup.visible) {
      prismMat.opacity = dxEnv * 0.96;
      prismEdgesMat.opacity = dxEnv * 0.92;
      prismCoreMat.opacity = dxEnv * (0.62 + 0.18 * Math.sin(t * 4.0));
      portalMat.opacity = dxEnv * 0.9;

      prismGroup.rotation.y = t * 0.55;
      prismGroup.rotation.x = Math.sin(t * 0.4) * 0.25;
      const pScale = 0.6 + 0.4 * easeOutCubic(clamp01((t - 24.4) / 1.1));
      prismGroup.scale.setScalar(pScale);

      for (const m of dialectBeamMats) {
        m.uniforms.uTime.value = t;
        m.uniforms.uOpacity.value = dxEnv;
      }
    }

    // 7. Act V: P2P Open Market Under Specifications (34.0–43.0s)
    const mktEnv = envelope(t, 33.8, 43.2, 0.9, 0.85);
    marketGroup.visible = mktEnv > 0.002;
    if (marketGroup.visible) {
      mktSlabMat.opacity = mktEnv * 0.88;
      mktEdgeMat.opacity = mktEnv * 0.72;
      mktRateFillMat.opacity = mktEnv * 0.95;
      mktPeerRingMat.opacity = mktEnv * 0.85;
      specRingMat.opacity = mktEnv * 0.72;
      specFrameMat.opacity = mktEnv * 0.36;

      // Subtle architectural levitation on supply slabs & consumer nodes
      mktSlabs.forEach((slab, i) => {
        const enter = easeOutCubic(clamp01((t - (34.0 + i * 0.14)) / 0.85));
        slab.position.x = -mktPeerX - (1 - enter) * 1.2;
        slab.position.y = mktSupplyYs[i] + Math.sin(t * 1.1 + i * 1.2) * 0.04;
      });
      mktConsumerNodes.forEach((node, i) => {
        const enter = easeOutCubic(clamp01((t - (34.1 + i * 0.16)) / 0.85));
        node.position.x = mktPeerX + (1 - enter) * 1.2;
        node.rotation.y = t * 0.48 + i;
      });

      specRingOuter.rotation.z = t * 0.25;
      specRingInner.rotation.z = -t * 0.42;
      specRingInner.rotation.x = Math.sin(t * 0.5) * 0.35;
      specFrame.rotation.z = Math.sin(t * 0.18) * 0.08;

      for (const m of mktBeamMats) {
        m.uniforms.uTime.value = t;
        m.uniforms.uOpacity.value = mktEnv;
      }
    }

    // Evenly-spaced photon packets across whichever stream act is dominant (Act II, IV, or V)
    let activeCurves = revealCurves;
    let activePacketEnv = revealActEnv;
    if (dxEnv >= activePacketEnv) {
      activeCurves = dialectCurves;
      activePacketEnv = dxEnv;
    }
    if (mktEnv >= activePacketEnv) {
      activeCurves = mktCurves;
      activePacketEnv = mktEnv;
    }
    packetMesh.visible = activePacketEnv > 0.01;
    if (packetMesh.visible && activeCurves.length > 0) {
      packetMat.opacity = activePacketEnv * 0.9;
      const perCurve = Math.max(1, Math.floor(packetCount / activeCurves.length));
      let idx = 0;
      for (let c = 0; c < activeCurves.length; c++) {
        const entry = activeCurves[c];
        for (let k = 0; k < perCurve && idx < packetCount; k++, idx++) {
          const u = (t * entry.speed * 0.65 + entry.phase + k / perCurve) % 1;
          entry.curve.getPointAt(u, dummy.position);
          const edgeScale = Math.sin(u * Math.PI);
          dummy.scale.setScalar(0.35 + edgeScale * 0.9);
          dummy.rotation.set(0, 0, 0);
          dummy.updateMatrix();
          packetMesh.setMatrixAt(idx, dummy.matrix);
        }
      }
      for (; idx < packetCount; idx++) {
        dummy.scale.setScalar(0.0001);
        dummy.updateMatrix();
        packetMesh.setMatrixAt(idx, dummy.matrix);
      }
      packetMesh.instanceMatrix.needsUpdate = true;
    }

    // 8. Act VI: Zero Data Retention Tunnel (43.0–50.5s)
    const zdrEnv = envelope(t, 42.8, 50.8, 0.8, 0.8);
    zdrGroup.visible = zdrEnv > 0.002;
    if (zdrGroup.visible) {
      streakMat.opacity = zdrEnv * 0.76;
      for (let i = 0; i < streakCount; i++) {
        const s = streakMeta[i];
        const z = ((((s.z0 - t * s.speed) % 18) + 18) % 18) - 9;
        dummy.position.set(Math.cos(s.angle) * s.r, Math.sin(s.angle) * s.r, z);
        dummy.rotation.set(0, 0, 0);
        dummy.scale.set(1, 1, s.len);
        dummy.updateMatrix();
        streakMesh.setMatrixAt(i, dummy.matrix);
      }
      streakMesh.instanceMatrix.needsUpdate = true;

      const sealPulse = envelope(t, 44.5, 48.6, 0.75, 0.9);
      sealMat.opacity = sealPulse * 0.82;
      sealCage.rotation.y = t * 0.9;
      sealCage.rotation.x = t * 0.5;
      sealCage.scale.setScalar(0.85 + Math.sin(t * 2.5) * 0.08);

      d1Mat.opacity = zdrEnv * 0.92;
      d1EdgeMat.opacity = zdrEnv * 0.45;
      dropMat.opacity = zdrEnv * 0.78;
      for (let i = 0; i < dropCount; i++) {
        const phase = (t * 0.95 + i * 0.23) % 1;
        const x = ((i % 4) - 1.5) * 0.85;
        const z = -1.2 + (Math.floor(i / 4) - 1) * 0.65;
        const y = -0.35 - phase * 1.9;
        dummy.position.set(x, y, z);
        dummy.rotation.set(0, 0, 0);
        dummy.scale.set(1, 0.4 + Math.sin(phase * Math.PI) * 1.1, 1);
        dummy.updateMatrix();
        dropMesh.setMatrixAt(i, dummy.matrix);
      }
      dropMesh.instanceMatrix.needsUpdate = true;
    }

    // 9. Act VII: Nano-USD Conservation Pillars (50.5–54.8s) & SHA-256 Laser Sweep (54.3–58.5s)
    const econEnv = envelope(t, 50.3, 54.8, 0.65, 0.6);
    econGroup.visible = econEnv > 0.002;
    if (econGroup.visible) {
      const grow = easeOutCubic(clamp01((t - 50.4) / 1.05));
      gasPillarMat.opacity = econEnv * 0.92;
      gasPillarWireMat.opacity = econEnv * 0.65;
      tokenPillarMat.opacity = econEnv * 0.9;
      tokenPillarWireMat.opacity = econEnv * 0.58;

      gasPillar.scale.y = Math.max(0.01, grow);
      gasPillar.position.y = -2.42 + 0.26 * grow;
      gasPillarWire.scale.y = gasPillar.scale.y;
      gasPillarWire.position.y = gasPillar.position.y;

      tokenPillar.scale.y = Math.max(0.01, grow);
      tokenPillar.position.y = -2.42 + 1.55 * grow;
      tokenPillarWire.scale.y = tokenPillar.scale.y;
      tokenPillarWire.position.y = tokenPillar.position.y;

      for (const m of econArcMats) {
        m.uniforms.uTime.value = t;
        m.uniforms.uOpacity.value = econEnv;
      }
    }

    const scanEnv = envelope(t, 54.3, 58.4, 0.35, 0.55);
    scanPlane.visible = scanEnv > 0.002;
    if (scanPlane.visible) {
      const sweepP = clamp01((t - 54.4) / 3.4);
      scanPlane.position.x = -4.2 + sweepP * 8.4;
      scanMat.uniforms.uTime.value = t;
      scanMat.uniforms.uOpacity.value = scanEnv * 0.95;
    }
    attestWireMat.opacity = envelope(t, 54.8, 58.5, 0.7, 0.9) * 0.42;

    // 10. Update projected spatial anchor visibilities
    const finaleWordEnv = smootherstep(59.3, 61.0, t) * (1 - smootherstep(64.4, 65.0, t));
    for (const a of anchors) {
      if (a.id.startsWith('in-') || a.id.startsWith('out-')) {
        a.visibleOpacity = dxEnv;
      } else if (a.id.startsWith('id-')) {
        a.visibleOpacity = idEnv;
      } else if (a.id.startsWith('mkt-')) {
        a.visibleOpacity = mktEnv;
      } else if (a.id.startsWith('econ-')) {
        a.visibleOpacity = econEnv;
      } else if (a.id === 'finale-center') {
        a.visibleOpacity = finaleWordEnv;
      }
    }
  };

  return { scene, anchors, update };
}
