import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { csvParseRows } from "d3-dsv";
import { geoEquirectangular, geoGraticule10, geoPath } from "d3-geo";
import { feature } from "topojson-client";

import { FALLBACK_AIRPORTS, FALLBACK_ROUTES } from "./data/fallback-network.js";

const EARTH_RADIUS = 1.18;
const REQUEST_TIMEOUT_MS = 12000;
const REMOTE_DATA = {
  airports:
    "https://cdn.jsdelivr.net/gh/jpatokal/openflights@master/data/airports.dat",
  routes:
    "https://cdn.jsdelivr.net/gh/jpatokal/openflights@master/data/routes.dat",
  worldAtlas:
    "https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json",
};

const dom = {
  sceneRoot: document.querySelector("#scene-root"),
  refreshButton: document.querySelector("#refresh-button"),
  statusPill: document.querySelector("#status-pill"),
  statHubs: document.querySelector("#stat-hubs"),
  statRoutes: document.querySelector("#stat-routes"),
  statSpan: document.querySelector("#stat-span"),
  statSource: document.querySelector("#stat-source"),
  featureRoute: document.querySelector("#feature-route"),
  featureDetail: document.querySelector("#feature-detail"),
  sourceNote: document.querySelector("#source-note"),
};

const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setClearColor(0x000000, 0);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
dom.sceneRoot.append(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
camera.position.set(0, 0.24, 4.4);

const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));

const bloomPass = new UnrealBloomPass(new THREE.Vector2(1, 1), 1.1, 0.85, 0.16);
bloomPass.threshold = 0.08;
bloomPass.strength = 0.85;
bloomPass.radius = 0.92;
composer.addPass(bloomPass);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.enablePan = false;
controls.minDistance = 2.45;
controls.maxDistance = 6;
controls.autoRotate = true;
controls.autoRotateSpeed = 0.3;

const root = new THREE.Group();
const earthTilt = new THREE.Group();
earthTilt.rotation.z = THREE.MathUtils.degToRad(6);
root.add(earthTilt);
scene.add(root);

const earthGroup = new THREE.Group();
earthGroup.rotation.y = -Math.PI * 0.58;
earthTilt.add(earthGroup);

const routeGroup = new THREE.Group();
const markerGroup = new THREE.Group();
const travelerGroup = new THREE.Group();
earthGroup.add(routeGroup, markerGroup, travelerGroup);

const state = {
  cloudSphere: null,
  earthMesh: null,
  starLayers: [],
  glowTexture: null,
  loading: false,
  featuredIndex: -1,
  nextFeatureSwap: 3,
  renderedRoutes: [],
  markerSprites: [],
  travelerSprites: [],
  network: null,
};

const clock = new THREE.Clock();
const TAU = Math.PI * 2;

setupLights();
setupBackground();
attachEvents();

init().catch((error) => {
  console.error(error);
  setStatus("fallback", "Scene booted with errors");
  dom.featureRoute.textContent = "Unable to initialize";
  dom.featureDetail.textContent =
    "Check the console for startup errors and reload the page.";
});

async function init() {
  state.glowTexture = createGlowTexture();
  await buildPlanet();
  await loadRouteNetwork();
  onResize();
  renderer.setAnimationLoop(renderFrame);
}

function setupLights() {
  scene.add(new THREE.AmbientLight(0x8cc6ff, 0.65));
  scene.add(new THREE.HemisphereLight(0xaadfff, 0x03080f, 0.45));

  const keyLight = new THREE.DirectionalLight(0xfff2cf, 1.45);
  keyLight.position.set(4.5, 2.2, 5.5);
  scene.add(keyLight);

  const coolFill = new THREE.DirectionalLight(0x57d7ff, 1.05);
  coolFill.position.set(-4.2, -1.6, -3.4);
  scene.add(coolFill);
}

function setupBackground() {
  state.starLayers.push(createStarField(2200, 7.2, 11.4, 0.024));
  state.starLayers.push(createStarField(950, 5.8, 9.1, 0.018));

  for (const layer of state.starLayers) {
    scene.add(layer);
  }
}

function attachEvents() {
  window.addEventListener("resize", onResize);

  dom.refreshButton.addEventListener("click", () => {
    void loadRouteNetwork({ manual: true });
  });
}

