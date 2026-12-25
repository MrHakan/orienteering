// First-person WebGL terrain renderer. It only reads TerrainModel.getElevation,
// so the 3D scene is by construction the same surface the map is drawn from.
//
// GL axes: X = east, Y = up, Z = -north.
import { personVertices } from './personMesh.js';
import { RifleViewModel } from './rifleViewModel.js';
import { KnifeViewModel } from './knifeViewModel.js';
import { FriendSprite } from './friendSprite.js';
import { windGust, densityProfile, hazeDistance, lightning } from './environment.js';
import { Random } from '../engine/rng.js';
import { EnvironmentTextures, TERRAIN_MATERIAL_GLSL } from './terrainDetail.js';
import { bakeRelief, reliefPixels, slopePixels } from './reliefLight.js';
import { buildNatureMeshes, buildGroundCover, groundCoverKey, groundColor, terrainSkyline, NATURE_STRIDE, NATURE_VERT, NATURE_FRAG } from './natureMesh.js';
import { WatchViewModel } from './watchViewModel.js';
import { normaliseTextureMode, terrainTexture } from './terrainTextures.js';

const PERSON_VERT = `
attribute vec3 aPos;
attribute vec3 aNormal;
attribute vec3 aColor;
uniform mat4 uProj;
uniform mat4 uView;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vColor;
void main() {
  vWorld = aPos; vNormal = aNormal; vColor = aColor;
  gl_Position = uProj * uView * vec4(aPos, 1.0);
}`;
/** Friend high-visibility rendering: the share of the terrain's fog density applied to the walker figure. */
export const PERSON_HIGHVIS_FOG = 0.35;
const PERSON_FRAG = `
precision highp float;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vColor;
uniform vec3 uEye;
uniform vec3 uSunDir;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform float uHighVis;
void main() {
  // High-visibility friend (uHighVis 1): a bright, nearly unshaded jacket that haze barely greys, so a figure of
  // ~10-35 px stays distinguishable on a phone. Size, distance and the terrain stay exactly as generated.
  float light = mix(0.72, 0.92, uHighVis) + mix(0.28, 0.08, uHighVis) * max(0.0, dot(normalize(vNormal), uSunDir));
  float fog = 1.0 - exp(-pow(length(vWorld - uEye) * uFogDensity * mix(1.0, ${PERSON_HIGHVIS_FOG.toFixed(2)}, uHighVis), 1.35));
  gl_FragColor = vec4(mix(vColor * light, uFogColor, clamp(fog, 0.0, 1.0)), 1.0);
}`;

/** The walker figure (friend modes) is drawn high-visibility; the sniper's prone target keeps its camouflage. */
export const personHighVis = (person) => !!person && person.skin !== 'sniper';

const VERT = `
attribute vec3 aPos;
attribute vec3 aNormal;
uniform mat4 uProj;
uniform mat4 uView;
varying vec3 vWorld;
varying vec3 vNormal;
void main() {
  vWorld = aPos;
  vNormal = aNormal;
  gl_Position = uProj * uView * vec4(aPos, 1.0);
}`;

const FRAG = `
precision highp float;
varying vec3 vWorld;
varying vec3 vNormal;
uniform vec3 uEye;
uniform vec3 uSunDir;
uniform vec2 uHeightRange;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform float uTime;
uniform float uCloud;   // 0..1 cloud cover (moving shadows)
uniform vec2 uWind;     // wind vector, m/s (east, north)
uniform vec2 uCloudWind;
uniform float uWet;     // 0..1 rain darkening
uniform float uHD, uSnow, uDusk, uGust;
uniform float uDeck, uMist; // closed cloud deck (flat light), valley mist
uniform float uFlash;       // lightning, 0..1

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

${TERRAIN_MATERIAL_GLSL}

void main() {
  vec3 n = normalize(vNormal);
  float d = length(vWorld - uEye);
  float h = (vWorld.y - uHeightRange.x) / max(1.0, uHeightRange.y - uHeightRange.x);
  float slope = 1.0 - n.y;

  vec3 col;
  SurfaceMaterial material;
  Relief relief = Relief(1.0, 1.0, 0.0, 0.0, vec2(0.0));
  if (uHD > .5) {
    relief = terrainRelief(vWorld);
    material = surfaceMaterial(vWorld, n, d, h, relief);
    col = material.color;
  } else {
    vec2 ground = vWorld.xz / uTextureScale + uTextureOffset;
    float patchN = vnoise(ground / 160.0) - 0.5;
    col = mix(uGrassLow, uGrassHigh, smoothstep(0.1, 0.6, h + patchN * 0.3));
    col = mix(col, uDry, uTextureMix.x + (1.0 - uTextureMix.x) * smoothstep(0.35, 0.95, h + patchN * 0.2) * 0.85);
    col = mix(col, uRock, clamp(uTextureMix.y + smoothstep(.025, .16, slope) * uTextureMix.z, 0.0, .98));
    float fine = 1.0 - smoothstep(150.0, 900.0, d);
    float tex = (vnoise(ground / 5.0) - 0.5) * 0.35 * fine
              + (vnoise(ground / 21.0) - 0.5) * 0.3 * (1.0 - smoothstep(400.0, 2000.0, d))
              + (vnoise(ground / 75.0) - 0.5) * 0.25;
    col *= 1.0 + tex;
  }
  // Snow lies on gentle ground; steep slopes and some tussocks stay bare.
  float snowCover = uSnow * smoothstep(.5, .9, n.y + (vnoise(vec2(vWorld.x, -vWorld.z) / 13.0) - .5) * .32 - .12 * relief.form);
  vec3 snowCol = vec3(.80, .83, .88); // leaves headroom so the light still models the slopes
  col = mix(col, uHD > .5 ? pow(snowCol, vec3(2.2)) : snowCol, clamp(snowCover * 1.15, 0.0, .96));
  // Under a closed deck colours lose some saturation.
  col = mix(col, vec3(dot(col, vec3(.299, .587, .114))), .16 * uDeck * (1.0 - snowCover));

  // Wind: bands of bent grass sweeping downwind.
  float windSpeed = length(uWind);
  if (windSpeed > 0.01) {
    vec2 wd = uWind / windSpeed;
    vec2 ground = vec2(vWorld.x, -vWorld.z);
    float phase = dot(ground, wd) / 7.0 - uTime * (1.2 + windSpeed * 0.25) + vnoise(ground / 35.0) * 5.0;
    col *= 1.0 + 0.07 * sin(phase) * min(1.0, windSpeed / 8.0) * uGust * (1.0 - smoothstep(80.0, 700.0, d));
  }
  col *= 1.0 - 0.2 * uWet;

  vec3 lightNormal = uHD > .5 ? material.normal : n;
  float diff = max(dot(lightNormal, uSunDir), 0.0);
  float hemi = 0.55 + 0.45 * n.y;
  // Moving cloud shadows (and a duller, flatter light under overcast skies).
  float shadow = 0.0;
  if (uCloud > 0.0) {
    vec2 cp = (vec2(vWorld.x, -vWorld.z) - uCloudWind * uTime * 6.0) / 520.0;
    float c = vnoise(cp) * 0.6 + vnoise(cp * 2.3) * 0.3 + vnoise(cp * 5.1) * 0.1;
    shadow = smoothstep(0.60 - 0.22 * uCloud, 0.70 - 0.22 * uCloud, c) * min(1.0, uCloud * 1.35) * (1.0 - uDeck);
  }
  // A closed deck hides the sun: soft, nearly shadowless light from the whole sky.
  float sun = 0.95 * (1.0 - 0.35 * uWet) * (1.0 - 0.6 * shadow) * (1.0 - 0.82 * uDeck * (1.0 - .45 * uSnow));
  vec3 lit = col * ((0.42 + 0.12 * uWet + 0.34 * uDeck) * hemi + sun * diff);
  if (uHD > .5) {
    // The mesh's own small spurs and gullies, a little stronger with distance where haze flattens them.
    float relievo = mix(.6, 1.6, smoothstep(80.0, 700.0, d));
    lightNormal = normalize(lightNormal + vec3(-relief.slope.x, 0.0, relief.slope.y) * relievo);
    diff = max(dot(lightNormal, uSunDir), 0.0);
    float visibility = mix(.22, 1.0, relief.sun);
    col *= 1.0 + .20 * relief.form;
    float occlusion = relief.open * relief.open * (1.0 + .14 * relief.form) * mix(.62, 1.0, material.ao);
    vec3 skyLight = mix(mix(vec3(.34, .42, .53), vec3(.44, .38, .46), uDusk), vec3(.50, .53, .56), uDeck) * (.70 + .30 * lightNormal.y) * occlusion;
    // Light returned by the sunlit ground keeps shaded slopes readable on a phone.
    vec3 bounce = vec3(.10, .085, .06) * (1.0 - uDeck) * (1.0 - .5 * lightNormal.y);
    vec3 direct = mix(vec3(1.18, 1.07, .90), vec3(2.75, 1.42, .60), uDusk) * sun * diff * visibility;
    // A closed deck still lights slopes facing its brighter side, or the hills turn to paper cut-outs.
    direct += vec3(.30, .31, .32) * uDeck * (dot(lightNormal, normalize(uSunDir + vec3(0.0, .6, 0.0))) - .55);
    vec3 halfVector = normalize(uSunDir + normalize(uEye - vWorld));
    float rough = clamp(material.roughness * (1.0 - .32 * uWet), .18, 1.0);
    float spec = pow(max(0.0, dot(lightNormal, halfVector)), mix(72.0, 8.0, rough)) * (.018 + .08 * uWet);
    lit = max(col * (skyLight + bounce + direct), 0.0) + spec * sun * visibility;
    lit = pow(lit / (vec3(1.0) + lit * .38), vec3(1.0 / 2.2));
    // Aerial perspective: farther ridges turn paler and bluer, so overlapping hills separate. It moves colour, not
    // contrast; how much of a clue the weather hides stays with the haze below (environment.js visibilityFactor).
    float air = (1.0 - exp(-d / 1900.0)) * (1.0 - .6 * uDeck);
    lit = mix(lit, vec3(dot(lit, vec3(.299, .587, .114))) * mix(vec3(.92, 1.0, 1.14), vec3(1.10, .98, .92), uDusk) + .07, air * .38);
  } else lit *= mix(vec3(1.0), vec3(1.14, .9, .71), uDusk);

  // Wet ground reflects the sky at grazing angles.
  float graze = pow(1.0 - max(dot(n, normalize(uEye - vWorld)), 0.0), 4.0);
  float sheen = graze * .28;
  if (uHD > .5) sheen += (.10 + .5 * graze) * clamp(relief.flow * .8 + max(0.0, -relief.form) * .35, 0.0, 1.0); // water gathers in hollows
  lit = mix(lit, uFogColor, min(sheen, .5) * uWet);
  lit = lit * (1.0 + 1.1 * uFlash) + vec3(.030, .036, .050) * uFlash;
  float fog = 1.0 - exp(-pow(d * uFogDensity, 1.35));
  vec3 outCol = mix(lit, uFogColor, clamp(fog, 0.0, 1.0));
  // Valley mist: pools in low ground and thins with height, so ridges and the skyline stay sharp.
  float above = max(0.0, vWorld.y - uHeightRange.x);
  float mistDepth = 8.0 + .45 * (uHeightRange.y - uHeightRange.x);
  // Two layers: a thin film over the slopes and a bank that fills the valley floors.
  float mist = uMist * (exp(-above / mistDepth) * .52 + .06 + .62 * exp(-above / (.32 * mistDepth))) * (1.0 - exp(-d / 260.0));
  if (uMist > 0.0) {
    // Drifting banks instead of an even film: thicker here, thinner there, the same amount on average.
    vec2 bank = (vec2(vWorld.x, -vWorld.z) - uCloudWind * uTime * 2.0) / 330.0 + vec2(uTime * .012, 0.0);
    mist *= .45 + 1.1 * (vnoise(bank) * .65 + vnoise(bank * vec2(2.7, 3.1) + 5.0) * .35);
  }
  outCol = mix(outCol, mix(uFogColor, vec3(.84, .86, .87), .5), clamp(mist, 0.0, .88));
  gl_FragColor = vec4(outCol, 1.0);
}`;

