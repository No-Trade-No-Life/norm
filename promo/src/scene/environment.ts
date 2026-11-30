import * as THREE from 'three';

/**
 * Generates an architectural softbox studio PMREM environment map.
 * Crisp rectilinear overhead strips and subtle rim panels give machined dark titanium
 * and glass materials razor-sharp liquid-metal reflections without introducing any color cast.
 */
export function createStudioEnvironment(renderer: THREE.WebGLRenderer): THREE.Texture {
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x050505);

  const addPanel = (
    w: number,
    h: number,
    pos: [number, number, number],
    rot: [number, number, number],
    intensity: number,
  ): void => {
    const geo = new THREE.PlaneGeometry(w, h);
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(intensity, intensity, intensity),
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.rotation.set(rot[0], rot[1], rot[2]);
    envScene.add(mesh);
  };

  // Overhead primary architectural light bar
  addPanel(16, 1.8, [0, 9, 1], [Math.PI / 2, 0, 0], 4.2);
  // Secondary overhead cross-strip for sharp specular highlights along torus bevels
  addPanel(1.2, 14, [-5.5, 8.5, -2], [Math.PI / 2, 0, 0.3], 2.8);
  // Left key softbox
  addPanel(5.5, 10, [-11, 2.5, 3], [0, Math.PI / 2.2, 0], 2.4);
  // Right cool rim strip (sharp edge separation)
  addPanel(2.0, 12, [11, 1.5, -3], [0, -Math.PI / 1.8, 0], 3.4);
  // Back halo panel for glass transmission refraction
  addPanel(10, 4, [0, 2, -13], [0, 0, 0], 1.6);
  // Subtle matte floor bounce so underside of titanium ring never goes dead flat
  addPanel(18, 18, [0, -8, 0], [-Math.PI / 2, 0, 0], 0.35);

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const target = pmrem.fromScene(envScene, 0.032);
  pmrem.dispose();

  envScene.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.geometry.dispose();
      (obj.material as THREE.Material).dispose();
    }
  });

  return target.texture;
}