async function buildPlanet() {
  const earthTexture = await createEarthTexture();
  const cloudTexture = createCloudTexture();

  const earthMaterial = new THREE.MeshPhongMaterial({
    map: earthTexture,
    emissive: new THREE.Color("#08101d"),
    emissiveIntensity: 0.48,
    shininess: 15,
    specular: new THREE.Color("#4ccfff"),
  });

  state.earthMesh = new THREE.Mesh(
    new THREE.SphereGeometry(EARTH_RADIUS, 96, 96),
    earthMaterial,
  );
  earthGroup.add(state.earthMesh);

  const oceanGlow = new THREE.Mesh(
    new THREE.SphereGeometry(EARTH_RADIUS * 1.004, 72, 72),
    new THREE.MeshBasicMaterial({
      color: 0x093253,
      transparent: true,
      opacity: 0.08,
      blending: THREE.AdditiveBlending,
    }),
  );
  earthGroup.add(oceanGlow);

  state.cloudSphere = new THREE.Mesh(
    new THREE.SphereGeometry(EARTH_RADIUS * 1.013, 72, 72),
    new THREE.MeshLambertMaterial({
      map: cloudTexture,
      transparent: true,
      opacity: 0.22,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  earthGroup.add(state.cloudSphere);

  earthGroup.add(createAtmosphere());
}

async function loadRouteNetwork({ manual = false } = {}) {
  if (state.loading) {
    return;
  }

  state.loading = true;
  dom.refreshButton.disabled = true;
  setStatus("loading", manual ? "Refreshing public data" : "Loading public data");

  try {
    const network = await fetchOpenFlightsNetwork();
    applyRouteNetwork(network);
    setStatus("live", "OpenFlights snapshot loaded");
  } catch (error) {
    console.error("Remote data load failed, using fallback network.", error);
    const fallbackNetwork = buildFallbackNetwork();
    applyRouteNetwork(fallbackNetwork);
    setStatus("fallback", "Using bundled fallback network");
  } finally {
    state.loading = false;
    dom.refreshButton.disabled = false;
  }
}

async function fetchOpenFlightsNetwork() {
  const [airportsText, routesText] = await Promise.all([
    fetchText(REMOTE_DATA.airports),
    fetchText(REMOTE_DATA.routes),
  ]);

  const airports = new Map();
  const routeVolume = new Map();

  for (const row of csvParseRows(airportsText)) {
    const airport = parseAirportRow(row);
    if (!airport) {
      continue;
    }
    airports.set(airport.id, airport);
  }

  const pairMap = new Map();

  for (const row of csvParseRows(routesText)) {
    const sourceId = row[3];
    const destinationId = row[5];
    const stops = row[7];

    if (sourceId === "\\N" || destinationId === "\\N" || stops !== "0") {
      continue;
    }

    const source = airports.get(sourceId);
    const destination = airports.get(destinationId);

    if (!source || !destination || source.id === destination.id) {
      continue;
    }

    const key = [source.id, destination.id].sort().join(":");
    const distance = greatCircleDistanceKm(source, destination);

    if (distance < 280) {
      continue;
    }

    if (!pairMap.has(key)) {
      pairMap.set(key, {
        key,
        source,
        destination,
        distance,
        airlineCount: 0,
      });
    }

    pairMap.get(key).airlineCount += 1;
    routeVolume.set(source.id, (routeVolume.get(source.id) || 0) + 1);
    routeVolume.set(destination.id, (routeVolume.get(destination.id) || 0) + 1);
  }

  const topAirportIds = new Set(
    [...routeVolume.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 220)
      .map(([id]) => id),
  );

  const candidates = [...pairMap.values()]
    .filter(
      (route) =>
        topAirportIds.has(route.source.id) && topAirportIds.has(route.destination.id),
    )
    .map((route) => ({
      ...route,
      score: route.airlineCount * 260 + Math.min(route.distance, 13000),
    }))
    .sort((left, right) => right.score - left.score);

  const routes = selectDisplayedRoutes(candidates, 280);
  const airportsInView = new Map();

  for (const route of routes) {
    airportsInView.set(route.source.id, {
      ...route.source,
      routeCount: routeVolume.get(route.source.id) || 0,
    });
    airportsInView.set(route.destination.id, {
      ...route.destination,
      routeCount: routeVolume.get(route.destination.id) || 0,
    });
  }

  return {
    airports: [...airportsInView.values()].sort(
      (left, right) => right.routeCount - left.routeCount,
    ),
    routes,
    sourceLabel: "OpenFlights",
    sourceNote:
      "Public OpenFlights airport and route snapshots were loaded live from the remote mirror.",
    isFallback: false,
  };
}

function buildFallbackNetwork() {
  const airportMap = new Map(FALLBACK_AIRPORTS.map((airport) => [airport.id, airport]));
  const routeVolume = new Map();
  const routes = FALLBACK_ROUTES.map(([sourceId, destinationId, airlineCount]) => {
    const source = airportMap.get(sourceId);
    const destination = airportMap.get(destinationId);

    routeVolume.set(source.id, (routeVolume.get(source.id) || 0) + airlineCount);
    routeVolume.set(
      destination.id,
      (routeVolume.get(destination.id) || 0) + airlineCount,
    );

    return {
      key: [source.id, destination.id].sort().join(":"),
      source,
      destination,
      airlineCount,
      distance: greatCircleDistanceKm(source, destination),
      score: airlineCount * 240 + greatCircleDistanceKm(source, destination),
    };
  }).sort((left, right) => right.score - left.score);

  const airports = [...new Set(routes.flatMap((route) => [route.source.id, route.destination.id]))]
    .map((id) => ({
      ...airportMap.get(id),
      routeCount: routeVolume.get(id) || 0,
    }))
    .sort((left, right) => right.routeCount - left.routeCount);

  return {
    airports,
    routes,
    sourceLabel: "Fallback sample",
    sourceNote:
      "Remote public data could not be reached, so the scene is using the bundled demo network.",
    isFallback: true,
  };
}

function applyRouteNetwork(network) {
  state.network = network;
  disposeGroup(routeGroup);
  disposeGroup(markerGroup);
  disposeGroup(travelerGroup);

  state.renderedRoutes = [];
  state.markerSprites = [];
  state.travelerSprites = [];
  state.featuredIndex = -1;
  state.nextFeatureSwap = clock.elapsedTime + 1.4;

  for (const airport of network.airports) {
    const marker = createAirportMarker(airport);
    markerGroup.add(marker);
    state.markerSprites.push(marker);
  }

  network.routes.forEach((route, index) => {
    const line = createRouteLine(route);
    routeGroup.add(line);

    const color = line.material.color.clone();
    state.renderedRoutes.push({
      route,
      line,
      color,
      curve: line.userData.curve,
    });

    if (index % 2 === 0 && state.travelerSprites.length < 150) {
      const traveler = createTraveler(line.userData.curve, color, route);
      travelerGroup.add(traveler);
      state.travelerSprites.push(traveler);
    }
  });

  updateStats(network);
  setFeaturedRoute(0);
}

function createAirportMarker(airport) {
  const routeBias = THREE.MathUtils.clamp((airport.routeCount || 0) / 180, 0, 1);
  const color = new THREE.Color().lerpColors(
    new THREE.Color("#62e5ff"),
    new THREE.Color("#ffcf7b"),
    routeBias,
  );

  const marker = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: state.glowTexture,
      color,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );

  const size = 0.05 + routeBias * 0.05;
  marker.scale.set(size, size, 1);
  marker.position.copy(latLonToVector3(airport.lat, airport.lon, EARTH_RADIUS + 0.035));
  marker.userData = {
    airport,
    baseScale: size,
    phase: Math.random() * TAU,
  };

  return marker;
}

function createRouteLine(route) {
  const points = buildArcPoints(route.source, route.destination, route.distance);
  const geometry = new THREE.BufferGeometry().setFromPoints(points);
  const distanceBias = THREE.MathUtils.clamp((route.distance - 500) / 12000, 0, 1);
  const color = new THREE.Color().lerpColors(
    new THREE.Color("#5fe6ff"),
    new THREE.Color("#ffd27a"),
    distanceBias,
  );
  const opacity = 0.18 + Math.min(route.airlineCount / 26, 0.34);
  const material = new THREE.LineBasicMaterial({
    color,
    transparent: true,
    opacity,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });

  const line = new THREE.Line(geometry, material);
  line.userData = {
    baseOpacity: opacity,
    curve: new THREE.CatmullRomCurve3(points),
    route,
  };

  return line;
}

function createTraveler(curve, color, route) {
  const traveler = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: state.glowTexture,
      color,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );

  const size = 0.032 + Math.min(route.airlineCount, 16) * 0.0018;
  traveler.scale.set(size, size, 1);
  traveler.userData = {
    baseScale: size,
    curve,
    speed:
      0.016 +
      Math.min(route.airlineCount, 18) * 0.0012 +
      (1 - Math.min(route.distance / 12000, 1)) * 0.008,
    offset: Math.random(),
    pulse: Math.random() * TAU,
  };

  return traveler;
}

function setFeaturedRoute(index) {
  if (!state.renderedRoutes.length) {
    return;
  }

  if (state.featuredIndex >= 0) {
    const previous = state.renderedRoutes[state.featuredIndex];
    previous.line.material.opacity = previous.line.userData.baseOpacity;
  }

  state.featuredIndex =
    ((index % state.renderedRoutes.length) + state.renderedRoutes.length) %
    state.renderedRoutes.length;

  const current = state.renderedRoutes[state.featuredIndex];
  current.line.material.opacity = Math.min(
    1,
    current.line.userData.baseOpacity + 0.42,
  );

  const sourceCode = current.route.source.iata || current.route.source.icao || current.route.source.id;
  const destinationCode =
    current.route.destination.iata ||
    current.route.destination.icao ||
    current.route.destination.id;

  dom.featureRoute.textContent = `${sourceCode} → ${destinationCode}`;
  dom.featureDetail.textContent =
    `${current.route.source.city}, ${current.route.source.country} to ` +
    `${current.route.destination.city}, ${current.route.destination.country} • ` +
    `${Math.round(current.route.distance).toLocaleString()} km • ` +
    `${current.route.airlineCount.toLocaleString()} route records`;
}

function updateStats(network) {
  const longestRoute = network.routes.reduce(
    (max, route) => Math.max(max, route.distance),
    0,
  );

  dom.statHubs.textContent = network.airports.length.toLocaleString();
  dom.statRoutes.textContent = network.routes.length.toLocaleString();
  dom.statSpan.textContent = `${Math.round(longestRoute).toLocaleString()} km`;
  dom.statSource.textContent = network.sourceLabel;
  dom.sourceNote.textContent = network.sourceNote;
}

function renderFrame() {
  const delta = clock.getDelta();
  const elapsed = clock.elapsedTime;

  controls.update();

  if (state.cloudSphere) {
    state.cloudSphere.rotation.y += delta * 0.02;
  }

  state.starLayers.forEach((layer, index) => {
    layer.rotation.y += delta * (index === 0 ? 0.0025 : -0.0014);
    layer.rotation.x += delta * 0.0003;
  });

  state.markerSprites.forEach((marker) => {
    const pulse = 0.88 + Math.sin(elapsed * 2.6 + marker.userData.phase) * 0.18;
    const scale = marker.userData.baseScale * pulse;
    marker.scale.set(scale, scale, 1);
    marker.material.opacity = 0.55 + pulse * 0.23;
  });

  state.travelerSprites.forEach((traveler) => {
    const progress =
      (elapsed * traveler.userData.speed + traveler.userData.offset) % 1;
    const position = traveler.userData.curve.getPointAt(progress);
    const pulse = 0.86 + Math.sin(elapsed * 5 + traveler.userData.pulse) * 0.24;
    const scale = traveler.userData.baseScale * pulse;

    traveler.position.copy(position);
    traveler.scale.set(scale, scale, 1);
    traveler.material.opacity = 0.66 + pulse * 0.2;
  });

  if (elapsed >= state.nextFeatureSwap && state.renderedRoutes.length > 0) {
    setFeaturedRoute(state.featuredIndex + 1);
    state.nextFeatureSwap = elapsed + 4.5;
  }

  composer.render();
}

function onResize() {
  const width = window.innerWidth;
  const height = window.innerHeight;

  camera.aspect = width / height;
  camera.updateProjectionMatrix();

  renderer.setSize(width, height);
  composer.setSize(width, height);
  bloomPass.setSize(width, height);
}

async function createEarthTexture() {
  const canvas = document.createElement("canvas");
  const width = 4096;
  const height = 2048;
  canvas.width = width;
  canvas.height = height;

  const context = canvas.getContext("2d");
  const random = mulberry32(14);

  context.fillStyle = "#04111c";
  context.fillRect(0, 0, width, height);

  const oceanGradient = context.createLinearGradient(0, 0, 0, height);
  oceanGradient.addColorStop(0, "#0c2238");
  oceanGradient.addColorStop(0.45, "#08243c");
  oceanGradient.addColorStop(1, "#061523");
  context.fillStyle = oceanGradient;
  context.fillRect(0, 0, width, height);

  paintGlow(context, width * 0.21, height * 0.33, width * 0.24, "rgba(75, 156, 255, 0.24)");
  paintGlow(context, width * 0.78, height * 0.67, width * 0.18, "rgba(255, 199, 108, 0.13)");
  paintGlow(context, width * 0.55, height * 0.12, width * 0.16, "rgba(117, 236, 212, 0.08)");

  let countriesFeature = null;

  try {
    const atlas = await fetchJson(REMOTE_DATA.worldAtlas);
    countriesFeature = feature(atlas, atlas.objects.countries);
  } catch (error) {
    console.warn("World atlas fetch failed, continuing without coastlines.", error);
  }

  const projection = geoEquirectangular()
    .scale(width / (2 * Math.PI))
    .translate([width / 2, height / 2]);

  const path = geoPath(projection, context);

  context.beginPath();
  path(geoGraticule10());
  context.strokeStyle = "rgba(159, 218, 255, 0.1)";
  context.lineWidth = 1.3;
  context.stroke();

  if (countriesFeature) {
    const landGradient = context.createLinearGradient(0, 0, width, height);
    landGradient.addColorStop(0, "#0b4737");
    landGradient.addColorStop(0.45, "#15725d");
    landGradient.addColorStop(1, "#1d4c7f");

    context.save();
    context.beginPath();
    path(countriesFeature);
    context.fillStyle = "#0b2f2c";
    context.fill();
    context.fillStyle = landGradient;
    context.globalAlpha = 0.72;
    context.fill();
    context.restore();

    context.save();
    context.beginPath();
    path(countriesFeature);
    context.clip();

    for (let index = 0; index < 2200; index += 1) {
      const x = random() * width;
      const y = random() * height;
      const radius = 0.4 + random() * 1.9;
      const alpha = 0.03 + random() * 0.1;
      context.beginPath();
      context.fillStyle = `rgba(255, 198, 126, ${alpha})`;
      context.arc(x, y, radius, 0, TAU);
      context.fill();
    }

    context.restore();

    context.save();
    context.beginPath();
    path(countriesFeature);
    context.strokeStyle = "rgba(164, 255, 227, 0.22)";
    context.lineWidth = 1.25;
    context.stroke();
    context.shadowBlur = 26;
    context.shadowColor = "rgba(95, 230, 255, 0.4)";
    context.strokeStyle = "rgba(95, 230, 255, 0.14)";
    context.lineWidth = 5.4;
    context.stroke();
    context.restore();
  }

  for (let index = 0; index < 2400; index += 1) {
    const x = random() * width;
    const y = random() * height;
    const radius = 0.3 + random() * 1.4;
    const alpha = 0.01 + random() * 0.05;

    context.beginPath();
    context.fillStyle = `rgba(255, 255, 255, ${alpha})`;
    context.arc(x, y, radius, 0, TAU);
    context.fill();
  }

  const vignette = context.createRadialGradient(
    width / 2,
    height / 2,
    height * 0.12,
    width / 2,
    height / 2,
    height * 0.8,
  );
  vignette.addColorStop(0, "rgba(0, 0, 0, 0)");
  vignette.addColorStop(1, "rgba(0, 0, 0, 0.26)");
  context.fillStyle = vignette;
  context.fillRect(0, 0, width, height);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
  texture.needsUpdate = true;

  return texture;
}

function createCloudTexture() {
  const canvas = document.createElement("canvas");
  const width = 2048;
  const height = 1024;
  canvas.width = width;
  canvas.height = height;

  const context = canvas.getContext("2d");
  const random = mulberry32(7);

  context.clearRect(0, 0, width, height);
  context.filter = "blur(18px)";

  for (let index = 0; index < 340; index += 1) {
    const x = random() * width;
    const y = random() * height;
    const radiusX = 26 + random() * 140;
    const radiusY = 12 + random() * 54;
    const rotation = random() * Math.PI;
    const alpha = 0.012 + random() * 0.045;

    context.save();
    context.translate(x, y);
    context.rotate(rotation);
    context.scale(radiusX, radiusY);

    const gradient = context.createRadialGradient(0, 0, 0, 0, 0, 1);
    gradient.addColorStop(0, `rgba(255, 255, 255, ${alpha})`);
    gradient.addColorStop(1, "rgba(255, 255, 255, 0)");

    context.fillStyle = gradient;
    context.beginPath();
    context.arc(0, 0, 1, 0, TAU);
    context.fill();
    context.restore();
  }

  context.filter = "none";

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;

  return texture;
}

function createAtmosphere() {
  const material = new THREE.ShaderMaterial({
    uniforms: {
      glowColor: { value: new THREE.Color("#4fd5ff") },
    },
    vertexShader: `
      varying vec3 vNormal;
      varying vec3 vViewDir;

      void main() {
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        vNormal = normalize(normalMatrix * normal);
        vViewDir = normalize(-mvPosition.xyz);
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: `
      uniform vec3 glowColor;
      varying vec3 vNormal;
      varying vec3 vViewDir;

      void main() {
        float intensity = pow(0.78 - dot(vNormal, vViewDir), 3.6);
        gl_FragColor = vec4(glowColor, intensity * 0.72);
      }
    `,
    blending: THREE.AdditiveBlending,
    side: THREE.BackSide,
    transparent: true,
    depthWrite: false,
  });

  const atmosphere = new THREE.Mesh(
    new THREE.SphereGeometry(EARTH_RADIUS * 1.085, 72, 72),
    material,
  );

  return atmosphere;
}

function createStarField(count, innerRadius, outerRadius, size) {
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const color = new THREE.Color();

  for (let index = 0; index < count; index += 1) {
    const radius = THREE.MathUtils.lerp(innerRadius, outerRadius, Math.random());
    const theta = Math.random() * TAU;
    const phi = Math.acos(THREE.MathUtils.randFloatSpread(2));

    positions[index * 3] = radius * Math.sin(phi) * Math.cos(theta);
    positions[index * 3 + 1] = radius * Math.cos(phi);
    positions[index * 3 + 2] = radius * Math.sin(phi) * Math.sin(theta);

    color.set(Math.random() > 0.12 ? "#f2fbff" : "#72cfff");
    color.offsetHSL(0, 0, THREE.MathUtils.randFloatSpread(0.08));
    colors[index * 3] = color.r;
    colors[index * 3 + 1] = color.g;
    colors[index * 3 + 2] = color.b;
  }

  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));

  return new THREE.Points(
    geometry,
    new THREE.PointsMaterial({
      size,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
      vertexColors: true,
      blending: THREE.AdditiveBlending,
    }),
  );
}

function createGlowTexture() {
  const canvas = document.createElement("canvas");
  const size = 128;
  canvas.width = size;
  canvas.height = size;

  const context = canvas.getContext("2d");
  const gradient = context.createRadialGradient(
    size / 2,
    size / 2,
    0,
    size / 2,
    size / 2,
    size / 2,
  );

  gradient.addColorStop(0, "rgba(255, 255, 255, 1)");
  gradient.addColorStop(0.18, "rgba(187, 242, 255, 0.95)");
  gradient.addColorStop(0.5, "rgba(87, 215, 255, 0.34)");
  gradient.addColorStop(1, "rgba(87, 215, 255, 0)");

  context.fillStyle = gradient;
  context.fillRect(0, 0, size, size);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;

  return texture;
}

function buildArcPoints(source, destination, distance) {
  const start = latLonToVector3(source.lat, source.lon, EARTH_RADIUS + 0.008);
  const end = latLonToVector3(destination.lat, destination.lon, EARTH_RADIUS + 0.008);
  const segments = Math.max(32, Math.min(72, Math.round(distance / 250)));
  const height = THREE.MathUtils.lerp(
    0.08,
    0.42,
    Math.min(distance / 12000, 1),
  );
  const points = [];

  for (let index = 0; index <= segments; index += 1) {
    const t = index / segments;
    const point = new THREE.Vector3().lerpVectors(start, end, t).normalize();
    const lift = Math.sin(Math.PI * t) * height;
    points.push(point.multiplyScalar(EARTH_RADIUS + 0.01 + lift));
  }

  return points;
}

function latLonToVector3(latitude, longitude, radius) {
  const phi = THREE.MathUtils.degToRad(90 - latitude);
  const theta = THREE.MathUtils.degToRad(longitude + 180);

  return new THREE.Vector3(
    -radius * Math.sin(phi) * Math.cos(theta),
    radius * Math.cos(phi),
    radius * Math.sin(phi) * Math.sin(theta),
  );
}

function greatCircleDistanceKm(source, destination) {
  const start = latLonToVector3(source.lat, source.lon, 1);
  const end = latLonToVector3(destination.lat, destination.lon, 1);
  return start.angleTo(end) * 6371;
}

function parseAirportRow(row) {
  const id = row[0];
  const iata = normalizeCode(row[4]);
  const icao = normalizeCode(row[5]);
  const latitude = Number.parseFloat(row[6]);
  const longitude = Number.parseFloat(row[7]);
  const type = row[12] || "airport";

  if (
    !id ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    type !== "airport" ||
    (!iata && !icao)
  ) {
    return null;
  }

  return {
    id,
    name: row[1],
    city: row[2],
    country: row[3],
    iata,
    icao,
    lat: latitude,
    lon: longitude,
  };
}

function normalizeCode(value) {
  return value && value !== "\\N" ? value : null;
}

function selectDisplayedRoutes(routes, limit) {
  const longHaul = routes.filter((route) => route.distance > 6500);
  const mediumHaul = routes.filter(
    (route) => route.distance > 2500 && route.distance <= 6500,
  );
  const shortHaul = routes.filter((route) => route.distance <= 2500);

  const selected = [];
  const seen = new Set();

  const addRoutes = (list) => {
    for (const route of list) {
      if (selected.length >= limit || seen.has(route.key)) {
        continue;
      }
      seen.add(route.key);
      selected.push(route);
    }
  };

  addRoutes(takeSpaced(longHaul, Math.round(limit * 0.3)));
  addRoutes(takeSpaced(mediumHaul, Math.round(limit * 0.38)));
  addRoutes(takeSpaced(shortHaul, Math.round(limit * 0.32)));
  addRoutes(routes);

  return selected.slice(0, limit);
}

function takeSpaced(items, count) {
  if (count <= 0 || items.length === 0) {
    return [];
  }

  if (items.length <= count) {
    return items;
  }

  const picked = [];
  const divisor = Math.max(count - 1, 1);

  for (let index = 0; index < count; index += 1) {
    const position = Math.round((index / divisor) * (items.length - 1));
    picked.push(items[position]);
  }

  return picked;
}

function setStatus(kind, label) {
  dom.statusPill.textContent = label;
  dom.statusPill.className = `status-pill is-${kind}`;
}

function paintGlow(context, x, y, radius, color) {
  const gradient = context.createRadialGradient(x, y, 0, x, y, radius);
  gradient.addColorStop(0, color);
  gradient.addColorStop(1, "rgba(0, 0, 0, 0)");
  context.fillStyle = gradient;
  context.fillRect(x - radius, y - radius, radius * 2, radius * 2);
}

function disposeGroup(group) {
  while (group.children.length) {
    const child = group.children[group.children.length - 1];
    group.remove(child);
    if (child.geometry) {
      child.geometry.dispose();
    }
    if (child.material) {
      if (Array.isArray(child.material)) {
        child.material.forEach((material) => material.dispose());
      } else {
        child.material.dispose();
      }
    }
  }
}

function mulberry32(seed) {
  return function nextRandom() {
    let value = (seed += 0x6d2b79f5);
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      cache: "force-cache",
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch JSON from ${url}`);
    }
    return response.json();
  } finally {
    window.clearTimeout(timeoutId);
  }
}

async function fetchText(url) {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      cache: "force-cache",
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch text from ${url}`);
    }
    return response.text();
  } finally {
    window.clearTimeout(timeoutId);
  }
}