const SKY_VERT = `
attribute vec2 aPos;
varying vec2 vNdc;
void main() { vNdc = aPos; gl_Position = vec4(aPos, 0.999, 1.0); }`;

const SKY_FRAG = `
precision highp float;
varying vec2 vNdc;
uniform float uPitch;
uniform float uTanHalfV;
uniform float uTanHalfH;
uniform float uHeading;
uniform vec3 uHorizon;
uniform vec3 uZenith;
uniform float uTime;
uniform float uCloud;
uniform vec2 uWind;
uniform float uWet;
uniform float uNature, uBirdHeading;
uniform float uSolar;
uniform vec3 uSolarSun;
uniform vec3 uSunDir;                       // world (x east, y up, z = -north)
uniform float uDeck, uDeckTone, uDeckForm, uDusk, uFog, uStorm;
uniform float uSkySeed, uFlash, uBolt, uBoltAz, uBoltSeed;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
const mat2 OCTAVE = mat2(1.62, 1.22, -1.22, 1.62); // turns each octave, so no square lattice shows
float fbm(vec2 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { s += a * vnoise(p); p = OCTAVE * p; a *= 0.5; }
  return s;
}
float fbm4(vec2 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) { s += a * vnoise(p); p = OCTAVE * p; a *= 0.5; }
  return s;
}

void main() {
  vec3 fwd = vec3(sin(uHeading) * cos(uPitch), sin(uPitch), -cos(uHeading) * cos(uPitch));
  vec3 right = vec3(cos(uHeading), 0.0, sin(uHeading));
  vec3 up = vec3(-sin(uHeading) * sin(uPitch), cos(uPitch), cos(uHeading) * sin(uPitch));
  vec3 ray = normalize(fwd + right * vNdc.x * uTanHalfH + up * vNdc.y * uTanHalfV);
  float elev = uPitch + atan(vNdc.y * uTanHalfV);
  if (uSolar > .5) elev = asin(clamp(ray.y, -1.0, 1.0));
  float t = smoothstep(-0.02, 0.6, elev);
  vec3 c = mix(uHorizon, uZenith, pow(t, 0.65));
  vec3 sunDir = normalize(uSunDir);
  float sunDot = max(dot(ray, sunDir), 0.0);
  vec3 sunCol = mix(vec3(1.0, .96, .88), vec3(1.0, .62, .32), uDusk);
  float open = 1.0 - uDeck;
  // Forward scattering towards the sun, and a pale band of haze just above the horizon.
  c += sunCol * (pow(sunDot, 3.0) * (.08 + .14 * uDusk) + pow(sunDot, 24.0) * .16) * open;
  c = mix(c, mix(uHorizon, vec3(.86, .88, .9), .3 * open), exp(-max(elev, 0.0) * 16.0) * .45);
  float az = uHeading + atan(vNdc.x * uTanHalfH);
  vec2 dir = vec2(sin(az), cos(az));
  float dist = 1.0 / max(sin(max(elev, 0.0)), 0.025);   // distance along the cloud layer, in deck heights
  vec2 drift = uWind * uTime * 0.012;
  float rel = atan(sin(az - uBirdHeading), cos(az - uBirdHeading)); // bearing from the quiz's own view: no jump at north
  float across = uWind.x * cos(uHeading) - uWind.y * sin(uHeading);
  float lowDist = 1.0 / (sin(max(elev, 0.0)) + .07);                // flattened dome: keeps shapes near the horizon
  c = mix(c, vec3(.84, .50, .44), uDusk * open * exp(-pow((elev - .10) / .11, 2.0)) * .45);
  if (uDeck < .7 && elev > 0.0) {
    // High, thin ice cloud: streaks, never enough to grey the sky.
    vec2 p = mat2(.86, .5, -.5, .86) * (dir * lowDist) * vec2(.34, 1.25) + uSkySeed - drift * .3;
    float veil = smoothstep(.46, .85, fbm4(p + fbm4(p * .7 + 4.0) * .9));
    c = mix(c, mix(vec3(.93, .95, .97), sunCol, .75 * uDusk), veil * (.30 + .25 * uDusk) * smoothstep(.02, .12, elev) * open);
  }
  if (uCloud > 0.0 && uDeck < .7 && elev > 0.0) {
    // Cumulus in four rows, far to near. This low over the horizon a cloud is seen from the side: flat base,
    // rounded top, lit on the side that faces the sun.
    float sunSide = sin(atan(sunDir.x, -sunDir.z) - az);
    for (int i = 0; i < 4; i++) {
      float fi = float(i), base = .020 * pow(2.25, fi), size = base * 1.1 + .024;
      float v = (elev - base) / size;
      if (v < -.15 || v > 1.35) continue;
      float u = rel / size * .62 - across * uTime * .0011 / .16 + fi * 17.3 + uSkySeed;
      float group = vnoise(vec2(u * .55, fi * 5.1 + uSkySeed));
      vec2 p = vec2(u, v * .8 + fi * 7.7) * 1.9;
      p += (vnoise(p * .8 + 2.0) - .5) * .7;
      float shape = fbm(p);
      float body = shape * 1.25 + group * .95 - 1.22 + uCloud * .52 - max(v, 0.0) * .50 - max(0.0, v - .55) * 1.5;
      float cover = smoothstep(0.0, .13, body) * smoothstep(-.09, .05, v + (shape - .5) * .16);
      if (cover < .004) continue;
      float toSun = fbm4(p + vec2(sunSide * .30, .26));
      float lit = clamp(.34 + (shape - toSun) * 2.3 + v * .62, 0.0, 1.0);
      vec3 shade = mix(vec3(.55, .60, .67), vec3(.50, .40, .46), uDusk);
      vec3 bright = mix(vec3(1.0, .99, .97), vec3(1.0, .70, .42), uDusk);
      vec3 cloudCol = mix(shade, bright, lit * (1.0 - .25 * smoothstep(.5, 1.0, body)));
      cloudCol = mix(cloudCol, c, .62 * exp(-fi * .85));            // the far rows sink into the haze
      c = mix(c, cloudCol, cover * .96 * smoothstep(0.0, .02, elev));
    }
  }
  if (uDeck > 0.0) {
    // Closed deck. deckForm sets its character: a smooth sheet (drizzle, snow), broken rolls (overcast, rain),
    // heavy torn bases (storm).
    vec2 q = dir * lowDist * .62 + uSkySeed - drift * (.5 + uStorm);
    vec2 bend = vec2(fbm4(q * .7 + 3.1), fbm4(q * .7 - 1.7));
    float s = fbm(q * vec2(1.0, 1.15) + bend * (.6 + 1.4 * uDeckForm));
    float rolls = 1.0 - abs(2.0 * fbm4(q * 1.7 + bend * 2.2) - 1.0);
    float tone = uDeckTone * (1.0 + uDeckForm * ((s - .48) * 1.7 - (rolls - .78) * .75) + (s - .48) * .22);
    vec3 deck = vec3(tone) * mix(vec3(.97, 1.0, 1.04), vec3(.90, .99, 1.07), uStorm);
    deck = mix(deck, uHorizon, (1.0 - exp(-dist * .05)) * (1.0 - .35 * uDeckForm));
    // Clear air under the cloud base: a paler band that sets off the skyline.
    deck += vec3(.105, .110, .095) * exp(-max(elev, 0.0) * mix(15.0, 7.5, uStorm)) * max(uStorm * 1.7, .55 * uWet);
    // Rain curtains hang from the base and lean with the wind.
    float curtain = fbm4(vec2(rel * 8.0 + elev * across * .5 - across * uTime * .006 + uSkySeed, .5 + uTime * .02));
    deck *= 1.0 - .30 * smoothstep(.40, .72, curtain) * (1.0 - smoothstep(.02, .20, elev)) * clamp(uWet - .2, 0.0, 1.0);
    c = mix(c, deck, uDeck * smoothstep(-0.01, 0.03, elev));
  }
  if (uFlash > 0.0) {
    float x = rel - uBoltAz;
    c += vec3(.36, .40, .50) * uFlash * (.25 + .75 * exp(-x * x * 7.0)) * (.55 + .9 * fbm4(vec2(rel * 5.0, elev * 9.0) + uBoltSeed));
    if (uBolt > 0.0 && elev < .34) {
      // One jagged channel and a side branch; the hills cover its foot.
      float jag = (vnoise(vec2(elev * 24.0, uBoltSeed)) - .5) * .11 + (vnoise(vec2(elev * 85.0, uBoltSeed + 9.0)) - .5) * .028;
      float fork = x - jag - max(0.0, .15 - elev) * .62 - (vnoise(vec2(elev * 60.0, uBoltSeed + 4.0)) - .5) * .03;
      float main = abs(x - jag), side = elev < .15 ? abs(fork) : 1.0;
      float bolt = (1.0 - smoothstep(.0009, .0026, main)) + .55 * (1.0 - smoothstep(.0006, .0018, side)) + .30 * exp(-main * 55.0);
      c += vec3(.86, .90, 1.0) * bolt * uBolt * (1.0 - smoothstep(.20, .34, elev));
    }
  }
  if (uSolar > .5 && elev > 0.0) {
    float angle = acos(clamp(dot(ray, normalize(uSolarSun)), -1.0, 1.0));
    float disk = 1.0 - smoothstep(.007, .009, angle);
    float halo = exp(-angle * angle / .0018) * .26;
    c += vec3(1.0, .76, .42) * halo;
    c = mix(c, vec3(1.0, .95, .76), disk);
  }
  // A small flock in the world sky, never over the ground or map: each quiz has its own place, course and size.
  if (uNature > 0.0 && elev > .03) {
    float course = hash(vec2(uSkySeed, 3.0)) < .5 ? -1.0 : 1.0, scale = .75 + .6 * hash(vec2(uSkySeed, 7.0));
    float lead = (hash(vec2(uSkySeed, 1.0)) - .5) * .5 - course * .05 + course * uTime * .010, height = .15 + .13 * hash(vec2(uSkySeed, 5.0));
    for (int i = 0; i < 8; i++) {
      float fi = float(i);
      if (fi >= uNature) continue;
      // A loose V behind the leader, each bird a little out of line.
      float rank = ceil(fi * .5), side = mod(fi, 2.0) * 2.0 - 1.0, own = hash(vec2(fi, uSkySeed)), span = .0085 * scale * (.85 + .3 * own);
      float dx = sin(rel - lead + course * rank * .021 * scale + (own - .5) * .008) / span;
      float dy = elev - height - side * rank * .007 * scale - (own - .5) * .006 - sin(uTime * .5 + fi) * .003;
      if (abs(dx) > 1.0) continue;
      // Wings beat in bursts, then glide.
      float beat = sin(uTime * 7.0 + fi * 1.9) * smoothstep(-.2, .5, sin(uTime * .7 + own * 6.0)), a = abs(dx);
      float wing = span * (a * (.30 + .55 * beat) - a * a * (.28 + .30 * beat)), thick = .00125 * scale * (1.0 - .75 * a);
      c = mix(c, vec3(.13, .15, .17), .75 * (1.0 - smoothstep(thick * .5, thick + .0006, abs(dy - wing))));
    }
  }
  c = mix(c, uHorizon, uFog * .5);   // fog washes the sky out
  gl_FragColor = vec4(c, 1.0);
}`;

