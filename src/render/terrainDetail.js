import { SLOPE_RANGE } from './reliefLight.js';

const images = new Map();
function loadImage(file) {
  const url = new URL(`../assets/environment/${file}`, import.meta.url).href;
  if (!images.has(url)) images.set(url, new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => { images.delete(url); reject(new Error(`Could not load environment texture: ${file}`)); };
    image.src = url;
  }));
  return images.get(url);
}

/** Lazily loaded, local assets. Each GL context owns its textures; decoded images are shared. */
export class EnvironmentTextures {
  /** arrays: also unpack each 2x2 material atlas into a texture array (WebGL2). premultiply: alpha is opacity, keep hidden colours out of the mips. */
  constructor(gl, files, onReady = () => {}, { arrays = false, premultiply = false } = {}) {
    this.gl = gl; this.loaded = false; this.disposed = false; this.textures = {}; this.arrays = {};
    for (const key of Object.keys(files)) {
      const texture = gl.createTexture(); this.textures[key] = texture;
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texture);
      const pixel = key === 'normal' ? [128, 128, 255, 255] : [100, 110, 80, 255];
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(pixel));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    this.ready = Promise.all(Object.entries(files).map(async ([key, file]) => {
      const image = await loadImage(file);
      if (this.disposed) return;
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.textures[key]);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      // Alpha stores roughness/AO, not opacity, in the surface atlases.
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiply);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.generateMipmap(gl.TEXTURE_2D);
      const ext = gl.getExtension('EXT_texture_filter_anisotropic');
      if (ext) gl.texParameterf(gl.TEXTURE_2D, ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
      if (arrays) this.arrays[key] = materialArray(gl, this.textures[key], image.width, ext);
    })).then(() => { if (!this.disposed) { this.loaded = true; onReady(); } });
    // Live play can keep the standard material on a failed asset load. Exports await
    // the original promise and report the failure instead of saving a partial frame.
    this.ready.catch(error => { this.error = error; });
  }
  dispose() {
    this.disposed = true;
    for (const texture of [...Object.values(this.textures), ...Object.values(this.arrays)]) this.gl.deleteTexture(texture);
  }
}

/**
 * One layer per material, each with its own wrapped mip chain. In the atlas the eight-pixel gutters only
 * protect mips 0-3; beyond that every tile border mixed in its neighbours and drew thin broken lines
 * across distant slopes. Copied on the GPU, because a 2D canvas would premultiply roughness/AO away.
 */
