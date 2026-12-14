import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { BloomEffect, BlendFunction, EffectComposer, EffectPass, RenderPass } from 'postprocessing';
import type { GpuAmbient } from '../lib/gpu-ambient';
import earthAtmosUrl from '../assets/jarvis-holographic/earth_atmos_2048.jpg';
import earthNormalUrl from '../assets/jarvis-holographic/earth_normal_2048.jpg';
import earthSpecUrl from '../assets/jarvis-holographic/earth_specular_2048.jpg';

/**
 * Holographic globe ported from `xxjun9527/jarvis-holographic`
 * `components/HolographicEarth.tsx` (MIT). Hand tracking, region selection,
 * terrain, sound, camera, maps, voice, chat, and Iron Man content are stripped.
 */
export interface HolographicEarthProps {
  ambient?: GpuAmbient;
}

const DEFAULT_AMBIENT: GpuAmbient = { rotationDegrees: 8, pulseAmplitude: 0.005, pulseHz: 0.25, color: '#68736f' };

function randomInSphere(output: Float32Array, radius: number): Float32Array {
  try {
    for (let index = 0; index < output.length; index += 3) {
      const u = Math.random();
      const v = Math.random();
      const theta = 2 * Math.PI * u;
      const phi = Math.acos(2 * v - 1);
      const r = radius * Math.cbrt(Math.random());
      output[index] = r * Math.sin(phi) * Math.cos(theta);
      output[index + 1] = r * Math.sin(phi) * Math.sin(theta);
      output[index + 2] = r * Math.cos(phi);
    }
    return output;
  } catch {
    return new Float32Array(output.length);
  }
}