// One precipitation layer for both live play and exports. Drops and flakes fall in depth layers (z: 0 far, 1 near)
// with their own size, speed and focus. Every column has its own phase and pace, so no grid or rhythm shows.
const WEATHER_FRAG = `
precision highp float;
varying vec2 vNdc;
uniform vec2 uResolution;
uniform float uTime, uRain, uSnow, uAcross, uGust;
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float rainLayer(vec2 s, float z, float layer) {
  float slant = clamp(uAcross * (.024 + .012 * z) * uGust, -.7, .7);
  float cols = mix(64.0, 13.0, z), rows = mix(4.4, 1.5, z);
  float x = (s.x + s.y * slant) * cols + layer * 31.7, column = floor(x);
  float own = hash(vec2(column, layer * 7.1 + 3.0));
  float y = (s.y + uTime * mix(1.5, 3.3, z) * (.85 + .3 * own)) * rows + own * 19.0;
  vec2 id = vec2(column, floor(y)), cell = vec2(fract(x), fract(y));
  float wide = max(.0009 + .0011 * z, .6 / uResolution.y) * cols;
  float len = mix(.055, .17, z) * rows * mix(.35, 1.0, uRain) * (.7 + .6 * hash(id + 5.3));
  float cx = .2 + .6 * hash(id + 11.7), cy = hash(id + 29.3) * (1.0 - len);
  // Bright head, fading tail.
  float body = smoothstep(cy, cy + .015, cell.y) * (1.0 - smoothstep(cy + len * .2, cy + len, cell.y));
  return step(hash(id + layer * 73.0), uRain * mix(.62, .34, z)) * body
    * (1.0 - smoothstep(wide * .35, wide, abs(cell.x - cx))) * mix(.17, .36, z);
}
float snowLayer(vec2 s, float z, float layer) {
  float scale = mix(34.0, 4.4, sqrt(z));
  vec2 p = s + vec2(-uAcross * mix(.006, .028, z), mix(.05, .25, z)) * uTime;
  p = p * scale + layer * 19.3;
  p.y += hash(vec2(floor(p.x), layer)) * 7.0;
  vec2 id = floor(p), cell = fract(p);
  float own = hash(id + 17.0), turn = uTime * (.5 + own) + own * 6.28;
  vec2 center = .5 + (vec2(hash(id + 13.0), hash(id + 31.0)) - .5) * .34 + vec2(sin(turn), .4 * cos(turn * .7)) * .13;
  float radius = max(.0011 + .0050 * z * z, .55 / uResolution.y) * scale * (.7 + .6 * own);
  float soft = radius * mix(.45, 1.0, z);                 // near flakes are out of focus
  return step(hash(id + layer * 57.0), uSnow * mix(.52, .24, z)) * mix(.80, .40, z)
    * (1.0 - smoothstep(radius - soft * .6, radius + soft, length(cell - center)));
}
void main() {
  vec2 uv = vNdc * .5 + .5;
  vec2 screen = vec2(uv.x * uResolution.x / uResolution.y, uv.y);
  float rain = 0.0, snow = 0.0;
  if (uRain > 0.0) {
    for (int i = 0; i < 5; i++) {
      float layer = float(i);
      if (uRain < .5 && i > 2) continue;                  // drizzle: only fine, distant drops
      rain += rainLayer(screen, layer / 4.0, layer);
    }
    // Rain comes in sheets: denser and thinner bands pass with the gusts.
    rain *= .62 + .76 * vnoise(vec2(screen.x * 1.4 + uAcross * uTime * .06, uTime * .4));
  }
  if (uSnow > 0.0) for (int i = 0; i < 6; i++) snow += snowLayer(screen, float(i) / 5.0, float(i));
  float veil = uRain * .05;                               // rain softens contrast a little
  float alpha = clamp(rain + snow + veil, 0.0, .8);
  gl_FragColor = vec4(mix(vec3(.80, .84, .88), vec3(.97, .98, 1.0), min(1.0, snow * 3.0)), alpha);
}`;