function materialArray(gl, atlas, size, anisotropy) {
  const cell = size / 2, gutter = cell / 128, inner = cell - 2 * gutter, texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, Math.floor(Math.log2(inner)) + 1, gl.RGBA8, inner, inner, 4);
  const buffer = gl.createFramebuffer(), bound = gl.getParameter(gl.FRAMEBUFFER_BINDING);
  gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, atlas, 0);
  for (let layer = 0; layer < 4; layer++)
    gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, (layer % 2) * cell + gutter, (layer >> 1) * cell + gutter, inner, inner);
  gl.bindFramebuffer(gl.FRAMEBUFFER, bound); gl.deleteFramebuffer(buffer);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
  if (anisotropy) gl.texParameterf(gl.TEXTURE_2D_ARRAY, anisotropy.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(anisotropy.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
  gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  return texture;
}

// Four scanned materials: texture-array layers in WebGL2, a 2x2 atlas with
// eight-pixel wrap gutters in WebGL1. World-space projection avoids stretched
// textures on cliffs. Slot (x, y) is layer x + 2y: grass, boulder, stony soil,
// and rocky ground, whose scan really covers 90 m.
export const TERRAIN_MATERIAL_GLSL = `
#ifndef MATERIAL_SAMPLER
#define MATERIAL_SAMPLER sampler2D
#endif
uniform MATERIAL_SAMPLER uAlbedo, uNormalMap;
uniform sampler2D uRelief, uReliefSlope;
uniform float uMapSize, uReliefNodes;
uniform vec3 uGrassLow, uGrassHigh, uDry, uRock;
uniform vec4 uTextureMix;
uniform vec2 uTextureOffset;
uniform float uTextureScale;
const vec2 GRASS = vec2(0.0), BOULDER = vec2(1.0, 0.0), SOIL = vec2(0.0, 1.0), ROCKY = vec2(1.0);
float luma(vec3 color) { return dot(color, vec3(.2126, .7152, .0722)); }
vec3 textureTint(vec3 color, vec3 tint) {
  float detail = .55 + 1.4 * luma(color);
  return mix(color, tint * detail, uTextureMix.w);
}
vec3 materialDX, materialDY;
vec4 sampleMaterial(MATERIAL_SAMPLER atlas, vec2 uv, vec2 slot, vec2 dx, vec2 dy) {
#ifdef MATERIAL_ARRAY
  return textureGrad(atlas, vec3(uv, slot.x + 2.0 * slot.y), dx, dy);
#else
#ifdef MATERIAL_GRADIENTS
  // Derivatives must be computed BEFORE fract: otherwise tile boundaries select
  // the coarsest mip and mix unrelated atlas cells into a visible square grid.
  dx *= .4921875; dy *= .4921875;
  float footprint = max(length(dx), length(dy));
  float cap = min(1.0, .03 / max(.000001, footprint));
  dx *= cap; dy *= cap;
  return MATERIAL_GRAD(atlas, slot * .5 + .00390625 + fract(uv) * .4921875, dx, dy);
#else
  return texture2D(atlas, slot * .5 + .00390625 + fract(uv) * .4921875, -2.0);
#endif
#endif
}
vec4 surfaceColorXZ(vec3 p, float scale, vec2 slot) { return sampleMaterial(uAlbedo, p.xz / scale, slot, materialDX.xz / scale, materialDY.xz / scale); }
vec4 surfaceColorXY(vec3 p, float scale, vec2 slot) { return sampleMaterial(uAlbedo, p.xy / scale, slot, materialDX.xy / scale, materialDY.xy / scale); }
vec4 surfaceColorZY(vec3 p, float scale, vec2 slot) { return sampleMaterial(uAlbedo, p.zy / scale, slot, materialDX.zy / scale, materialDY.zy / scale); }
vec4 surfaceNormalXZ(vec3 p, float scale, vec2 slot) { return sampleMaterial(uNormalMap, p.xz / scale, slot, materialDX.xz / scale, materialDY.xz / scale); }
vec4 surfaceNormalXY(vec3 p, float scale, vec2 slot) { return sampleMaterial(uNormalMap, p.xy / scale, slot, materialDX.xy / scale, materialDY.xy / scale); }
// The same plane with its axes swapped: a turned copy that hides the repeat.
vec4 surfaceColorZX(vec3 p, float scale, vec2 slot) { return sampleMaterial(uAlbedo, p.zx / scale, slot, materialDX.zx / scale, materialDY.zx / scale); }
vec4 surfaceNormalZX(vec3 p, float scale, vec2 slot) { return sampleMaterial(uNormalMap, p.zx / scale, slot, materialDX.zx / scale, materialDY.zx / scale); }
vec4 surfaceNormalZY(vec3 p, float scale, vec2 slot) { return sampleMaterial(uNormalMap, p.zy / scale, slot, materialDX.zy / scale, materialDY.zy / scale); }

// Light baked from the elevation grid (reliefLight.js); neutral beyond the map edge.
struct Relief { float sun; float open; float form; float flow; vec2 slope; };
Relief terrainRelief(vec3 p) {
  vec2 ground = vec2(p.x, -p.z);
  vec2 border = min(ground, vec2(uMapSize) - ground);
  float inside = smoothstep(0.0, 40.0, min(border.x, border.y));
  vec2 uv = (clamp(ground / uMapSize, 0.0, 1.0) * (uReliefNodes - 1.0) + .5) / uReliefNodes;
  vec4 light = mix(vec4(1.0, 1.0, .5, 0.0), texture2D(uRelief, uv), inside);
  vec2 slope = (texture2D(uReliefSlope, uv).rg - .5) * ${(2 * SLOPE_RANGE).toFixed(2)} * inside;
  return Relief(light.r, light.g, light.b * 2.0 - 1.0, light.a, slope);
}

// How much of a pattern this wide (metres) the pixel can still show: fades out before it could flicker.
float resolved(float size, float distance) {
#ifdef MATERIAL_GRADIENTS
  return 1.0 - smoothstep(.3, .8, max(length(materialDX.xz), length(materialDY.xz)) / size);
#else
  return 1.0 - smoothstep(35.0, 160.0, distance / size);
#endif
}

// Broken rock: the plane splits into angular blocks, each with its own tilt (xy) and shade (z), -.5 .. .5,
// and a joint between them (w: 1 on the line). soft: width of the blended edge between two blocks, so edges
// stay about a pixel wide at any distance.
vec4 facet(vec2 p, float soft) {
  vec2 cell = floor(p), f = p - cell, first = cell, second = cell;
  float near = 9.0, next = 9.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 g = vec2(float(x), float(y)), id = cell + g;
    vec2 r = g + vec2(hash(id), hash(id + 57.3)) - f;
    float d = dot(r, r);
    if (d < near) { next = near; second = first; near = d; first = id; }
    else if (d < next) { next = d; second = id; }
  }
  vec3 a = vec3(hash(first + 11.7), hash(first + 23.1), hash(first + 5.9));
  vec3 b = vec3(hash(second + 11.7), hash(second + 23.1), hash(second + 5.9));
  float edge = sqrt(next) - sqrt(near);
  return vec4(mix(b, a, .5 + .5 * smoothstep(0.0, soft, edge)) - .5, 1.0 - smoothstep(0.0, .10 + soft, edge));
}

struct SurfaceMaterial { vec3 color; vec3 normal; float roughness; float ao; };
SurfaceMaterial surfaceMaterial(vec3 p, vec3 n, float distance, float h, Relief relief) {
  // Materials use fixed world scales: moving/zooming never slides their UVs.
  p = p / uTextureScale + vec3(uTextureOffset.x, 0.0, uTextureOffset.y);
  vec3 detailPos = p + vec3(vnoise(p.xz / 37.0), vnoise(p.xy / 43.0), vnoise(p.zy / 39.0)) * 8.0;
#ifdef MATERIAL_GRADIENTS
  // Compute once in uniform control flow, before slope/distance material branches.
  materialDX = dFdx(detailPos); materialDY = dFdy(detailPos);
#else
  materialDX = vec3(0.0); materialDY = vec3(0.0);
#endif
  float patchNoise = vnoise(p.xz / 38.0), broad = vnoise(p.xz / 155.0);
  float crest = max(relief.form, 0.0), hollow = max(-relief.form, 0.0);
  float far = smoothstep(60.0, 700.0, distance);
  // The 90 m scan carries the ground between 100 m and the horizon: its stones are real size at any distance.
  // Two turned copies, swapped by broad noise, hide the repeat on long slopes.
  float turn = smoothstep(.35, .65, vnoise(p.xz / 71.0 + 9.0));
  vec4 rocky = mix(surfaceColorXZ(detailPos, 95.0, ROCKY), surfaceColorZX(detailPos + 31.0, 83.0, ROCKY), turn);
  // Ground cover in patches of 60 m, 20 m and 7 m; the finest fades out before it could flicker.
  vec2 turned = mat2(.80, .60, -.60, .80) * p.xz; // off the world axes, so no octave shows its lattice
  float mid = vnoise(turned / 20.0 + 3.7), fine = mix(.5, vnoise(turned.yx / 7.0), resolved(7.0, distance));
  float cover = vnoise(p.xz / 61.0) * .45 + mid * .35 + fine * .2;

  // Thin, dry soil on crests; hollows keep their water and stay green.
  float bare = uTextureMix.x + (1.0 - uTextureMix.x) * smoothstep(.55, .85, patchNoise + .2 * crest - .3 * hollow) * (.16 + .28 * smoothstep(.35, .8, h) + .15 * crest);
  // Rock breaks through where the slope is steep: scattered outcrops first, closed rock last. Flat ground only
  // carries the style's own share of stones.
  float steep = smoothstep(.03, .17, 1.0 - n.y + relief.form * .012) * uTextureMix.z + smoothstep(.65, .96, h) * .12;
  float breakup = mid * .5 + fine * .3 + patchNoise * .2;
  float outcrop = smoothstep(breakup - .24, breakup + .24, steep * 1.15 - .12);
  float rock = clamp(uTextureMix.y + (1.0 - uTextureMix.y) * outcrop * .92 - .5 * relief.flow, 0.0, .98);

  vec4 grass = surfaceColorXZ(detailPos, 2.5, GRASS);
  if (bare > .005) grass = mix(grass, surfaceColorXZ(detailPos, 3.2, SOIL), bare);
  vec3 vegetation = mix(grass.rgb, rocky.rgb, .25 + .3 * far);
  vec3 groundTint = mix(uGrassLow, uGrassHigh, smoothstep(.1, .8, h + (broad - .5) * .3 + (cover - .5) * .9 + relief.form * .14));
  vegetation = textureTint(vegetation, mix(groundTint, uDry, bare));
  vegetation *= (.88 + .24 * broad) * (.80 + .40 * cover);
  vegetation = mix(vegetation, vegetation * vec3(.70, .86, .68), relief.flow * .9);

  float strength = .48 * (1.0 - smoothstep(80.0, 450.0, distance));
  vec4 rockyN = turn < .5 ? surfaceNormalXZ(detailPos, 95.0, ROCKY) : surfaceNormalZX(detailPos + 31.0, 83.0, ROCKY);
  vec2 bump = (turn < .5 ? rockyN.rg * 2.0 - 1.0 : rockyN.gr * 2.0 - 1.0) * (.25 + .25 * far + .5 * rock) * abs(turn * 2.0 - 1.0);
  vec3 groundN = n;
  float groundAO = rockyN.a;
  if (strength > .001) {
    vec4 gn = surfaceNormalXZ(detailPos, 2.5, GRASS);
    if (bare > .005) gn = mix(gn, surfaceNormalXZ(detailPos, 3.2, SOIL), bare);
    groundN = normalize(n + vec3(gn.r * 2.0 - 1.0, 0.0, gn.g * 2.0 - 1.0) * .38);
    groundAO *= gn.a;
  }
  vec4 stone = grass;
  vec2 crag = vec2(0.0);
  vec3 rockN = n;
  float rockAO = rockyN.a;
  if (rock > .005) {
    float distant = smoothstep(45.0, 400.0, distance);
    vec4 closeStone = vec4(0.0), broadStone = vec4(0.0);
    if (distant < .999) {
      vec3 weights = pow(abs(n), vec3(4.0)); weights /= weights.x + weights.y + weights.z;
      closeStone = surfaceColorZY(detailPos, 3.0, BOULDER) * weights.x
        + surfaceColorXZ(detailPos, 3.0, BOULDER) * weights.y + surfaceColorXY(detailPos, 3.0, BOULDER) * weights.z;
      if (strength > .001) {
        vec4 nx = surfaceNormalZY(detailPos, 3.0, BOULDER), ny = surfaceNormalXZ(detailPos, 3.0, BOULDER), nz = surfaceNormalXY(detailPos, 3.0, BOULDER);
        vec3 dx = nx.xyz * 2.0 - 1.0, dy = ny.xyz * 2.0 - 1.0, dz = nz.xyz * 2.0 - 1.0;
        rockN = normalize(vec3(dx.z * sign(n.x), dx.y, dx.x) * weights.x
                        + vec3(dy.x, dy.z, dy.y) * weights.y + vec3(dz.x, dz.y, dz.z * sign(n.z)) * weights.z);
        rockAO *= nx.a * weights.x + ny.a * weights.y + nz.a * weights.z;
      }
    }
    // Far rock takes the scan's mean colour and breaks into blocks of 8 m and 3 m that never repeat: tiles of a
    // 2 m boulder read as woven cloth on a whole hillside, and one 80 m copy as white blotches the size of a house.
    broadStone = vec4(.66, .61, .56, .85);
    stone = mix(closeStone, broadStone, distant);
    float grain = luma(stone.rgb);
    if (distant > .001) {
      // Two warps bend the straight block edges. Slopes are seen at a flat angle, so the pixel is long and thin:
      // its mean width decides what still shows, its long side only how soft an edge gets.
      vec2 warped = turned + (vec2(fine, mid) - .5) * 6.0 + (vec2(vnoise(turned / 2.3), vnoise(turned.yx / 2.3 + 5.0)) - .5) * 1.6;
      float dx = length(materialDX.xz), dy = length(materialDY.xz), pixel = sqrt(dx * dy);
      float big = 1.0 - smoothstep(.3, .8, pixel / 8.5), small = 1.0 - smoothstep(.3, .8, pixel / 3.2);
      vec4 block = facet(warped / 8.5, clamp(pixel / 8.5, .06, .5)) * big;
      if (small > .01) block = block * .75 + facet(warped.yx / 3.2 + 7.0, clamp(pixel / 3.2, .10, .5)) * .65 * small;
      crag = block.xy * distant;
      grain += distant * (block.z * .20 - block.w * .13 + (mid - .5) * .14 + (luma(rocky.rgb) - .27) * .9);
      rock = clamp(rock + block.z * distant * 2.6 * rock * (1.0 - rock), 0.0, .98); // the grass line follows the blocks
    }
    grain = max(.12, grain);
    stone.rgb = mix(stone.rgb * (.30 + .85 * grain), uRock * (.42 + 1.05 * grain), max(.4, uTextureMix.w)) * (.86 + .34 * cover);
  }
  SurfaceMaterial m;
  m.color = pow(mix(vegetation, stone.rgb * (.9 + .2 * broad), rock), vec3(2.2));
  m.normal = normalize(mix(n, normalize(mix(groundN, rockN, rock)), strength) + vec3(bump.x, 0.0, bump.y) + vec3(crag.x, 0.0, crag.y) * .8 * rock);
  m.roughness = mix(grass.a, stone.a, rock);
  m.ao = mix(groundAO, rockAO, rock);
  return m;
}
`;
