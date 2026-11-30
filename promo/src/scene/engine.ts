import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';

import { evaluateCamera } from '../timeline';
import { createStudioEnvironment } from './environment';
import { CinemaGradeShader } from './shaders';
import { createWorld, type SpatialAnchor } from './world';

export interface ProjectedAnchor {
  id: string;
  x: number;
  y: number;
  opacity: number;
}

export interface PromoEngine {
  renderAt(t: number): readonly ProjectedAnchor[];
  resize(width: number, height: number, dpr?: number): void;
  dispose(): void;
}

export function createPromoEngine(canvas: HTMLCanvasElement): PromoEngine {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: true,
  });
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const width = canvas.clientWidth || window.innerWidth || 1920;
  const height = canvas.clientHeight || window.innerHeight || 1080;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  renderer.setPixelRatio(dpr);
  renderer.setSize(width, height, false);

  const envMap = createStudioEnvironment(renderer);
  const world = createWorld(envMap);

  const camera = new THREE.PerspectiveCamera(36, width / height, 0.1, 120);

  const composer = new EffectComposer(renderer);
  composer.setPixelRatio(dpr);
  composer.setSize(width, height);

  const renderPass = new RenderPass(world.scene, camera);
  composer.addPass(renderPass);

  const bloomPass = new UnrealBloomPass(
    new THREE.Vector2(width, height),
    0.48, // velvety restraint, never blown-out neon
    0.42,
    0.76,
  );
  composer.addPass(bloomPass);

  const gradePass = new ShaderPass(CinemaGradeShader);
  composer.addPass(gradePass);

  const projected: ProjectedAnchor[] = world.anchors.map((a: SpatialAnchor) => ({
    id: a.id,
    x: 0,
    y: 0,
    opacity: 0,
  }));
  const tmpVec = new THREE.Vector3();

  const renderAt = (t: number): readonly ProjectedAnchor[] => {
    const cam = evaluateCamera(t);
    camera.position.copy(cam.position);
    camera.lookAt(cam.lookAt);
    if (Math.abs(camera.fov - cam.fov) > 0.001) {
      camera.fov = cam.fov;
      camera.updateProjectionMatrix();
    }
    camera.updateMatrixWorld();

    world.update(t);
    gradePass.uniforms.uTime.value = t;
    composer.render();

    const w = renderer.domElement.clientWidth || width;
    const h = renderer.domElement.clientHeight || height;
    for (let i = 0; i < world.anchors.length; i++) {
      const a = world.anchors[i];
      const out = projected[i];
      out.opacity = a.visibleOpacity;
      if (a.visibleOpacity > 0.01) {
        tmpVec.copy(a.world).project(camera);
        out.x = (tmpVec.x * 0.5 + 0.5) * w;
        out.y = (-tmpVec.y * 0.5 + 0.5) * h;
      }
    }
    return projected;
  };

  const resize = (nextW: number, nextH: number, nextDpr?: number): void => {
    const ratio = nextDpr ?? Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(ratio);
    renderer.setSize(nextW, nextH, false);
    composer.setPixelRatio(ratio);
    composer.setSize(nextW, nextH);
    bloomPass.resolution.set(nextW, nextH);
    camera.aspect = nextW / nextH;
    camera.updateProjectionMatrix();
  };

  const dispose = (): void => {
    composer.dispose();
    envMap.dispose();
    renderer.dispose();
  };

  return { renderAt, resize, dispose };
}