/** [near, far] view-depth ranges, drawn in order (see render()). */
const RANGES = [[250, 16000], [1.5, 260]];

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

function program(gl, vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  return p;
}

function perspective(vfov, aspect, near, far) {
  const f = 1 / Math.tan(vfov / 2), nf = 1 / (near - far);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
}

function lookDir(eye, fwd) {
  const up = [0, 1, 0];
  const z = [-fwd[0], -fwd[1], -fwd[2]];
  let x = [up[1] * z[2] - up[2] * z[1], up[2] * z[0] - up[0] * z[2], up[0] * z[1] - up[1] * z[0]];
  const xl = Math.hypot(...x); x = x.map((v) => v / xl);
  const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
  const dot = (a) => a[0] * eye[0] + a[1] * eye[1] + a[2] * eye[2];
  return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x), -dot(y), -dot(z), 1]);
}

function materialProgram(gl) {
  const modern = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
  if (modern) {
    const vs = '#version 300 es\n' + VERT.replace(/attribute/g, 'in').replace(/varying/g, 'out');
    const fs = '#version 300 es\n#define MATERIAL_GRADIENTS\n#define MATERIAL_ARRAY\n#define MATERIAL_SAMPLER sampler2DArray\n'
      + FRAG.replace('precision highp float;', 'precision highp float;\nprecision highp sampler2DArray;\nout vec4 fragColor;')
        .replace(/varying/g, 'in').replace(/texture2D/g, 'texture').replace(/gl_FragColor/g, 'fragColor');
    return program(gl, vs, fs);
  }
  const gradients = gl.getExtension('EXT_shader_texture_lod') && gl.getExtension('OES_standard_derivatives');
  const prefix = gradients ? '#extension GL_EXT_shader_texture_lod : enable\n#extension GL_OES_standard_derivatives : enable\n#define MATERIAL_GRADIENTS\n#define MATERIAL_GRAD texture2DGradEXT\n' : '';
  return program(gl, VERT, prefix + FRAG);
}