export function HolographicEarth({ ambient = DEFAULT_AMBIENT }: HolographicEarthProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const ambientRef = useRef(ambient);
  ambientRef.current = ambient;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;

    const width = Math.max(1, host.clientWidth || 380);
    const height = Math.max(1, host.clientHeight || 380);

    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'high-performance' });
    renderer.setClearColor(0x000000, 0);
    renderer.setClearAlpha(0);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 100);
    camera.position.set(0, 0, 4.6);
    camera.lookAt(0, 0, 0);

    const composer = new EffectComposer(renderer, { frameBufferType: THREE.HalfFloatType, alpha: true });
    composer.addPass(new RenderPass(scene, camera));
    const bloom = new BloomEffect({
      blendFunction: BlendFunction.ADD,
      luminanceThreshold: 0.2,
      intensity: 1.5,
      radius: 0.6,
      mipmapBlur: true,
    });
    composer.addPass(new EffectPass(camera, bloom));

    const earthGroup = new THREE.Group();
    scene.add(earthGroup);

    const textureLoader = new THREE.TextureLoader();
    const colorMap = textureLoader.load(earthAtmosUrl);
    const normalMap = textureLoader.load(earthNormalUrl);
    const specularMap = textureLoader.load(earthSpecUrl);
    colorMap.colorSpace = THREE.SRGBColorSpace;
    normalMap.colorSpace = THREE.NoColorSpace;
    specularMap.colorSpace = THREE.NoColorSpace;

    const initialColor = new THREE.Color(ambient.color || '#68736f');
    const baseScale = 1.5;

    const earthMaterial = new THREE.MeshPhongMaterial({
      map: colorMap,
      normalMap,
      specularMap,
      color: initialColor.clone(),
      emissive: initialColor.clone(),
      emissiveMap: colorMap,
      emissiveIntensity: 0.75,
      specular: new THREE.Color(0x111111),
      shininess: 15,
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const earthGeometry = new THREE.SphereGeometry(1, 64, 64);
    const earth = new THREE.Mesh(earthGeometry, earthMaterial);
    earth.scale.setScalar(baseScale);
    earthGroup.add(earth);

    const cloudsMaterial = new THREE.MeshBasicMaterial({
      map: colorMap,
      color: initialColor.clone(),
      transparent: true,
      opacity: 0.15,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const cloudsGeometry = new THREE.SphereGeometry(1.01, 64, 64);
    const clouds = new THREE.Mesh(cloudsGeometry, cloudsMaterial);
    clouds.scale.setScalar(baseScale * 1.02);
    earthGroup.add(clouds);

    const wireframeMaterial = new THREE.MeshBasicMaterial({
      color: initialColor.clone(),
      wireframe: true,
      transparent: true,
      opacity: 0.2,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const wireframeGeometry = new THREE.IcosahedronGeometry(1, 2);
    const wireframe = new THREE.Mesh(wireframeGeometry, wireframeMaterial);
    wireframe.scale.setScalar(baseScale * 1.2);
    earthGroup.add(wireframe);

    const satelliteData = randomInSphere(new Float32Array(1500), 2.2);
    const particlesGeometry = new THREE.BufferGeometry();
    particlesGeometry.setAttribute('position', new THREE.BufferAttribute(satelliteData, 3));
    const particlesMaterial = new THREE.PointsMaterial({
      transparent: true,
      color: initialColor.clone(),
      size: 0.015,
      sizeAttenuation: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const particles = new THREE.Points(particlesGeometry, particlesMaterial);
    particles.frustumCulled = false;
    particles.rotation.set(0, 0, Math.PI / 4);
    earthGroup.add(particles);

    const ringMaterial = new THREE.MeshBasicMaterial({
      color: initialColor.clone(),
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const ringGeometry = new THREE.RingGeometry(2.0, 2.4, 128);
    const ring = new THREE.Mesh(ringGeometry, ringMaterial);
    ring.rotation.x = Math.PI / 2.3;
    earthGroup.add(ring);

    const ambientLight = new THREE.AmbientLight(0x002fa7, 0.2);
    scene.add(ambientLight);
    const pointLight = new THREE.PointLight(initialColor.clone(), 2, 100);
    pointLight.position.set(10, 10, 10);
    scene.add(pointLight);
    const secondPointLight = new THREE.PointLight(0x9e74ff, 1, 100);
    secondPointLight.position.set(-10, -10, -5);
    scene.add(secondPointLight);

    let frame = 0;
    let last = performance.now();
    let running = true;
    const clock = new THREE.Clock();

    const resize = () => {
      const nextWidth = Math.max(1, host.clientWidth || width);
      const nextHeight = Math.max(1, host.clientHeight || height);
      renderer.setSize(nextWidth, nextHeight);
      composer.setSize(nextWidth, nextHeight);
      camera.aspect = nextWidth / nextHeight;
      camera.updateProjectionMatrix();
    };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    observer?.observe(host);
    window.addEventListener('resize', resize);

    const animate = () => {
      if (!running) return;
      frame = requestAnimationFrame(animate);
      const now = performance.now();
      const delta = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      const elapsed = clock.getElapsedTime();
      const current = ambientRef.current;
      const rotationDegrees = Number.isFinite(current.rotationDegrees) ? current.rotationDegrees : DEFAULT_AMBIENT.rotationDegrees;
      const pulseAmplitude = Number.isFinite(current.pulseAmplitude) ? current.pulseAmplitude : DEFAULT_AMBIENT.pulseAmplitude;
      const pulseHz = Number.isFinite(current.pulseHz) ? current.pulseHz : DEFAULT_AMBIENT.pulseHz;
      const currentSpeedX = rotationDegrees * Math.PI / 180 * delta;
      const ambientPulse = Math.sin(elapsed * 2 * Math.PI * pulseHz);
      const pulseScale = 1 + pulseAmplitude * ambientPulse;
      const color = new THREE.Color(current.color || DEFAULT_AMBIENT.color);

      earthMaterial.color.copy(color);
      earthMaterial.emissive.copy(color);
      cloudsMaterial.color.copy(color);
      wireframeMaterial.color.copy(color);
      particlesMaterial.color.copy(color);
      ringMaterial.color.copy(color);
      pointLight.color.copy(color);

      earth.rotation.y += currentSpeedX;
      clouds.rotation.y += currentSpeedX * 1.1;
      wireframe.rotation.y -= currentSpeedX * 0.5;

      earth.scale.setScalar(baseScale * pulseScale);
      clouds.scale.setScalar(baseScale * 1.02 * pulseScale);
      wireframe.scale.setScalar(baseScale * 1.2 * pulseScale);

      ring.rotation.z -= currentSpeedX * 1.5;
      ring.rotation.x = Math.PI / 2.3 + Math.sin(elapsed * 0.2) * 0.1;

      particles.rotation.y += currentSpeedX;
      particles.scale.setScalar(pulseScale);

      composer.render(delta);
    };

    resize();
    animate();

    return () => {
      running = false;
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('resize', resize);
      colorMap.dispose();
      normalMap.dispose();
      specularMap.dispose();
      earthGeometry.dispose();
      cloudsGeometry.dispose();
      wireframeGeometry.dispose();
      particlesGeometry.dispose();
      ringGeometry.dispose();
      earthMaterial.dispose();
      cloudsMaterial.dispose();
      wireframeMaterial.dispose();
      particlesMaterial.dispose();
      ringMaterial.dispose();
      composer.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, []);

  return <div ref={hostRef} className="ramo-holographic-earth" aria-hidden="true" />;
}

export default HolographicEarth;
