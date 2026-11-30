import * as THREE from 'three';

/**
 * Infinite architectural blueprint grid floor shader.
 * Echoes `.lp-grid` from Norm's design system in 3D space, with minor/major hairlines,
 * concentric distance attenuation, and a synchronized radial pulse ring.
 */
export function createBlueprintGridMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uOpacity: { value: 1 },
      uPulseRadius: { value: 0 },
      uPulseStrength: { value: 0 },
      uAlertMix: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uOpacity;
      uniform float uPulseRadius;
      uniform float uPulseStrength;
      uniform float uAlertMix;
      varying vec3 vWorldPos;

      float gridLine(vec2 coord, float scale, float width) {
        vec2 g = abs(fract(coord / scale - 0.5) - 0.5) / fwidth(coord / scale);
        float line = min(g.x, g.y);
        return 1.0 - smoothstep(0.0, width, line);
      }

      void main() {
        vec2 p = vWorldPos.xz;
        float dist = length(p);

        float minor = gridLine(p, 0.65, 1.15) * 0.16;
        float major = gridLine(p, 2.6, 1.35) * 0.42;

        // Subtle crosshairs at major intersections
        vec2 cell = abs(fract(p / 2.6 - 0.5) - 0.5) * 2.6;
        float crossMark = (step(cell.x, 0.08) * step(cell.y, 0.014) + step(cell.y, 0.08) * step(cell.x, 0.014));
        crossMark = clamp(crossMark, 0.0, 1.0) * 0.35;

        // Concentric measurement circles beneath the Norm Ring
        float ringDist = abs(dist - 2.6);
        float ringLine = (1.0 - smoothstep(0.0, 0.028, ringDist)) * 0.38;
        float ringDist2 = abs(dist - 5.2);
        float ringLine2 = (1.0 - smoothstep(0.0, 0.025, ringDist2)) * 0.18;

        // Animated radial shockwave / attestation pulse
        float pulse = exp(-pow((dist - uPulseRadius) * 2.2, 2.0)) * uPulseStrength;

        float fade = exp(-dist * 0.095) * smoothstep(26.0, 6.0, dist);
        float intensity = (minor + major + crossMark + ringLine + ringLine2 + pulse * 0.65) * fade * uOpacity;

        vec3 baseCol = mix(vec3(0.78, 0.80, 0.84), vec3(0.85, 0.22, 0.16), uAlertMix * 0.72);
        vec3 col = baseCol + vec3(1.0) * pulse * 0.45;

        gl_FragColor = vec4(col, clamp(intensity, 0.0, 0.92));
      }
    `,
  });
}

/**
 * Traveling optical beam shader for tubes/splines ("进来 -> 穿过环 -> 出去").
 */
export function createOpticalBeamMaterial(options: {
  speed?: number;
  phase?: number;
  baseAlpha?: number;
  color?: THREE.Color;
}): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uOpacity: { value: 1 },
      uSpeed: { value: options.speed ?? 0.48 },
      uPhase: { value: options.phase ?? 0 },
      uBaseAlpha: { value: options.baseAlpha ?? 0.22 },
      uColor: { value: options.color ?? new THREE.Color(0xffffff) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uOpacity;
      uniform float uSpeed;
      uniform float uPhase;
      uniform float uBaseAlpha;
      uniform vec3 uColor;
      varying vec2 vUv;

      void main() {
        float x = vUv.x;
        // Soft taper at ends so beams emerge cleanly from portal nodes
        float endFade = smoothstep(0.0, 0.06, x) * smoothstep(1.0, 0.94, x);

        // Two staggered traveling luminous optical pulses
        float p1 = fract(x * 1.4 - uTime * uSpeed + uPhase);
        float pulse1 = smoothstep(0.68, 0.96, p1) * smoothstep(1.0, 0.96, p1);
        float p2 = fract(x * 1.4 - uTime * uSpeed + uPhase + 0.5);
        float pulse2 = smoothstep(0.76, 0.97, p2) * smoothstep(1.0, 0.97, p2) * 0.65;

        float core = 1.0 - abs(vUv.y - 0.5) * 1.85;
        core = clamp(core, 0.0, 1.0);

        float alpha = (uBaseAlpha + (pulse1 + pulse2) * 1.35) * endFade * uOpacity * (0.55 + 0.45 * core);
        vec3 col = uColor * (0.75 + (pulse1 + pulse2) * 1.45);
        gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
      }
    `,
  });
}

/**
 * Vertical laser attestation scanner sheet (Act VI: SHA-256 deterministic build verification).
 */
export function createScanPlaneMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uOpacity: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uOpacity;
      varying vec2 vUv;

      void main() {
        // Fine horizontal hash scanlines
        float scan = 0.5 + 0.5 * sin(vUv.y * 220.0 + uTime * 16.0);
        float edgeY = smoothstep(0.0, 0.14, vUv.y) * smoothstep(1.0, 0.86, vUv.y);
        float edgeX = smoothstep(0.0, 0.25, vUv.x) * smoothstep(1.0, 0.75, vUv.x);
        float centerLine = exp(-pow((vUv.x - 0.5) * 24.0, 2.0));

        float alpha = (edgeX * edgeY * (0.09 + 0.08 * scan) + centerLine * edgeY * 0.88) * uOpacity;
        vec3 col = vec3(0.95, 0.97, 1.0) * (1.0 + centerLine * 0.9);
        gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
      }
    `,
  });
}

/**
 * Final cinema post-processing pass: micro film grain + subtle architectural vignette.
 */
export const CinemaGradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uVignette: { value: 0.34 },
    uGrain: { value: 0.022 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uVignette;
    uniform float uGrain;
    varying vec2 vUv;

    float hash(vec2 p) {
      return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
    }

    void main() {
      vec4 tex = texture2D(tDiffuse, vUv);
      vec3 col = tex.rgb;

      // Subtle architectural optical vignette
      vec2 centered = vUv - 0.5;
      float dist = dot(centered, centered);
      col *= 1.0 - dist * uVignette * 2.1;

      // Fine cinema grain (keeps dark monochrome gradients completely banding-free)
      float g = (hash(vUv * 1920.0 + fract(uTime * 17.31)) - 0.5) * uGrain;
      col += g;

      gl_FragColor = vec4(max(col, 0.0), tex.a);
    }
  `,
};