export class TerrainRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    // Stencil marks rendered terrain so decorative plants can never cut into the sky.
    const opts = { antialias: true, preserveDrawingBuffer: true, depth: true, stencil: true };
    const gl = canvas.getContext('webgl2', opts) || canvas.getContext('webgl', opts);
    if (!gl) throw new Error('WebGL is not available');
    this.gl = gl;
    this.webgl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    this.uint32 = this.webgl2 || !!gl.getExtension('OES_element_index_uint');
    this.prog = materialProgram(gl);
    this.sky = program(gl, SKY_VERT, SKY_FRAG);
    this.personProg = program(gl, PERSON_VERT, PERSON_FRAG);
    this.weatherProg = program(gl, SKY_VERT, WEATHER_FRAG);
    this.natureProg = program(gl, NATURE_VERT, NATURE_FRAG);
    // Complete placeholder shared by disabled material samplers.
    this.placeholder = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.placeholder);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([128, 128, 128, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    if (this.webgl2) {
      this.arrayPlaceholder = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.arrayPlaceholder);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 1, 1, 1);
    }
    this.personBuf = gl.createBuffer();
    this.skyBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.skyBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    this.meshes = [];
  }

  setViewmodel(settings = null) {
    this.viewmodelEnabled = !!settings;
    if (!settings) return;
    if (!this.viewmodel) this.viewmodel = new KnifeViewModel(this.gl, () => {
      if (this.viewmodelEnabled && this.lastFrame && !this.lastFrame.options.motion.clockRunning) {
        this.render(this.lastFrame.camera, this.lastFrame.options);
      }
    });
    this.viewmodel.setOptions(settings);
  }

  async prepareViewmodel(time, motion = {}) {
    if (this.viewmodelEnabled) await this.viewmodel.prepare(time, motion);
  }

  async prepareWatch() {
    if (!this.watchViewmodel) this.watchViewmodel = new WatchViewModel(this.gl, () => {
      if (this.lastFrame?.options.watch) this.render(this.lastFrame.camera, this.lastFrame.options);
    });
    await this.watchViewmodel.ready;
  }

  setPerson(person = null) {
    if (person?.skin === 'conquest' && !this.friendSprite) this.friendSprite = new FriendSprite(this.gl, () => {
      if (this.lastFrame) this.render(this.lastFrame.camera, this.lastFrame.options);
    });
    if (person && this.person && ['x', 'y', 'z', 'height', 'heading', 'pitch', 'pose', 'skin'].every(k => person[k] === this.person[k])) return;
    this.person = person;
    if (!person) { this.personCount = 0; return; }
    this.personPose = null;
    this.updatePersonMotion();
  }

  updatePersonMotion({ wave = 0, time = 0 } = {}) {
    if (!this.person) return;
    wave = Number.isFinite(wave) ? Math.max(0, Math.min(1, wave)) : 0;
    time = wave && Number.isFinite(time) ? time : 0;
    if (this.personPose?.wave === wave && this.personPose.time === time) return;
    const vertices = personVertices(this.person, { wave, time }), gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.personBuf);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
    this.personCount = vertices.length / 9;
    this.personPose = { wave, time };
  }

  drawPerson(projection, view, eye, sun, horizon, fogDensity, camera) {
    if (this.person?.skin === 'conquest' && this.personMotion?.sprite && this.friendSprite?.loaded) {
      this.friendSprite.render(this.person, this.personMotion, projection, view, camera, eye, horizon, fogDensity);
      return;
    }
    if (!this.personCount) return;
    const gl = this.gl, p = this.personProg;
    gl.useProgram(p);
    gl.uniformMatrix4fv(gl.getUniformLocation(p, 'uProj'), false, projection);
    gl.uniformMatrix4fv(gl.getUniformLocation(p, 'uView'), false, view);
    gl.uniform3fv(gl.getUniformLocation(p, 'uEye'), eye);
    gl.uniform3fv(gl.getUniformLocation(p, 'uSunDir'), sun);
    gl.uniform3fv(gl.getUniformLocation(p, 'uFogColor'), horizon);
    gl.uniform1f(gl.getUniformLocation(p, 'uFogDensity'), fogDensity);
    gl.uniform1f(gl.getUniformLocation(p, 'uHighVis'), personHighVis(this.person) ? 1 : 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.personBuf);
    const attrs = ['aPos', 'aNormal', 'aColor'].map((name) => gl.getAttribLocation(p, name));
    attrs.forEach((a, i) => { gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, 3, gl.FLOAT, false, 36, i * 12); });
    // Bodies use the same depth buffer and projection as the terrain in BOTH
    // passes, so a near ridge can cover a more distant friend correctly.
    gl.disable(gl.CULL_FACE);
    gl.drawArrays(gl.TRIANGLES, 0, this.personCount);
    gl.enable(gl.CULL_FACE);
    attrs.forEach((a) => gl.disableVertexAttribArray(a));
  }

  /** @param {import('../engine/terrainModel.js').TerrainModel} model */
  setTerrain(model, { seed = model.seed, world = model.meta?.world || 'classic' } = {}) {
    const gl = this.gl;
    if (this.natureMeshes) for (const mesh of Object.values(this.natureMeshes)) { gl.deleteBuffer(mesh.buffer); gl.deleteBuffer(mesh.shadow.buffer); }
    this.natureMeshes = null;
    if (this.groundCover) gl.deleteBuffer(this.groundCover.buffer);
    this.groundCover = null;
    for (const texture of Object.values(this.reliefTextures || {})) gl.deleteTexture(texture);
    this.relief = this.reliefTextures = this.reliefSun = this.reliefData = null;
    for (const m of this.meshes) { gl.deleteBuffer(m.vbo); gl.deleteBuffer(m.ibo); }
    this.model = model;
    this.textureSeed = seed;
    this.skySeed = new Random(`${seed}|sky`).range(0, 60); // every quiz gets its own clouds
    this.textureWorld = world;
    this.textureMode = this.skyline = null;
    const L = model.size, n = model.n;
    const main = [];
    for (let j = 0; j < n; j++) main.push(j * model.cell);
    this.meshes = [this.buildMesh(main, main, null, 0)];

    // Coarse skirt around the map (the model's outer lowland), overlapping the
    // map edge slightly and sunk a little so the full-resolution mesh wins.
    const stride = 8;
    const out = [6500, 4200, 2800, 1900, 1300, 900, 620, 420, 280, 180, 100, 45];
    const inner = [];
    for (let j = 0; j < n; j += stride) inner.push(j * model.cell);
    if (inner[inner.length - 1] < L) inner.push(L);
    const axis = [...out.map((d) => -d), ...inner, ...out.slice().reverse().map((d) => L + d)];
    const s = stride * model.cell;
    this.meshes.push(this.buildMesh(axis, axis, (x0, y0, x1, y1) => x0 >= s && y0 >= s && x1 <= L - s && y1 <= L - s, 0.6));
  }

  /** The surface style for these settings; plants follow it, so it is known before either is built. */
  updateSurface(environment) {
    const mode = normaliseTextureMode(environment.texture);
    if (mode === this.textureMode) return;
    this.textureMode = mode;
    this.terrainTexture = terrainTexture(this.textureSeed, mode, this.textureWorld);
  }

  prepareEnvironment(environment, camera = null) {
    const gl = this.gl;
    // Preparing without naming a style keeps the current one; only a frame may fall back to the seed's own.
    if (environment.texture || !this.textureMode) this.updateSurface(environment);
    const redraw = () => { if (this.lastFrame && !this.disposed) this.render(this.lastFrame.camera, this.lastFrame.options); };
    if (environment.hd && !this.surfaceTextures) this.surfaceTextures = new EnvironmentTextures(gl, {
      albedo: 'surface-albedo-roughness.webp', normal: 'surface-normal-ao.webp',
    }, redraw, { arrays: this.webgl2 });
    if ((environment.foliage || environment.nature) && !this.plantTextures)
      this.plantTextures = new EnvironmentTextures(gl, { foliage: 'foliage-atlas.webp' }, redraw, { premultiply: true });
    const densities = { foliage: densityProfile(environment.foliageDensity).id, nature: densityProfile(environment.natureDensity).id };
    const surface = this.terrainTexture, upload = (buffer, data, usage) => {
      buffer ||= gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer); gl.bufferData(gl.ARRAY_BUFFER, data, usage);
      return { buffer, count: data.length / NATURE_STRIDE };
    };
    const changed = ['foliage', 'nature'].filter(key => environment[key]
      && (this.natureMeshes?.[key]?.density !== densities[key] || this.natureMeshes[key].surface !== surface.id));
    if (changed.length) {
      const data = buildNatureMeshes(this.model, { foliageDensity: densities.foliage, natureDensity: densities.nature, surface });
      this.natureMeshes ||= {};
      for (const key of changed) {
        const old = this.natureMeshes[key];
        this.natureMeshes[key] = { ...upload(old?.buffer, data[key], gl.STATIC_DRAW), density: densities[key], surface: surface.id,
          shadow: upload(old?.shadow.buffer, data.shadows[key], gl.STATIC_DRAW) };
      }
    }
    if (environment.foliage && camera && groundCoverKey(camera, densities.foliage, surface) !== this.groundCover?.key) {
      const data = buildGroundCover(this.model, camera, undefined, densities.foliage, surface);
      this.groundCover = { ...upload(this.groundCover?.buffer, data.vertices, gl.DYNAMIC_DRAW), key: data.key };
    }
    if ((environment.foliage || environment.nature) && camera) {
      const key = `${camera.x.toFixed(1)}:${camera.y.toFixed(1)}:${camera.z.toFixed(1)}`;
      if (this.skyline?.key !== key) this.skyline = { key, data: terrainSkyline(this.model, camera) };
    }
  }

  /** Relief light for this terrain, baked on first HD use; a moved sun only refreshes its shadow channel. */
  prepareRelief(sun) {
    const gl = this.gl;
    const upload = (texture, data) => {
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.relief.n, this.relief.n, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    };
    if (!this.relief) {
      this.relief = bakeRelief(this.model);
      this.reliefTextures = { light: gl.createTexture(), slope: gl.createTexture() };
      upload(this.reliefTextures.slope, slopePixels(this.relief));
      for (const texture of Object.values(this.reliefTextures)) {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      }
    }
    const key = sun.map((v) => v.toFixed(4)).join();
    if (key === this.reliefSun) return;
    this.reliefSun = key;
    this.reliefData = reliefPixels(this.relief, sun, this.reliefData);
    upload(this.reliefTextures.light, this.reliefData);
  }

  async prepareEnvironmentReady(environment) {
    this.prepareEnvironment(environment);
    await Promise.all([environment.hd ? this.surfaceTextures?.ready : null,
      environment.foliage || environment.nature ? this.plantTextures?.ready : null]);
  }

  drawNature(projection, view, eye, sun, horizon, fogDensity, environment, weather, time, gust, flash) {
    if (!this.natureMeshes || (!environment.foliage && !environment.nature) || !this.plantTextures?.loaded || !this.skyline) return;
    const gl = this.gl, p = this.natureProg, hd = environment.hd && this.surfaceTextures?.loaded, whiteout = weather.whiteout;
    gl.useProgram(p);
    gl.uniformMatrix4fv(gl.getUniformLocation(p, 'uProj'), false, projection);
    gl.uniformMatrix4fv(gl.getUniformLocation(p, 'uView'), false, view);
    gl.uniform4fv(gl.getUniformLocation(p, 'uSkyline'), this.skyline.data);
    for (const [key, value] of Object.entries({ uEye: eye, uSunDir: sun, uFogColor: horizon, uGround: groundColor(this.terrainTexture),
      uFriend: this.person ? [this.person.x, -this.person.y, 1] : [0, 0, 0] })) gl.uniform3fv(gl.getUniformLocation(p, key), value);
    for (const [key, value] of Object.entries({ uFogDensity: fogDensity, uTime: time, uGust: gust, uFlash: flash,
      uWet: weather.wet || 0, uSnow: weather.snow || 0, uDusk: weather.dusk || 0, uDeck: whiteout ? 0 : weather.deck || 0,
      uMist: whiteout ? 0 : weather.mist || 0, uMapSize: this.model.size, uReliefNodes: this.relief?.n || 1,
      uHD: hd ? 1 : 0 })) gl.uniform1f(gl.getUniformLocation(p, key), value);
    gl.uniform2fv(gl.getUniformLocation(p, 'uWind'), weather.wind || [0, 0]);
    gl.uniform2fv(gl.getUniformLocation(p, 'uHeightRange'), [this.model.min, this.model.max]);
    [['uFoliage', this.plantTextures.textures.foliage], ['uSurface', this.surfaceTextures?.textures.albedo], ['uRelief', this.reliefTextures?.light]].forEach(([name, texture], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, texture || this.placeholder);
      gl.uniform1i(gl.getUniformLocation(p, name), unit);
    });
    const names = ['aPos', 'aNormal', 'aColor', 'aRoot', 'aSway', 'aUV', 'aKind'];
    const sizes = [3, 3, 3, 3, 1, 2, 1], offsets = [0, 3, 6, 9, 12, 13, 15];
    const attrs = names.map(name => gl.getAttribLocation(p, name));
    const draw = (mesh) => {
      if (!mesh.count) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buffer);
      attrs.forEach((a, i) => { gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, sizes[i], gl.FLOAT, false, NATURE_STRIDE * 4, offsets[i] * 4); });
      gl.drawArrays(gl.TRIANGLES, 0, mesh.count);
    };
    gl.disable(gl.CULL_FACE);
    const meshes = ['foliage', 'nature'].filter(key => environment[key]).map(key => this.natureMeshes[key]);
    // Shadows first, blended onto the ground without writing depth.
    gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE); gl.depthMask(false);
    gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(-2, -8);
    for (const mesh of meshes) draw(mesh.shadow);
    gl.disable(gl.POLYGON_OFFSET_FILL); gl.depthMask(true); gl.disable(gl.BLEND);
    // Leaf edges use the multisample coverage: smooth outlines without sorting. The canvas stays opaque.
    gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE); gl.colorMask(true, true, true, false);
    for (const mesh of meshes) draw(mesh);
    if (environment.foliage && this.groundCover) draw(this.groundCover);
    gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE); gl.colorMask(true, true, true, true);
    attrs.forEach(a => gl.disableVertexAttribArray(a)); gl.enable(gl.CULL_FACE);
  }

  dispose() {
    this.disposed = true; this.lastFrame = null;
    this.surfaceTextures?.dispose(); this.plantTextures?.dispose();
    this.viewmodel?.dispose(); this.friendSprite?.dispose(); this.watchViewmodel?.dispose(); this.rifleViewmodel?.dispose();
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }

  drawWeather(weather, camera, time, gust) {
    const rain = weather.precipitation ?? (weather.rain ? .72 : 0), snow = weather.snow || 0;
    if (!rain && !snow) return;
    const gl = this.gl, p = this.weatherProg;
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
    gl.useProgram(p); gl.bindBuffer(gl.ARRAY_BUFFER, this.skyBuf);
    const a = gl.getAttribLocation(p, 'aPos'); gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
    gl.uniform2f(gl.getUniformLocation(p, 'uResolution'), this.canvas.width, this.canvas.height);
    const hd = camera.heading * Math.PI / 180, wind = weather.wind || [0, 0];
    const across = wind[0] * Math.cos(hd) - wind[1] * Math.sin(hd);
    for (const [key, value] of Object.entries({ uTime: time, uRain: rain, uSnow: snow, uAcross: across, uGust: gust })) gl.uniform1f(gl.getUniformLocation(p, key), value);
    gl.drawArrays(gl.TRIANGLES, 0, 3); gl.disableVertexAttribArray(a); gl.disable(gl.BLEND);
  }

  buildMesh(xs, ys, skipQuad, sink) {
    const gl = this.gl, m = this.model;
    const nx = xs.length, ny = ys.length;
    const pos = new Float32Array(nx * ny * 3), nor = new Float32Array(nx * ny * 3);
    const e = m.cell;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const x = xs[i], y = ys[j];
        const inside = m.inside(x, y);
        const k = (j * nx + i) * 3;
        const step = inside ? e : Math.max(e, 0.5 * Math.min(Math.abs(xs[Math.min(i + 1, nx - 1)] - x) || e, Math.abs(ys[Math.min(j + 1, ny - 1)] - y) || e));
        pos[k] = x; pos[k + 1] = m.getElevation(x, y) - (inside ? sink : 0); pos[k + 2] = -y;
        const gx = (m.getElevation(x + step, y) - m.getElevation(x - step, y)) / (2 * step);
        const gy = (m.getElevation(x, y + step) - m.getElevation(x, y - step)) / (2 * step);
        // Normal of y = h(x, z') with z' = -north: (-dh/dx, 1, dh/dnorth)
        const l = Math.hypot(gx, 1, gy);
        nor[k] = -gx / l; nor[k + 1] = 1 / l; nor[k + 2] = gy / l;
      }
    }
    const idx = [];
    for (let j = 0; j < ny - 1; j++) {
      for (let i = 0; i < nx - 1; i++) {
        if (skipQuad && skipQuad(xs[i], ys[j], xs[i + 1], ys[j + 1])) continue;
        const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
        idx.push(a, b, c, b, d, c); // counter-clockwise seen from above
      }
    }
    const interleaved = new Float32Array(nx * ny * 6);
    for (let v = 0; v < nx * ny; v++) {
      interleaved.set(pos.subarray(v * 3, v * 3 + 3), v * 6);
      interleaved.set(nor.subarray(v * 3, v * 3 + 3), v * 6 + 3);
    }
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, interleaved, gl.STATIC_DRAW);
    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    const big = nx * ny > 65535;
    if (big && !this.uint32) throw new Error('32-bit indices not supported');
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, big ? new Uint32Array(idx) : new Uint16Array(idx), gl.STATIC_DRAW);
    return { vbo, ibo, count: idx.length, type: big ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT };
  }

  /** Render at a fixed pixel size instead of the canvas's CSS size (exports). */
  setFixedSize(width, height) {
    this.fixedSize = width && height ? { width, height } : null;
  }

  resize() {
    if (this.fixedSize) {
      const { width, height } = this.fixedSize;
      if (this.canvas.width !== width || this.canvas.height !== height) { this.canvas.width = width; this.canvas.height = height; }
      return;
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(this.canvas.clientWidth * dpr), h = Math.round(this.canvas.clientHeight * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
  }

  /**
   * camera: { x, y, z (eye elevation), heading, fov (horizontal), pitch } in metres / degrees.
   * weather: { cloud, wind [east, north] m/s, wet, fog, precipitation, snow, dusk }.
   * environment: optional hd / foliage / nature flags; environmentTime in seconds.
   * Weather is purely visual: it never changes the terrain geometry.
   */
  render(camera, { weather = {}, environment = {}, time = 0, environmentTime = time, motion = {}, personMotion = {}, sunHeading = camera.heading, solar = null, watch = null, rifle = null, fogDistance = 0 } = {}) {
    if (!this.model) return;
    this.lastFrame = { camera, options: { weather, environment, time, environmentTime, motion, personMotion, sunHeading, solar, watch } };
    this.updateSurface(environment);
    this.prepareEnvironment(environment, camera);
    this.personMotion = personMotion;
    this.updatePersonMotion({ wave: personMotion.wave, time });
    this.resize();
    const gl = this.gl, m = this.model;
    const W = this.canvas.width, H = this.canvas.height;
    gl.viewport(0, 0, W, H);
    const aspect = W / H;
    const hf = (camera.fov * Math.PI) / 180;
    const vfov = 2 * Math.atan(Math.tan(hf / 2) / aspect);
    const hd = (camera.heading * Math.PI) / 180, pt = (camera.pitch * Math.PI) / 180;
    const eye = [camera.x, camera.z, -camera.y];
    const fwd = [Math.sin(hd) * Math.cos(pt), Math.sin(pt), -Math.cos(hd) * Math.cos(pt)];
    const { cloud = 0, wind = [0, 0], wet = 0, fog = 0 } = weather;
    const { snow = 0, dusk = 0, deck = 0, mist = 0 } = weather;
    const deckTone = weather.deckTone ?? .7, storm = weather.storm && !fogDistance;
    const strike = storm ? lightning(environmentTime) : { flash: 0, bolt: 0, azimuth: 0, index: 0 };
    const gust = weather.gusts ? windGust(environmentTime, Math.hypot(...wind) > 5) : 1;
    const grey = [0.52, 0.55, 0.58];
    const mixc = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
    let horizon = [0.56, 0.64, 0.73], zenith = [0.25, 0.41, 0.63];
    const overcast = Math.max(deck * 0.85, wet * 0.9, cloud * 0.35);
    horizon = mixc(horizon, grey, overcast); zenith = mixc(zenith, [0.38, 0.42, 0.46], overcast);
    if (fog > 0) { horizon = mixc(horizon, [0.66, 0.69, 0.71], fog); zenith = mixc(zenith, [0.55, 0.59, 0.62], fog * 0.8); }
    if (dusk) { horizon = mixc(horizon, [.78, .53, .34], dusk * .8); zenith = mixc(zenith, [.29, .34, .47], dusk); }
    if (fogDistance) { horizon = [0.68, 0.7, 0.71]; zenith = [0.62, 0.65, 0.67]; } // milky whiteout
    if (weather.storm) { horizon = mixc(horizon, [.31, .36, .4], .6); zenith = mixc(zenith, [.23, .28, .33], .65); }
    if (strike.flash) horizon = mixc(horizon, [.62, .67, .76], strike.flash * .45);

    // Low sun from the side of the view direction: cross-lighting reveals slopes.
    const sunAz = ((sunHeading + 125) * Math.PI) / 180, sunEl = ((27 - dusk * 17) * Math.PI) / 180;
    const sun = solar?.direction || [Math.sin(sunAz) * Math.cos(sunEl), Math.sin(sunEl), -Math.cos(sunAz) * Math.cos(sunEl)];
    if (environment.hd) this.prepareRelief(sun);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.useProgram(this.sky);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.skyBuf);
    const sp = gl.getAttribLocation(this.sky, 'aPos');
    gl.enableVertexAttribArray(sp);
    gl.vertexAttribPointer(sp, 2, gl.FLOAT, false, 0, 0);
    gl.uniform1f(gl.getUniformLocation(this.sky, 'uPitch'), pt);
    gl.uniform1f(gl.getUniformLocation(this.sky, 'uTanHalfV'), Math.tan(vfov / 2));
    gl.uniform3fv(gl.getUniformLocation(this.sky, 'uHorizon'), horizon);
    gl.uniform3fv(gl.getUniformLocation(this.sky, 'uZenith'), zenith);
    gl.uniform1f(gl.getUniformLocation(this.sky, 'uTanHalfH'), Math.tan(hf / 2));
    gl.uniform1f(gl.getUniformLocation(this.sky, 'uHeading'), hd);
    gl.uniform1f(gl.getUniformLocation(this.sky, 'uTime'), environmentTime);
    gl.uniform1f(gl.getUniformLocation(this.sky, 'uCloud'), Math.max(cloud, wet * 0.9));
    gl.uniform2fv(gl.getUniformLocation(this.sky, 'uWind'), weather.cloudWind || wind);
    gl.uniform1f(gl.getUniformLocation(this.sky, 'uWet'), wet);
    gl.uniform1f(gl.getUniformLocation(this.sky, 'uNature'), environment.nature && !wet && !snow && !fogDistance ? densityProfile(environment.natureDensity).birds : 0);
    gl.uniform1f(gl.getUniformLocation(this.sky, 'uBirdHeading'), (weather.skyHeading ?? sunHeading) * Math.PI / 180);
    gl.uniform1f(gl.getUniformLocation(this.sky, 'uSolar'), solar ? 1 : 0);
    gl.uniform3fv(gl.getUniformLocation(this.sky, 'uSolarSun'), solar?.direction || [0, 1, 0]);
    gl.uniform3fv(gl.getUniformLocation(this.sky, 'uSunDir'), sun);
    for (const [key, value] of Object.entries({ uDeck: fogDistance ? 0 : deck, uDeckTone: deckTone, uDusk: dusk, uFog: fogDistance ? 1 : fog, uStorm: weather.storm ? 1 : 0,
      uDeckForm: weather.deckForm ?? .4, uSkySeed: this.skySeed || 0, uFlash: strike.flash, uBolt: strike.bolt, uBoltAz: strike.azimuth, uBoltSeed: strike.index * 7.3 + (this.skySeed || 0) }))
      gl.uniform1f(gl.getUniformLocation(this.sky, key), value);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.disableVertexAttribArray(sp);

    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.frontFace(gl.CCW);
    const p = this.prog;
    gl.useProgram(p);
    const view = lookDir(eye, fwd);
    gl.uniformMatrix4fv(gl.getUniformLocation(p, 'uView'), false, view);
    gl.uniform3fv(gl.getUniformLocation(p, 'uEye'), eye);
    gl.uniform3fv(gl.getUniformLocation(p, 'uSunDir'), sun);
    gl.uniform2fv(gl.getUniformLocation(p, 'uHeightRange'), [m.min, m.max]);
    gl.uniform3fv(gl.getUniformLocation(p, 'uFogColor'), horizon);
    // Fog shortens visibility to ~1.5 km but keeps the near and middle distance readable.
    // fogDistance (fog navigation) forces a whiteout: ~63% fog at that range, nearly opaque at twice it.
    // Daily weather fog: environment.js hazeDistance(), shared with visibilityFactor() so tools can keep clues in sight.
    const fogDensity = fogDistance ? 1 / fogDistance : 1 / hazeDistance(weather);
    gl.uniform1f(gl.getUniformLocation(p, 'uFogDensity'), fogDensity);
    gl.uniform1f(gl.getUniformLocation(p, 'uTime'), environmentTime);
    gl.uniform1f(gl.getUniformLocation(p, 'uCloud'), Math.max(cloud, wet * 0.6));
    gl.uniform2fv(gl.getUniformLocation(p, 'uWind'), wind);
    gl.uniform2fv(gl.getUniformLocation(p, 'uCloudWind'), weather.cloudWind || wind);
    gl.uniform1f(gl.getUniformLocation(p, 'uWet'), wet);
    gl.uniform1f(gl.getUniformLocation(p, 'uHD'), environment.hd && this.surfaceTextures?.loaded ? 1 : 0);
    const texture = this.terrainTexture;
    for (const [uniform, key] of [['uGrassLow', 'low'], ['uGrassHigh', 'high'], ['uDry', 'dry'], ['uRock', 'rock']])
      gl.uniform3fv(gl.getUniformLocation(p, uniform), texture[key]);
    gl.uniform4fv(gl.getUniformLocation(p, 'uTextureMix'), texture.mix);
    gl.uniform2fv(gl.getUniformLocation(p, 'uTextureOffset'), texture.offset);
    gl.uniform1f(gl.getUniformLocation(p, 'uTextureScale'), texture.scale);
    gl.uniform1f(gl.getUniformLocation(p, 'uMapSize'), m.size);
    gl.uniform1f(gl.getUniformLocation(p, 'uSnow'), snow);
    gl.uniform1f(gl.getUniformLocation(p, 'uDusk'), dusk);
    gl.uniform1f(gl.getUniformLocation(p, 'uDeck'), fogDistance ? 0 : deck);
    gl.uniform1f(gl.getUniformLocation(p, 'uMist'), fogDistance ? 0 : mist);
    gl.uniform1f(gl.getUniformLocation(p, 'uGust'), gust);
    gl.uniform1f(gl.getUniformLocation(p, 'uFlash'), strike.flash);
    gl.uniform1i(gl.getUniformLocation(p, 'uAlbedo'), 0);
    gl.uniform1i(gl.getUniformLocation(p, 'uNormalMap'), 1);
    gl.uniform1i(gl.getUniformLocation(p, 'uRelief'), 2);
    gl.uniform1i(gl.getUniformLocation(p, 'uReliefSlope'), 3);
    gl.uniform1f(gl.getUniformLocation(p, 'uReliefNodes'), this.relief?.n || 1);
    const aPos = gl.getAttribLocation(p, 'aPos'), aNor = gl.getAttribLocation(p, 'aNormal');
    const uProj = gl.getUniformLocation(p, 'uProj');
    // Two depth ranges, far first. A single 0.5 m - 16 km frustum needs a
    // 24-bit depth buffer; some mobile GPUs give 16 bits, where the error at
    // 1 km reaches ~30 m and distant ground bleeds through nearer hills (a
    // wrong skyline). Splitting keeps the error below ~1 m even with 16 bits.
    // Anything drawn in the near pass is closer than everything left from the
    // far pass on the same pixel, so clearing depth in between is exact.
    // Terrain writes stencil 1 in both passes; plants draw only over it, so the
    // skyline stays the exact terrain silhouette the quiz and its explanation use.
    gl.stencilMask(0xff);
    gl.clearStencil(0);
    gl.clear(gl.STENCIL_BUFFER_BIT);
    for (const [near, far] of RANGES) {
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.STENCIL_TEST);
      gl.stencilFunc(gl.ALWAYS, 1, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
      const projection = perspective(vfov, aspect, near, far);
      gl.useProgram(p);
      // Plants and friend sprites bind textures too: restore all material units in BOTH passes.
      const surface = this.webgl2 ? this.surfaceTextures?.arrays : this.surfaceTextures?.textures;
      [surface?.albedo, surface?.normal].forEach((texture, unit) => { gl.activeTexture(gl.TEXTURE0 + unit);
        if (this.webgl2) gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture || this.arrayPlaceholder);
        else gl.bindTexture(gl.TEXTURE_2D, texture || this.placeholder); });
      [this.reliefTextures?.light, this.reliefTextures?.slope].forEach((texture, i) => {
        gl.activeTexture(gl.TEXTURE2 + i); gl.bindTexture(gl.TEXTURE_2D, texture || this.placeholder); });
      gl.uniformMatrix4fv(uProj, false, projection);
      for (const mesh of this.meshes) {
        gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vbo);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.ibo);
        gl.enableVertexAttribArray(aPos);
        gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 24, 0);
        gl.enableVertexAttribArray(aNor);
        gl.vertexAttribPointer(aNor, 3, gl.FLOAT, false, 24, 12);
        gl.drawElements(gl.TRIANGLES, mesh.count, mesh.type, 0);
      }
      gl.disableVertexAttribArray(aPos);
      gl.disableVertexAttribArray(aNor);
      gl.stencilFunc(gl.EQUAL, 1, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
      this.drawNature(projection, view, eye, sun, horizon, fogDensity, environment, fogDistance ? { ...weather, whiteout: true } : weather, environmentTime, gust, strike.flash);
      gl.disable(gl.STENCIL_TEST);
      this.drawPerson(projection, view, eye, sun, horizon, fogDensity, camera);
    }
    this.drawWeather(weather, camera, environmentTime, gust);
    // Sniper mode: the shooter's own rifle, nearest of all, over the weather.
    if (rifle && rifle.raise < 1) { this.rifleViewmodel ||= new RifleViewModel(gl); this.rifleViewmodel.render(W, H, rifle, horizon); }
    if (watch && this.watchViewmodel) this.watchViewmodel.render(W, H, watch);
    if (this.viewmodelEnabled) this.viewmodel.render(W, H, time, motion);
  }
}
