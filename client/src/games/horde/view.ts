// Pale Horde's renderer: plain WebGL2, no libraries.
//
// The look: a field at dusk. A painted sky with paper-cut mountain layers,
// thick mauve fog the horde walks out of, toon-banded light and film grain
// on top. Glowing eyes read through
// the fog long before the bodies do.
//
// Passes: sky → ground → static scenery (one merged mesh) → instanced boxes
// (zombies, survivors, the gun in your hands) → ground decals → particles and
// beams → post (grade, grain) → a 2D canvas for names and the HUD marks.

import {
  apply, clone, identity, invert, mul, perspective, program, rgb, rotateX, rotateY, rotateZ, scale, translate,
  type Mat4, type Program, type Vec3,
} from "../arcana3d/gl";
import {
  BASE, BOUND_R, CAMP_R, DITCH, EYE, FOG, GATES, Kind, LANTERNS, MAP, NEST, POWERS, ROAD_W, RUINS, STAKES, STATIONS, STEP_H, Station,
  GAS_R, GEAR, Gear, ROLES, TOWER, Up, WALL_R, WEAPONS, ZKind, ZOMBIES, gateBuilt, zombieLook, type ZombieLook, mulberry32, roadX, sentryPos, stationPoint, type Gate, type Prop, type StationDef, type Weapon,
} from "./data";
import type { Game, Survivor, ZView } from "./game";
import { PFlag, Phase } from "./wire";

/** Height of the clock faces on the wave clock's tower. */
export const CLOCK_Y = 3.4;

export const FOV = 1.2;
const NEAR = 0.05;
const FAR = 700;
const MAX_INST = 3000;
const INST_FLOATS = 20;
const MAX_PART = 4000;
const MAX_BEAMS = 256;
const MAX_DECALS = 400;
const MAX_LIGHTS = 12;

// ---- shaders ---------------------------------------------------------------------

const COMMON = /* glsl */ `
precision highp float;
uniform vec3 uCam;
uniform vec3 uSun;
uniform vec3 uLightDir;
uniform float uFog;
uniform float uTime;
/** How far into the wave's dusk the sky has sunk, 0..1. */
uniform float uDusk;
uniform vec4 uL[${MAX_LIGHTS}];
uniform vec3 uLC[${MAX_LIGHTS}];
uniform int uNL;
const vec3 FOG_A = vec3(0.66, 0.50, 0.56);
const vec3 FOG_B = vec3(0.96, 0.66, 0.50);
vec3 fogCol(vec3 d) {
  vec2 a = normalize(d.xz + 1e-5);
  vec2 b = normalize(uSun.xz);
  float s = max(dot(a, b), 0.0);
  return mix(mix(FOG_A, FOG_B, pow(s, 3.0) * 0.85), vec3(0.52, 0.36, 0.46), uDusk * 0.3);
}
float fogF(vec3 p) {
  float d = length(p - uCam);
  return 1.0 - exp(-pow(d * uFog, 1.6));
}
vec3 applyFog(vec3 c, vec3 p, float keep) {
  vec3 v = p - uCam;
  return mix(c, fogCol(v), fogF(p) * (1.0 - keep));
}
vec3 points(vec3 p, vec3 n) {
  vec3 acc = vec3(0.0);
  for (int i = 0; i < ${MAX_LIGHTS}; i++) {
    if (i >= uNL) break;
    vec3 L = uL[i].xyz - p;
    float d = length(L);
    float a = max(0.0, 1.0 - d / uL[i].w);
    acc += uLC[i] * a * a * (0.3 + 0.7 * max(dot(n, L / max(d, 1e-3)), 0.0));
  }
  return acc;
}
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) { s += a * noise(p); p *= 2.03; a *= 0.5; }
  return s;
}
`;

const LIT_VS = /* glsl */ `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNor;
layout(location=2) in vec4 aM0;
layout(location=3) in vec4 aM1;
layout(location=4) in vec4 aM2;
layout(location=5) in vec4 aM3;
layout(location=6) in vec4 aTint;
layout(location=7) in vec4 aCol;
uniform mat4 uVP;
out vec3 vW;
out vec3 vN;
out vec3 vC;
out float vE;
void main() {
  mat4 m = mat4(aM0, aM1, aM2, aM3);
  vec4 w = m * vec4(aPos, 1.0);
  vW = w.xyz;
  vN = mat3(m) * aNor;
  vC = aCol.rgb * aTint.rgb;
  vE = max(aCol.a, aTint.a);
  gl_Position = uVP * w;
}`;

const LIT_FS = /* glsl */ `#version 300 es
${COMMON}
in vec3 vW;
in vec3 vN;
in vec3 vC;
in float vE;
out vec4 o;
void main() {
  vec3 n = normalize(vN);
  float d = dot(n, uLightDir);
  float band = smoothstep(-0.02, 0.05, d) * 0.55 + smoothstep(0.5, 0.56, d) * 0.45;
  vec3 sky = mix(vec3(0.22, 0.2, 0.34), vec3(0.6, 0.5, 0.6), n.y * 0.5 + 0.5);
  vec3 c = vC * (sky * 0.8 + vec3(1.2, 0.86, 0.62) * band * 0.85) + vC * points(vW, n);
  vec3 v = normalize(uCam - vW);
  float rim = pow(1.0 - max(dot(n, v), 0.0), 3.0);
  c += rim * fogCol(-v) * 0.3;
  c = mix(c, vC * 1.7, vE);
  o = vec4(applyFog(c, vW, vE * 0.8), 1.0);
}`;

const GROUND_VS = /* glsl */ `#version 300 es
layout(location=0) in vec2 aPos;
uniform mat4 uVP;
out vec3 vW;
void main() {
  vW = vec3(aPos.x, 0.0, aPos.y);
  gl_Position = uVP * vec4(vW, 1.0);
}`;

const GROUND_FS = /* glsl */ `#version 300 es
${COMMON}
in vec3 vW;
out vec4 o;
void main() {
  vec2 p = vW.xz;
  float n1 = fbm(p * 0.035);
  float n2 = fbm(p * 0.13 + 7.0);
  vec3 g = mix(vec3(0.26, 0.3, 0.22), vec3(0.42, 0.42, 0.27), n1);
  g = mix(g, vec3(0.6, 0.5, 0.33), smoothstep(0.56, 0.74, n2) * 0.75);
  // Brush strokes: noise stretched along one direction.
  float st = noise(vec2(p.x * 0.9 + p.y * 0.35, (p.y * 0.9 - p.x * 0.35) * 2.6));
  float st2 = noise(p * 2.2 + 13.0);
  g *= 0.9 + 0.14 * st + 0.08 * st2;
  float r = length(p);
  float camp = 1.0 - smoothstep(${(CAMP_R + 3).toFixed(1)}, ${(CAMP_R + 7).toFixed(1)}, r + (n2 - 0.5) * 5.0);
  g = mix(g, vec3(0.4, 0.33, 0.27) * (0.9 + 0.2 * st), camp);
  float ring = 1.0 - smoothstep(0.0, 1.5, abs(r - ${(BOUND_R + 2).toFixed(1)} + (n1 - 0.5) * 2.5));
  g = mix(g, vec3(0.34, 0.29, 0.27), ring * 0.55);
  // The old road south out of the camp, with two wheel ruts.
  float rd = abs(p.x - 3.5 * sin(p.y * 0.035));
  float road = (1.0 - smoothstep(${(ROAD_W - 0.5).toFixed(1)}, ${(ROAD_W + 0.4).toFixed(1)}, rd + (n2 - 0.5) * 0.8)) * smoothstep(${(CAMP_R - 2).toFixed(1)}, ${(CAMP_R + 1).toFixed(1)}, p.y);
  float ruts = 1.0 - smoothstep(0.1, 0.3, abs(rd - 0.8));
  g = mix(g, vec3(0.47, 0.4, 0.32) * (0.92 + 0.12 * st) * (1.0 - 0.18 * ruts), road * 0.85);
  // The ditch: dark mud with a glint of standing water down the middle.
  float dz = abs(p.y - ${DITCH.z.toFixed(1)} + (n1 - 0.5) * 0.6);
  float inDitch = smoothstep(${(DITCH.x0 - 1).toFixed(1)}, ${DITCH.x0.toFixed(1)}, p.x) * (1.0 - smoothstep(${DITCH.x1.toFixed(1)}, ${(DITCH.x1 + 1).toFixed(1)}, p.x));
  float ditch = (1.0 - smoothstep(1.0, 1.8, dz)) * inDitch;
  g = mix(g, vec3(0.2, 0.17, 0.15), ditch * 0.85);
  g = mix(g, vec3(0.55, 0.48, 0.6), (1.0 - smoothstep(0.15, 0.45, dz)) * inDitch * 0.6 * (0.7 + 0.3 * st2));
  // Out on the field: pale patches of bare, dry earth, and puddles ringed with mud that catch the sky.
  float open = 1.0 - camp;
  float n3 = noise(p * 0.11 + 31.0) * 0.7 + noise(p * 0.37 + 5.0) * 0.3;
  g = mix(g, vec3(0.52, 0.44, 0.32) * (0.88 + 0.16 * st2), smoothstep(0.68, 0.75, n3) * open * 0.65);
  float n4 = noise(p * 0.07 + 91.0) * 0.75 + noise(p * 0.45 + 3.0) * 0.25;
  float wet = smoothstep(0.81, 0.83, n4) * open;
  g = mix(g, vec3(0.21, 0.17, 0.15), smoothstep(0.765, 0.81, n4) * open * 0.75);
  float d = max(uLightDir.y, 0.0);
  vec3 c = g * (vec3(0.42, 0.38, 0.52) + vec3(1.15, 0.82, 0.6) * d * 0.95) + g * points(vW, vec3(0.0, 1.0, 0.0)) * 1.3;
  if (wet > 0.0) {
    float fres = pow(1.0 - max(normalize(uCam - vW).y, 0.0), 3.0);
    vec3 sky = mix(vec3(0.15, 0.13, 0.19), vec3(0.64, 0.53, 0.66), 0.3 + 0.7 * fres);
    c = mix(c, sky * (0.92 + 0.12 * st2), wet * 0.92);
  }
  o = vec4(applyFog(c, vW, 0.0), 1.0);
}`;

const SKY_VS = /* glsl */ `#version 300 es
out vec2 vP;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0;
  vP = p;
  gl_Position = vec4(p, 0.9999, 1.0);
}`;

const SKY_FS = /* glsl */ `#version 300 es
${COMMON}
uniform mat4 uInv;
/** The sky's own clock: it runs only while a wave is on (see View.skyT). */
uniform float uSky;
in vec2 vP;
out vec4 o;
float ridge(float az, float freq, float seed) {
  vec2 q = vec2(cos(az), sin(az)) * freq + seed;
  return fbm(q) + 0.35 * noise(q * 4.0);
}
void main() {
  vec4 a = uInv * vec4(vP, 1.0, 1.0);
  vec3 d = normalize(a.xyz / a.w - uCam);
  float e = d.y;
  vec3 fc = fogCol(d);
  vec3 c = mix(fc, vec3(0.43, 0.33, 0.5), smoothstep(0.0, 0.3, e));
  c = mix(c, vec3(0.1, 0.11, 0.23), smoothstep(0.22, 0.9, e));
  // As a wave wears on, the upper sky deepens toward night.
  c = mix(c, c * vec3(0.72, 0.66, 0.92), uDusk * smoothstep(0.04, 0.5, e));
  float sd = max(dot(d, uSun), 0.0);
  c += vec3(1.0, 0.6, 0.36) * pow(sd, 9.0) * (0.45 + 0.25 * uDusk) + vec3(1.0, 0.82, 0.6) * pow(sd, 80.0) * 0.55;
  // Streaks of cloud lit pink toward the sun.
  float az = atan(d.z, d.x);
  float cl = fbm(vec2(cos(az), sin(az)) * 3.0 + vec2(e * 22.0, uSky * 0.003));
  float band = smoothstep(0.06, 0.14, e) * (1.0 - smoothstep(0.24, 0.42, e));
  vec3 cloudC = mix(vec3(0.5, 0.36, 0.5), vec3(1.0, 0.72, 0.58), pow(sd, 2.5));
  c = mix(c, cloudC, smoothstep(0.55, 0.7, cl) * band * 0.7);
  // The sun disc sits above the far ridges.
  c = mix(c, vec3(1.0, 0.92, 0.76), smoothstep(0.99955, 0.9998, sd));
  // Stars in the deepening blue.
  vec3 sp = floor(d * 260.0);
  float h = hash(sp.xy + sp.z * 17.0);
  c += vec3(0.9, 0.9, 1.0) * step(0.9972, h) * smoothstep(0.3 - 0.12 * uDusk, 0.75, e) * (0.6 + 0.4 * sin(uSky * 0.002 + h * 90.0)) * (1.0 + 0.5 * uDusk);
  // Three paper-cut mountain layers, far to near, each misty at its foot.
  float h0 = 0.075 + 0.07 * ridge(az, 1.6, 3.0);
  float h1 = 0.045 + 0.055 * ridge(az, 2.6, 11.0);
  float h2 = 0.015 + 0.04 * ridge(az, 4.5, 23.0);
  vec3 l0 = mix(fc, vec3(0.58, 0.42, 0.56), 0.42);
  vec3 l1 = mix(fc, vec3(0.38, 0.29, 0.44), 0.62);
  vec3 l2 = mix(fc, vec3(0.2, 0.17, 0.27), 0.8);
  if (e < h0) c = mix(l0, fc, (1.0 - smoothstep(0.0, h0, e)) * 0.5);
  if (e < h1) c = mix(l1, fc, (1.0 - smoothstep(0.0, h1, e)) * 0.6);
  if (e < h2) c = mix(l2, fc, (1.0 - smoothstep(0.0, h2, e)) * 0.7);
  if (e < 0.0) c = fc;
  o = vec4(c, 1.0);
}`;

const PART_VS = /* glsl */ `#version 300 es
layout(location=0) in vec2 aQ;
layout(location=1) in vec4 aP;
layout(location=2) in vec4 aC;
layout(location=3) in vec2 aK;
uniform mat4 uVP;
uniform vec3 uRight;
uniform vec3 uUp;
out vec2 vQ;
out vec4 vC;
out float vK;
out float vS;
out vec3 vW;
void main() {
  vec2 q = aQ;
  if (aK.x > 0.5 && aK.x < 1.5) q *= vec2(1.0, 0.5);
  if (aK.x > 2.5) q *= vec2(1.0, 0.4);
  float c = cos(aK.y), s = sin(aK.y);
  vec2 r = vec2(q.x * c - q.y * s, q.x * s + q.y * c);
  vec3 p = aP.xyz + (uRight * r.x + uUp * r.y) * aP.w;
  vQ = aQ;
  vC = aC;
  vK = aK.x;
  vS = aK.y;
  vW = p;
  gl_Position = uVP * vec4(p, 1.0);
}`;

const PART_FS = /* glsl */ `#version 300 es
${COMMON}
uniform float uAdd;
in vec2 vQ;
in vec4 vC;
in float vK;
in float vS;
in vec3 vW;
out vec4 o;
void main() {
  float d = length(vQ);
  float a;
  if (vK < 0.5) a = pow(max(0.0, 1.0 - d), 1.6);
  else if (vK < 1.5 || vK > 2.5) a = 1.0 - smoothstep(0.85, 1.0, max(abs(vQ.x), abs(vQ.y)));
  else a = step(d, 0.62 + 0.38 * noise(vQ * 2.5 + vS * 7.0));
  if (a < 0.01) discard;
  float f = fogF(vW);
  if (uAdd > 0.5) o = vec4(vC.rgb * a * vC.a * (1.0 - f * 0.55), 1.0);
  else o = vec4(mix(vC.rgb, fogCol(vW - uCam), f), a * vC.a);
}`;

const BEAM_VS = /* glsl */ `#version 300 es
layout(location=0) in vec2 aQ;
layout(location=1) in vec4 aA;
layout(location=2) in vec4 aB;
layout(location=3) in vec3 aC;
uniform mat4 uVP;
uniform vec3 uCam;
out float vSide;
out float vT;
out vec3 vCol;
out float vA;
out vec3 vW;
void main() {
  vec3 p = mix(aA.xyz, aB.xyz, aQ.x);
  vec3 axis = aB.xyz - aA.xyz;
  vec3 side = normalize(cross(axis, uCam - p) + 1e-6);
  p += side * aA.w * aQ.y;
  vSide = aQ.y;
  vT = aQ.x;
  vCol = aC;
  vA = aB.w;
  vW = p;
  gl_Position = uVP * vec4(p, 1.0);
}`;

const BEAM_FS = /* glsl */ `#version 300 es
${COMMON}
in float vSide;
in float vT;
in vec3 vCol;
in float vA;
in vec3 vW;
out vec4 o;
void main() {
  float k = 1.0 - abs(vSide);
  k = k * k;
  float tail = mix(0.25, 1.0, vT);
  o = vec4(vCol * (k * 1.4) * vA * tail * (1.0 - fogF(vW) * 0.5), 1.0);
}`;

const DECAL_VS = /* glsl */ `#version 300 es
layout(location=0) in vec2 aQ;
layout(location=1) in vec4 aD;
layout(location=2) in vec4 aC;
layout(location=3) in float aK;
uniform mat4 uVP;
out vec2 vQ;
out vec4 vC;
out float vK;
out float vS;
out vec3 vW;
void main() {
  float c = cos(aD.w), s = sin(aD.w);
  vec2 r = vec2(aQ.x * c - aQ.y * s, aQ.x * s + aQ.y * c) * aD.z;
  vW = vec3(aD.x + r.x, 0.02 + aK * 0.004, aD.y + r.y);
  vQ = aQ;
  vC = aC;
  vK = aK;
  vS = aD.w;
  gl_Position = uVP * vec4(vW, 1.0);
}`;

const DECAL_FS = /* glsl */ `#version 300 es
${COMMON}
in vec2 vQ;
in vec4 vC;
in float vK;
in float vS;
in vec3 vW;
out vec4 o;
void main() {
  float d = length(vQ);
  float a;
  if (vK < 0.5) {
    a = 1.0 - smoothstep(0.15, 1.0, d);
  } else if (vK < 1.5) {
    float ang = atan(vQ.y, vQ.x);
    float edge = 0.45 + 0.4 * noise(vec2(ang * 2.2 + vS * 13.0, vS * 5.0));
    a = step(d, edge);
    // Droplets flung around the blot.
    float drops = step(0.78, noise(vQ * 6.0 + vS * 31.0)) * step(d, 0.98);
    a = max(a, drops);
  } else {
    a = (1.0 - smoothstep(0.2, 1.0, d + 0.25 * noise(vQ * 4.0 + vS)));
  }
  if (a < 0.01) discard;
  o = vec4(mix(vC.rgb, fogCol(vW - uCam), fogF(vW)), a * vC.a);
}`;

const POST_VS = /* glsl */ `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0;
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const POST_FS = /* glsl */ `#version 300 es
precision highp float;
uniform sampler2D uColor;
uniform float uTime;
uniform float uHurt;
uniform float uLow;
uniform float uDead;
uniform float uFlash;
uniform vec3 uTint;
uniform float uTintK;
in vec2 vUv;
out vec4 o;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  vec2 uv = vUv;
  vec2 c = uv - 0.5;
  float ca = 0.0012 + dot(c, c) * 0.006 + uHurt * 0.004;
  vec3 col = vec3(texture(uColor, uv - c * ca).r, texture(uColor, uv).g, texture(uColor, uv + c * ca).b);
  // Grade: cool shadows, warm highlights, a little lift.
  float l = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(col * vec3(0.92, 0.98, 1.08), col * vec3(1.06, 1.0, 0.92), smoothstep(0.2, 0.8, l));
  col = col * 0.95 + vec3(0.025, 0.018, 0.035);
  float sat = 1.08 - uLow * 0.55 - uDead * 0.8;
  col = mix(vec3(l), col, sat);
  // Paper: low-frequency blotches.
  float paper = hash(floor(uv * vec2(160.0, 90.0)) + 3.0) * 0.5 + hash(floor(uv * vec2(43.0, 27.0))) * 0.5;
  col *= 0.97 + 0.045 * paper;
  // Vignette, wounds, grain.
  float vig = smoothstep(0.85, 0.25, length(c * vec2(1.1, 1.0)));
  col *= mix(0.62, 1.0, vig);
  float wound = smoothstep(0.25, 0.75, length(c)) * max(uHurt, uLow * (0.55 + 0.25 * sin(uTime * 0.006)));
  col = mix(col, vec3(0.45, 0.04, 0.08), wound * 0.75);
  // Power-ups wash the edges of the screen in their colour; a nuke whites it out.
  col = mix(col, col * 0.6 + uTint * 0.55, uTintK * smoothstep(0.3, 0.8, length(c)));
  col = mix(col, vec3(1.0, 0.97, 0.9), uFlash);
  col += (hash(uv * 731.0 + fract(uTime * 0.001)) - 0.5) * 0.055;
  o = vec4(col, 1.0);
}`;

// ---- geometry builders -----------------------------------------------------------------

type Tris = number[];

function boxTris(): Tris {
  const v = (x: number, y: number, z: number) => [x - 0.5, y - 0.5, z - 0.5];
  const quad = (a: number[], b: number[], c: number[], d: number[]) => [...a, ...b, ...c, ...a, ...c, ...d];
  return [
    ...quad(v(0, 0, 0), v(1, 0, 0), v(1, 1, 0), v(0, 1, 0)),
    ...quad(v(0, 0, 1), v(1, 0, 1), v(1, 1, 1), v(0, 1, 1)),
    ...quad(v(0, 0, 0), v(0, 0, 1), v(0, 1, 1), v(0, 1, 0)),
    ...quad(v(1, 0, 0), v(1, 0, 1), v(1, 1, 1), v(1, 1, 0)),
    ...quad(v(0, 1, 0), v(1, 1, 0), v(1, 1, 1), v(0, 1, 1)),
    ...quad(v(0, 0, 0), v(1, 0, 0), v(1, 0, 1), v(0, 0, 1)),
  ];
}

function frustumTris(seg: number, top: number): Tris {
  const t: number[] = [];
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * Math.PI * 2;
    const a1 = ((i + 1) / seg) * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    t.push(c0, 0, s0, c1, 0, s1, c1 * top, 1, s1 * top);
    if (top > 0) {
      t.push(c0, 0, s0, c1 * top, 1, s1 * top, c0 * top, 1, s0 * top);
      t.push(0, 1, 0, c0 * top, 1, s0 * top, c1 * top, 1, s1 * top);
    }
    t.push(0, 0, 0, c1, 0, s1, c0, 0, s0);
  }
  return t;
}

function blobTris(rings: number, seg: number, rnd: () => number, rough: number): Tris {
  const pts: number[][][] = [];
  for (let i = 0; i <= rings; i++) {
    const row: number[][] = [];
    for (let j = 0; j < seg; j++) {
      const th = (i / rings) * Math.PI;
      const ph = (j / seg) * Math.PI * 2;
      const k = i === 0 || i === rings ? 1 : 1 + (rnd() - 0.5) * rough;
      row.push([Math.sin(th) * Math.cos(ph) * k, Math.cos(th) * k, Math.sin(th) * Math.sin(ph) * k]);
    }
    pts.push(row);
  }
  const t: number[] = [];
  for (let i = 0; i < rings; i++) {
    for (let j = 0; j < seg; j++) {
      const a = pts[i][j], b = pts[i + 1][j], c = pts[i + 1][(j + 1) % seg], d = pts[i][(j + 1) % seg];
      if (i > 0) t.push(...a, ...b, ...d);
      if (i < rings - 1) t.push(...b, ...c, ...d);
    }
  }
  return t;
}

const BOX = boxTris();

/** Collects flat-shaded, vertex-coloured triangles into one static mesh. */
export class Geo {
  data: number[] = [];

  add(tris: Tris, m: Mat4, color: Vec3, e = 0, inside: Vec3 = [0, 0, 0]): void {
    const ins = apply(m, inside[0], inside[1], inside[2]);
    for (let t = 0; t < tris.length; t += 9) {
      const p: number[][] = [];
      for (let v = 0; v < 3; v++) {
        const q = apply(m, tris[t + v * 3], tris[t + v * 3 + 1], tris[t + v * 3 + 2]);
        p.push([q[0], q[1], q[2]]);
      }
      const ux = p[1][0] - p[0][0], uy = p[1][1] - p[0][1], uz = p[1][2] - p[0][2];
      const vx = p[2][0] - p[0][0], vy = p[2][1] - p[0][1], vz = p[2][2] - p[0][2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l; ny /= l; nz /= l;
      const cx = (p[0][0] + p[1][0] + p[2][0]) / 3 - ins[0];
      const cy = (p[0][1] + p[1][1] + p[2][1]) / 3 - ins[1];
      const cz = (p[0][2] + p[1][2] + p[2][2]) / 3 - ins[2];
      if (nx * cx + ny * cy + nz * cz < 0) {
        nx = -nx; ny = -ny; nz = -nz;
      }
      for (const q of p) this.data.push(q[0], q[1], q[2], nx, ny, nz, color[0], color[1], color[2], e);
    }
  }

  box(m: Mat4, color: Vec3, e = 0): void {
    this.add(BOX, m, color, e);
  }
}

const at = (base: Mat4, x: number, y: number, z: number, sx: number, sy: number, sz: number): Mat4 =>
  scale(translate(clone(base), x, y, z), sx, sy, sz);

const shade = (c: Vec3, k: number): Vec3 => [c[0] * k, c[1] * k, c[2] * k];
const mixc = (a: Vec3, b: Vec3, k: number): Vec3 => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
const WHITE: Vec3 = [1, 1, 1];
const INK: Vec3 = [0.1, 0.07, 0.12];

// ---- the static world ------------------------------------------------------------------
// Everything that never moves is built once into merged meshes. Each piece is its own
// function so the asset gallery (gallery.ts) can build them one at a time.

/** The whole field: every prop of the map, the fire pit and the stations. */
export function buildScenery(): Geo {
  const g = new Geo();
  const rnd = mulberry32(77);
  for (const p of MAP.props) buildProp(g, p, rnd);
  buildCamp(g);
  return g;
}

/** One prop of the map where it stands. `rnd` is the scenery's shared stream, so every client builds the same field. */
export function buildProp(g: Geo, p: Prop, rnd: () => number): void {
  const pick = (list: string[]) => rgb(list[Math.floor(rnd() * list.length)]);
  const base = rotateY(translate(identity(), p.x, 0, p.z), p.rot);
  const s = p.s;
  switch (p.kind) {
    case "tree": {
      const bark = pick(["#3b302c", "#2f2a2c", "#453630"]);
      g.add(frustumTris(6, 0.4), scale(clone(base), 0.3 * s, 4.4 * s, 0.3 * s), bark, 0, [0, 0.4, 0]);
      const leafy = rnd() < 0.45;
      const nb = 4 + Math.floor(rnd() * 3);
      for (let k = 0; k < nb; k++) {
        const h = (1.8 + k * 0.55 + rnd() * 0.3) * s;
        const len = (1.5 - k * 0.15 + rnd() * 0.4) * s;
        const m = rotateZ(rotateY(translate(clone(base), 0, h, 0), k * 2.3 + rnd()), 0.6 + rnd() * 0.5);
        g.box(at(m, 0, len / 2, 0, 0.11 * s, len, 0.11 * s), bark);
        const twig = rotateZ(translate(clone(m), 0, len * 0.7, 0), -0.7);
        g.box(at(twig, 0, len * 0.25, 0, 0.06 * s, len * 0.5, 0.06 * s), bark);
        if (leafy && rnd() < 0.8) {
          const leaf = pick(["#8e3a34", "#b0623a", "#a3833f", "#7a3046"]);
          const tip = translate(clone(m), 0, len, 0);
          g.add(blobTris(3, 5, rnd, 0.5), scale(tip, 0.75 * s, 0.6 * s, 0.75 * s), leaf);
        }
      }
      break;
    }
    case "rock": {
      const c = pick(["#6e6873", "#5f5d68", "#7a7078"]);
      g.add(blobTris(3, 6, rnd, 0.45), scale(translate(clone(base), 0, 0.25 * s, 0), 1.3 * s, 0.85 * s, 1.1 * s), c);
      break;
    }
    case "stone": {
      const m = rotateZ(clone(base), (rnd() - 0.5) * 0.12);
      g.add(frustumTris(4, 0.68), scale(clone(m), 0.75 * s, 3.3 * s, 0.5 * s), rgb("#8b8494"), 0, [0, 0.4, 0]);
      // A faint rune on each stone.
      g.box(at(m, 0, 1.6 * s, 0.33 * s, 0.08 * s, 0.9 * s, 0.05), rgb("#7fe8d6"), 0.75);
      g.box(at(m, 0, 1.75 * s, 0.33 * s, 0.4 * s, 0.07 * s, 0.05), rgb("#7fe8d6"), 0.75);
      break;
    }
    case "lantern": {
      const wood = rgb("#3a2a20");
      g.box(at(base, 0, 1.25, 0, 0.14, 2.5, 0.14), wood);
      g.box(at(base, 0.28, 2.42, 0, 0.62, 0.08, 0.08), wood);
      g.box(at(base, 0.52, 2.12, 0, 0.26, 0.34, 0.26), rgb("#ffc27a"), 1);
      g.box(at(base, 0.52, 2.32, 0, 0.32, 0.06, 0.32), rgb("#2a221c"));
      break;
    }
    case "sandbag": {
      const m = rotateY(translate(identity(), p.x, 0, p.z), p.rot - Math.PI / 2);
      for (let k = -1; k <= 1; k++) g.box(at(m, k * 0.64, 0.2, 0, 0.62, 0.4, 0.6), pick(["#a08f6c", "#94845f", "#ab9a76"]));
      for (const k of [-0.5, 0.5]) g.box(at(m, k * 0.64, 0.58, 0, 0.6, 0.36, 0.56), pick(["#a08f6c", "#94845f", "#ab9a76"]));
      break;
    }
    case "crate": {
      const wood = rgb("#7d5b3b");
      const dark = rgb("#4e3826");
      g.box(at(base, 0, 0.5, 0, 1.1, 1.0, 1.1), wood);
      for (const [x, z] of [[-0.53, -0.53], [0.53, -0.53], [-0.53, 0.53], [0.53, 0.53]]) g.box(at(base, x, 0.5, z, 0.1, 1.02, 0.1), dark);
      g.box(at(base, 0, 1.0, 0, 1.14, 0.06, 0.2), dark);
      // Bundles of cash.
      for (let k = 0; k < 3; k++) g.box(at(base, (k - 1) * 0.3, 1.08, 0.25, 0.26, 0.1, 0.14), rgb(k % 2 ? "#9bbf7e" : "#c8dca8"));
      // A shovel or a pick left leaning on some of them.
      if (p.rot > 1) {
        const m = rotateZ(translate(clone(base), 0.66, 0, -0.2), 0.32);
        g.box(at(m, 0, 0.72, 0, 0.045, 1.2, 0.045), rgb("#8a6a48"));
        g.box(at(m, 0, 0.16, 0, 0.2, 0.26, 0.03), rgb("#6d6a6e"));
        g.box(at(m, 0, 1.33, 0, 0.16, 0.04, 0.04), rgb("#5a4632"));
      } else if (p.rot < 0.5) {
        const m = rotateX(translate(clone(base), 0.1, 0, 0.62), -0.3);
        g.box(at(m, 0, 0.6, 0, 0.05, 1.2, 0.05), rgb("#8a6a48"));
        g.box(at(m, 0, 1.18, 0, 0.62, 0.07, 0.06), rgb("#5f5c62"));
      }
      break;
    }
    case "barrel": {
      const lr = mulberry32(Math.floor(p.x * 1000) ^ Math.floor(p.z * 7919));
      const wood = rgb(["#6b4a32", "#5e4130", "#4f5a4a"][Math.floor(lr() * 3)]);
      const iron = rgb("#2f2a2a");
      g.add(frustumTris(10, 1), scale(clone(base), 0.34, 0.95, 0.34), wood, 0, [0, 0.5, 0]);
      g.add(frustumTris(10, 1), scale(translate(clone(base), 0, 0.3, 0), 0.37, 0.36, 0.37), shade(wood, 1.06), 0, [0, 0.5, 0]);
      for (const y of [0.14, 0.78]) g.add(frustumTris(10, 1), scale(translate(clone(base), 0, y, 0), 0.355, 0.06, 0.355), iron, 0, [0, 0.5, 0]);
      g.add(frustumTris(10, 1), scale(translate(clone(base), 0, 0.94, 0), 0.3, 0.025, 0.3), shade(wood, 0.7), 0, [0, 0.5, 0]);
      break;
    }
    case "sacks": {
      const lr = mulberry32(Math.floor(p.x * 1000) ^ Math.floor(p.z * 7919));
      const cloth = ["#a08f6c", "#94845f", "#b3a27c"];
      for (const [x, y, z, r] of [[-0.3, 0.17, 0, 0.2], [0.3, 0.17, 0.05, -0.3], [0, 0.17, 0.42, 1.4], [0.02, 0.45, 0.12, 0.5]]) {
        const m = rotateY(translate(clone(base), x, y, z), r);
        g.add(blobTris(3, 6, lr, 0.18), scale(m, 0.36, 0.2, 0.26), rgb(cloth[Math.floor(lr() * 3)]));
        g.box(at(m, 0.3, 0.04, 0, 0.1, 0.08, 0.1), rgb("#6a5a40"));
      }
      break;
    }
    case "woodpile": {
      // Split logs stacked between two pairs of stakes, and a chopping block with the axe in it.
      const lr = mulberry32(Math.floor(p.x * 1000) ^ Math.floor(p.z * 7919));
      const logs = ["#5a4030", "#6b4a32", "#4e3826"];
      for (let row = 0; row < 3; row++) {
        const n = 5 - row;
        for (let k = 0; k < n; k++) {
          const z = (k - (n - 1) / 2) * 0.27;
          const len = 1.7 + lr() * 0.2;
          const m = rotateZ(translate(clone(base), len / 2 + (lr() - 0.5) * 0.12, 0.13 + row * 0.235, z), Math.PI / 2);
          g.add(frustumTris(7, 1), scale(m, 0.13, len, 0.13), rgb(logs[Math.floor(lr() * 3)]), 0, [0, 0.5, 0]);
        }
      }
      for (const x of [-0.95, 0.95]) for (const z of [-0.72, 0.72]) g.box(at(base, x, 0.45, z, 0.08, 0.9, 0.08), rgb("#3e2c20"));
      const block = translate(clone(base), -1.25, 0, 0);
      g.add(frustumTris(9, 0.92), scale(clone(block), 0.3, 0.48, 0.3), rgb("#6e5038"), 0, [0, 0.5, 0]);
      g.add(frustumTris(9, 1), scale(translate(clone(block), 0, 0.48, 0), 0.276, 0.01, 0.276), rgb("#b08a5c"), 0, [0, 0.5, 0]);
      const axe = rotateZ(translate(clone(block), 0.02, 0.5, 0), -0.55);
      g.box(at(axe, 0, 0.32, 0, 0.045, 0.66, 0.045), rgb("#8a6a48"));
      g.box(at(axe, 0.06, 0.07, 0, 0.17, 0.13, 0.035), rgb("#6d6a6e"));
      // Splinters and a split log on the ground.
      for (let k = 0; k < 4; k++) g.box(at(rotateY(clone(block), lr() * 6), -0.45 - lr() * 0.2, 0.02, (lr() - 0.5) * 0.6, 0.18, 0.03, 0.05), rgb("#9a7650"));
      break;
    }
    case "bedroll": {
      const lr = mulberry32(Math.floor(p.x * 1000) ^ Math.floor(p.z * 7919));
      const wool = rgb(["#7a3b3b", "#4d5e46", "#4a506e", "#7a6a3e"][Math.floor(lr() * 4)]);
      g.box(at(base, 0, 0.05, 0, 0.78, 0.1, 1.85), shade(wool, 0.8));
      g.box(at(base, 0.04, 0.12, 0.25, 0.74, 0.06, 1.2), wool);
      // The turned-back corner and the rolled pillow.
      g.box(at(rotateY(clone(base), 0.2), 0.12, 0.16, -0.3, 0.5, 0.04, 0.4), shade(wool, 1.2));
      const pillow = rotateZ(translate(clone(base), 0.36, 0.13, -0.78), Math.PI / 2);
      g.add(frustumTris(7, 1), scale(pillow, 0.12, 0.72, 0.12), rgb("#c8b896"), 0, [0, 0.5, 0]);
      break;
    }
    case "post": {
      const m = rotateZ(clone(base), p.rot * 0.4);
      g.box(at(m, 0, 0.7 * s, 0, 0.16, 1.4 * s, 0.16), rgb("#4b3d31"));
      break;
    }
    case "ruin": {
      // A broken stone wall: blocks of uneven height, the top course falling away.
      const len = p.len ?? 4;
      const h = p.h ?? 2;
      const n = Math.max(2, Math.round(len / 0.62));
      const bw = len / n;
      for (let k = 0; k < n; k++) {
        const x = -len / 2 + bw * (k + 0.5);
        const edge = Math.min(k, n - 1 - k) / Math.max(1, n / 2);
        const top = h * (0.45 + 0.55 * Math.min(1, edge * 1.6 + 0.2) * (0.75 + rnd() * 0.25));
        const c = pick(["#7d7479", "#6d6670", "#857a74", "#736a66"]);
        g.box(at(base, x, top / 2, 0, bw * 0.98, top, 0.62), c);
        if (rnd() < 0.35) g.box(at(base, x + (rnd() - 0.5) * 0.2, top + 0.12, (rnd() - 0.5) * 0.15, bw * 0.7, 0.24, 0.5), shade(c, 0.9));
      }
      // A darker footing course.
      g.box(at(base, 0, 0.15, 0, len, 0.3, 0.7), rgb("#57505a"));
      break;
    }
    case "bank": {
      // Earth heaped up beside the ditch, lumpy along its length.
      const len = p.len ?? 4;
      const n = Math.max(2, Math.round(len / 1.4));
      for (let k = 0; k < n; k++) {
        const x = -len / 2 + (len / n) * (k + 0.5);
        const c = pick(["#5e4a36", "#6a5440", "#54432f"]);
        g.add(blobTris(4, 8, rnd, 0.25), scale(translate(clone(base), x, -0.1, 0), 1.25, (p.h ?? 0.8) * (0.7 + rnd() * 0.25), 1.15), c);
      }
      break;
    }
    case "tower": {
      // The water tower: four splayed legs, braces, a tank with a pointed roof and a ladder.
      const wood = rgb("#4a3a2e");
      const legH = 6.6;
      for (let k = 0; k < 4; k++) {
        const a = Math.PI / 4 + (k * Math.PI) / 2;
        const leg = rotateX(rotateY(translate(clone(base), Math.cos(a) * 2.3, 0, Math.sin(a) * 2.3), -a + Math.PI / 2), -0.08);
        g.box(at(leg, 0, legH / 2, 0, 0.26, legH, 0.26), wood);
      }
      for (const y of [2.2, 4.6]) {
        for (let k = 0; k < 4; k++) {
          const m = rotateY(translate(clone(base), 0, y, 0), (k * Math.PI) / 2);
          g.box(at(m, 0, 0, 2.15 - y * 0.03, 3.1 - y * 0.08, 0.14, 0.12), wood);
        }
      }
      const tank = translate(clone(base), 0, legH, 0);
      g.box(at(tank, 0, 0.05, 0, 3.6, 0.15, 3.6), rgb("#3a2e26"));
      g.add(frustumTris(12, 1), scale(clone(tank), 1.75, 2.4, 1.75), rgb("#6e5440"), 0, [0, 0.5, 0]);
      for (const y of [0.5, 1.4, 2.2]) g.add(frustumTris(12, 1), scale(translate(clone(tank), 0, y, 0), 1.8, 0.08, 1.8), rgb("#2f2a2a"), 0, [0, 0.5, 0]);
      g.add(frustumTris(12, 0), scale(translate(clone(tank), 0, 2.4, 0), 2.0, 1.2, 2.0), rgb("#5a3a34"), 0, [0, 0.3, 0]);
      // The ladder up one leg.
      const lad = translate(clone(base), 0, 0, 2.5);
      for (const x of [-0.22, 0.22]) g.box(at(lad, x, legH / 2, 0, 0.06, legH, 0.06), wood);
      for (let y = 0.4; y < legH; y += 0.45) g.box(at(lad, 0, y, 0, 0.44, 0.04, 0.05), wood);
      break;
    }
    case "cart": {
      // A broken cart off the side of the road, one wheel lying in the grass.
      const wood = rgb("#6b4a32");
      const dark = rgb("#3e2c20");
      const tilt = rotateZ(clone(base), 0.16);
      g.box(at(tilt, 0, 0.75, 0, 1.6, 0.12, 2.8), wood);
      for (const x of [-0.8, 0.8]) g.box(at(tilt, x, 1.0, 0, 0.08, 0.45, 2.8), wood);
      g.box(at(tilt, 0, 1.0, 1.4, 1.6, 0.45, 0.08), wood);
      for (const x of [-0.35, 0.35]) g.box(at(rotateX(clone(tilt), 0.25), x, 0.5, -2.2, 0.09, 0.09, 1.9), dark);
      const wheel = rotateZ(translate(clone(base), 0.9, 0.62, 0.3), Math.PI / 2);
      g.add(frustumTris(10, 1), scale(wheel, 0.62, 0.1, 0.62), dark, 0, [0, 0.5, 0]);
      const fallen = translate(clone(base), -1.7, 0.05, -0.6);
      g.add(frustumTris(10, 1), scale(fallen, 0.62, 0.1, 0.62), dark, 0, [0, 0.5, 0]);
      for (let k = 0; k < 3; k++) g.box(at(base, (k - 1) * 0.5, 0.95, 0.5 + (k % 2) * 0.4, 0.4, 0.35, 0.4), rgb(k % 2 ? "#a08f6c" : "#94845f"));
      break;
    }
    case "sign": {
      // A signpost by the south gap: two boards pointing down the road and back to camp.
      const wood = rgb("#4b3d31");
      g.box(at(base, 0, 1.2, 0, 0.14, 2.4, 0.14), wood);
      g.box(at(rotateY(translate(clone(base), 0, 2.0, 0), 1.4), 0.35, 0, 0, 0.9, 0.24, 0.05), rgb("#8a6e4e"));
      g.box(at(rotateY(translate(clone(base), 0, 1.6, 0), -1.9), 0.35, 0, 0, 0.8, 0.22, 0.05), rgb("#7a5f42"));
      break;
    }
    case "pebble": {
      const c = pick(["#6e6873", "#5f5d68", "#7a7078", "#857a74"]);
      g.add(blobTris(2, 5, rnd, 0.45), scale(translate(clone(base), 0, 0.02, 0), 1.2 * s, 0.55 * s, s), c);
      break;
    }
    case "tuft": {
      const n = 3 + Math.floor(rnd() * 3);
      for (let k = 0; k < n; k++) {
        const c = pick(["#6b7344", "#a89a5c", "#8a5a3a", "#5d6a44", "#b0a46a"]);
        const m = rotateZ(rotateY(clone(base), k * 1.7), (rnd() - 0.5) * 0.7);
        g.add(frustumTris(3, 0), scale(m, 0.07 * s, (0.4 + rnd() * 0.5) * s, 0.07 * s), c, 0, [0, 0.3, 0]);
      }
      break;
    }
  }
}

/** The fire pit in the middle of the camp and the stations around it. */
function buildCamp(g: Geo): void {
  buildFirePit(g);
  for (const st of STATIONS) buildStation(g, st.id, rotateY(translate(identity(), st.x, 0, st.z), st.rot));
}

/** One station, built in the frame `o` (local +z faces the fire). */
export function buildStation(g: Geo, id: Station, o: Mat4): void {
  if (id === Station.Armory) buildArmory(g, o);
  else if (id === Station.Bench) buildBench(g, o);
  else if (id === Station.Supply) buildSupply(g, o);
  else if (id === Station.Muster) buildMuster(g, o);
  else buildClockTower(g, o);
}

/** The camp's fire pit at the origin, with its tripod, pot and seats. The flames are drawn every frame. */
export function buildFirePit(g: Geo): void {
  const rnd = mulberry32(91);
  // The fire pit: a ring of stones round crossed logs and embers. The flames are drawn every frame.
  for (let k = 0; k < 9; k++) {
    const a = (k / 9) * Math.PI * 2;
    const m = rotateY(translate(identity(), Math.cos(a) * 0.78, 0.08, Math.sin(a) * 0.78), rnd() * 6);
    g.add(blobTris(3, 6, rnd, 0.4), scale(m, 0.26, 0.2, 0.22), rgb(["#6e6873", "#5f5d68", "#7a7078"][k % 3]));
  }
  for (let k = 0; k < 3; k++) {
    const m = rotateZ(rotateY(translate(identity(), 0, 0.14, 0), (k / 3) * Math.PI), 0.12);
    g.box(at(m, 0, 0, 0, 1.15, 0.14, 0.16), rgb("#3e2c20"));
  }
  for (let k = 0; k < 6; k++) g.box(at(rotateY(identity(), k), (rnd() - 0.5) * 0.6, 0.06, (rnd() - 0.5) * 0.6, 0.14, 0.08, 0.14), rgb("#ff8a3d"), 1);
  // A cooking pot hung from a tripod over the flames.
  const apex = 1.55;
  for (let k = 0; k < 3; k++) {
    const a = Math.PI / 2 + (k * Math.PI * 2) / 3;
    const t = Math.atan2(1.05, apex);
    const m = rotateZ(rotateY(translate(identity(), Math.cos(a) * 1.05, 0, Math.sin(a) * 1.05), Math.PI - a), -t);
    g.box(at(m, 0, Math.hypot(1.05, apex) / 2, 0, 0.06, Math.hypot(1.05, apex), 0.06), rgb("#3e2c20"));
  }
  g.box(at(identity(), 0, (apex + 1.0) / 2, 0, 0.02, apex - 1.0, 0.02), rgb("#2a2622"));
  const pot = translate(identity(), 0, 0.64, 0);
  g.add(frustumTris(10, 1.12), scale(clone(pot), 0.22, 0.32, 0.22), rgb("#2a2622"), 0, [0, 0.5, 0]);
  g.add(frustumTris(10, 1), scale(translate(clone(pot), 0, 0.3, 0), 0.265, 0.04, 0.265), rgb("#3a3430"), 0, [0, 0.5, 0]);
  g.add(frustumTris(10, 1), scale(translate(clone(pot), 0, 0.27, 0), 0.23, 0.02, 0.23), rgb("#8a6a3a"), 0.25, [0, 0.5, 0]);
  g.box(at(pot, 0, 0.36, 0, 0.5, 0.02, 0.02), rgb("#2a2622"));
  // Logs to sit on.
  for (const a of [0.4, 2.5, 4.4]) {
    const m = rotateY(translate(identity(), Math.cos(a) * 2.2, 0.2, Math.sin(a) * 2.2), -a + Math.PI / 2);
    g.add(frustumTris(7, 1), scale(rotateZ(clone(m), Math.PI / 2), 0.2, 1.3, 0.2), rgb("#5a4030"), 0, [0, 0.5, 0]);
  }
}

/** The palisade: sharpened stakes with rails behind, and a frame over each gate. */
export function buildPalisade(): Geo {
  const g = new Geo();
  const rnd = mulberry32(17);
  const woods = ["#6e5034", "#7d5b3b", "#5e4430", "#846244"].map(rgb);
  for (const o of STAKES) {
    const c = woods[Math.floor(rnd() * woods.length)];
    const r = o.r * 0.62;
    const m = rotateY(translate(identity(), o.x, 0, o.z), rnd() * 6);
    g.add(frustumTris(5, 1), scale(clone(m), r, o.h - 0.3, r), c, 0, [0, 0.5, 0]);
    g.add(frustumTris(5, 0), scale(translate(clone(m), 0, o.h - 0.3, 0), r, 0.42, r), shade(c, 1.15), 0, [0, 0.3, 0]);
  }
  // Two rails on the inside, lashing the stakes together.
  const seg = 64;
  for (let k = 0; k < seg; k++) {
    const a0 = (k / seg) * Math.PI * 2;
    const a1 = ((k + 1) / seg) * Math.PI * 2;
    const am = (a0 + a1) / 2;
    const x = Math.cos(am) * (WALL_R - 0.32);
    const z = Math.sin(am) * (WALL_R - 0.32);
    if (GATES.some((gt) => gt.outer && Math.hypot(x - gt.x, z - gt.z) < gt.half + 1.2)) continue;
    const len = 2 * Math.sin((a1 - a0) / 2) * (WALL_R - 0.32) + 0.1;
    const m = rotateY(translate(identity(), x, 0, z), -am + Math.PI / 2);
    for (const y of [0.55, 1.55]) g.box(at(m, 0, y, 0, len, 0.12, 0.08), rgb("#4e3826"));
  }
  // A frame over every gate, with a lantern hook.
  for (const gt of GATES) {
    if (!gt.outer) continue;
    const m = rotateY(translate(identity(), gt.x, 0, gt.z), Math.atan2(-gt.tz, gt.tx));
    for (const sd of [-1, 1]) g.box(at(m, sd * (gt.half + 0.15), 1.6, 0, 0.32, 3.2, 0.32), rgb("#5a4030"));
    g.box(at(m, 0, 3.25, 0, gt.half * 2 + 0.9, 0.26, 0.34), rgb("#4e3826"));
    g.box(at(m, 0, 2.95, 0, gt.half * 2 + 0.3, 0.1, 0.12), rgb("#3e2c20"));
  }
  return g;
}

/** The firing steps: an earth bank inside the palisade, plank-topped, ramped on the camp side. */
export function buildSteps(): Geo {
  const g = new Geo();
  const r0 = WALL_R - 3.6;
  const r1 = WALL_R - 2.2;
  const r2 = WALL_R - 0.25;
  const H = STEP_H;
  const seg = 180;
  const lane = (a: number) => {
    const x = Math.cos(a) * (WALL_R - 1.5);
    const z = Math.sin(a) * (WALL_R - 1.5);
    return GATES.some((gt) => gt.outer && Math.abs((x - gt.x) * gt.tx + (z - gt.z) * gt.tz) < gt.half + 0.5);
  };
  const earth = rgb("#5c4a3a");
  const planks = [rgb("#8a6a48"), rgb("#7a5c3e")];
  const P = (r: number, a: number, y: number) => [Math.cos(a) * r, y, Math.sin(a) * r];
  const quad = (p: number[][], c: Vec3, inside: number[]) => {
    const t = [...p[0], ...p[1], ...p[2], ...p[0], ...p[2], ...p[3]];
    g.add(t, identity(), c, 0, inside as Vec3);
  };
  for (let k = 0; k < seg; k++) {
    const a0 = (k / seg) * Math.PI * 2;
    const a1 = ((k + 1) / seg) * Math.PI * 2;
    const am = (a0 + a1) / 2;
    if (lane(am)) continue;
    const under = P((r0 + r2) / 2, am, -3);
    quad([P(r0, a0, 0), P(r1, a0, H), P(r1, a1, H), P(r0, a1, 0)], earth, under);
    quad([P(r1, a0, H), P(r2, a0, H), P(r2, a1, H), P(r1, a1, H)], planks[k % 2], under);
    // Close the bank where it stops at a gate.
    for (const [a, b] of [[a0, a1], [a1, a0]]) {
      if (!lane(a + (a - b))) continue;
      const inner = P((r1 + r2) / 2, (a + b) / 2, H / 2);
      quad([P(r0, a, 0), P(r1, a, H), P(r2, a, H), P(r2, a, 0)], shade(earth, 0.8), inner);
    }
  }
  return g;
}

/** The sniper nest: a plank platform on four legs, railed and roofed, its ladder toward the fire. */
export function buildNest(o: Mat4 = rotateY(translate(identity(), NEST.x, 0, NEST.z), NEST.rot)): Geo {
  const g = new Geo();
  const h = NEST.h;
  const e = NEST.half;
  const wood = rgb("#6e5034");
  const dark = rgb("#4e3826");
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.box(at(o, sx * (e - 0.2), (h + 2.6) / 2, sz * (e - 0.2), 0.2, h + 2.6, 0.2), dark);
  // Cross braces on the two sides and the back.
  for (const sx of [-1, 1]) {
    const m = rotateX(translate(clone(o), sx * (e - 0.2), h / 2, 0), Math.atan2(2 * (e - 0.2), h) * sx);
    g.box(at(m, 0, 0, 0, 0.08, Math.hypot(h, 2 * (e - 0.2)), 0.12), wood);
  }
  {
    const m = rotateZ(translate(clone(o), 0, h / 2, -(e - 0.2)), Math.atan2(2 * (e - 0.2), h));
    g.box(at(m, 0, 0, 0, 0.12, Math.hypot(h, 2 * (e - 0.2)), 0.08), wood);
  }
  g.box(at(o, 0, h - 0.1, 0, 2 * e, 0.2, 2 * e), rgb("#7d5b3b"));
  // Railings, open where the ladder comes up.
  for (const [x, z, w, d] of [[0, -e, 2 * e, 0.08], [-e, 0, 0.08, 2 * e], [e, 0, 0.08, 2 * e], [-e / 2 - 0.3, e, e - 0.6, 0.08], [e / 2 + 0.3, e, e - 0.6, 0.08]]) {
    g.box(at(o, x, h + 1.0, z, w, 0.1, d), wood);
    g.box(at(o, x, h + 0.5, z, w, 0.08, d), dark);
  }
  // A roof of planks.
  g.box(at(rotateX(clone(o), -0.12), 0, h + 2.75, 0.3, 2 * e + 0.5, 0.12, 2 * e + 0.6), rgb("#5a4030"));
  // The ladder, leaning a little.
  const lm = rotateX(translate(clone(o), 0, 0, e + 0.75), -0.16);
  for (const sx of [-0.28, 0.28]) g.box(at(lm, sx, h / 2 + 0.1, 0, 0.07, h + 0.3, 0.07), dark);
  for (let y = 0.35; y < h; y += 0.38) g.box(at(lm, 0, y, 0, 0.56, 0.05, 0.06), wood);
  return g;
}

/** The muster board: a notice board on two posts, pinned with the roles, under a little roof. */
function buildMuster(g: Geo, o: Mat4): void {
  const dark = rgb("#4e3826");
  for (const x of [-0.75, 0.75]) g.box(at(o, x, 1.1, 0, 0.12, 2.2, 0.12), dark);
  g.box(at(o, 0, 1.45, 0.02, 1.6, 1.1, 0.06), rgb("#8a6e4e"));
  g.box(at(rotateX(clone(o), -0.35), 0, 2.28, -0.12, 1.9, 0.06, 0.6), rgb("#5a4030"));
  const notes: [number, number, string][] = [[-0.45, 1.65, "#ff9a5a"], [0, 1.6, "#c9a0ff"], [0.45, 1.66, "#7ecbff"], [-0.3, 1.2, "#f1e6c8"], [0.3, 1.18, "#f1e6c8"]];
  for (const [x, y, c] of notes) g.box(at(rotateZ(translate(clone(o), x, y, 0.06), (x * 7) % 0.3 - 0.15), 0, 0, 0, 0.34, 0.4, 0.01), rgb(c), 0.15);
}

/** The armory: a counter under a striped awning, guns on the back wall. Local +z faces the fire. */
function buildArmory(g: Geo, o: Mat4): void {
  const wood = rgb("#7d5b3b");
  const dark = rgb("#4e3826");
  const brass = rgb("#c9a45c");
  // A plank floor, four posts and the back wall.
  g.box(at(o, 0, 0.05, 0, 2.3, 0.1, 1.7), rgb("#5a4030"));
  for (const x of [-1.08, 1.08]) {
    g.box(at(o, x, 1.25, 0.75, 0.14, 2.5, 0.14), dark);
    g.box(at(o, x, 1.45, -0.7, 0.14, 2.9, 0.14), dark);
  }
  g.box(at(o, 0, 1.4, -0.7, 2.16, 2.6, 0.1), rgb("#6b4a32"));
  // Rifles racked on the back wall, and boxes of rounds on a shelf.
  for (let k = 0; k < 5; k++) {
    const x = -0.8 + k * 0.4;
    const m = rotateZ(translate(clone(o), x, 1.75, -0.6), (k % 2 ? 1 : -1) * 0.06);
    g.box(at(m, 0, 0, 0, 0.07, 0.95, 0.06), rgb(k % 2 ? "#3a3d45" : "#4a3a2a"));
    g.box(at(m, 0, -0.35, 0.02, 0.09, 0.28, 0.08), wood);
  }
  g.box(at(o, 0, 1.08, -0.52, 2.0, 0.06, 0.3), wood);
  for (let k = 0; k < 6; k++) g.box(at(o, -0.8 + k * 0.32, 1.19, -0.52, 0.22, 0.16, 0.2), rgb(["#6f7a46", "#b5893e", "#8a3f33", "#4f6a70"][k % 4]));
  // The counter, with a painted board and the goods on top.
  g.box(at(o, 0, 0.55, 0.55, 2.16, 1.0, 0.45), wood);
  g.box(at(o, 0, 1.08, 0.58, 2.3, 0.07, 0.56), rgb("#a07a50"));
  g.box(at(o, 0, 0.62, 0.785, 1.5, 0.32, 0.02), rgb("#e8d9b5"));
  g.box(at(o, 0, 0.62, 0.79, 0.34, 0.2, 0.02), rgb("#c8553d"));
  g.box(at(o, -0.7, 1.2, 0.55, 0.36, 0.18, 0.26), brass);
  g.box(at(o, -0.7, 1.3, 0.55, 0.3, 0.04, 0.2), rgb("#8a6c34"));
  g.box(at(o, 0.1, 1.15, 0.5, 0.8, 0.07, 0.12), rgb("#2b2826"));
  g.box(at(o, 0.3, 1.13, 0.5, 0.18, 0.12, 0.08), rgb("#4b3d31"));
  for (let k = 0; k < 3; k++) g.box(at(o, 0.75, 1.17 + k * 0.1, 0.6, 0.3, 0.1, 0.2), rgb(k % 2 ? "#6f7a46" : "#5d6a3e"));
  // A striped awning sloping down to the front, with a scalloped edge.
  const slope = Math.atan2(0.5, 1.85);
  const len = Math.hypot(0.5, 1.85) + 0.15;
  for (let k = 0; k < 6; k++) {
    const x = -1.0 + k * 0.4;
    const c = rgb(k % 2 ? "#efe3c8" : "#c8553d");
    g.box(at(rotateX(translate(clone(o), x, 2.72, 0.12), slope), 0, 0, 0, 0.4, 0.05, len), c);
    g.box(at(o, x, 2.36, 1.08, 0.4, 0.2, 0.03), c);
  }
  // Crossed guns on a board above the awning: the armory's sign.
  g.box(at(o, 0, 3.15, -0.72, 1.2, 0.46, 0.08), dark);
  for (const a of [-0.5, 0.5]) g.box(at(rotateZ(translate(clone(o), 0, 3.15, -0.66), a), 0, 0, 0, 0.75, 0.07, 0.03), brass, 0.35);
}

/** The upgrade bench: a workbench with a vise, tools on a pegboard and a blueprint under a lamp. */
function buildBench(g: Geo, o: Mat4): void {
  const wood = rgb("#7a5a3c");
  const dark = rgb("#43301f");
  const iron = rgb("#3a3d45");
  g.box(at(o, 0, 0.92, -0.1, 2.3, 0.1, 0.95), wood);
  for (const x of [-1.05, 1.05]) for (const z of [-0.5, 0.3]) g.box(at(o, x, 0.45, z, 0.12, 0.9, 0.12), dark);
  g.box(at(o, 0, 0.3, -0.1, 2.1, 0.06, 0.8), dark);
  // The pegboard behind, with tools hanging on it.
  for (const x of [-1.05, 1.05]) g.box(at(o, x, 1.25, -0.58, 0.1, 2.5, 0.1), dark);
  g.box(at(o, 0, 1.75, -0.6, 2.2, 1.1, 0.05), rgb("#8a6e4e"));
  const tools: [number, number, number, number, string][] = [[-0.8, 1.8, 0.05, 0.5, "#3a3d45"], [-0.55, 1.85, 0.3, 0.06, "#6b4128"], [-0.25, 1.7, 0.05, 0.6, "#3a3d45"], [0.1, 1.9, 0.22, 0.22, "#c9a45c"], [0.45, 1.75, 0.06, 0.45, "#6b4128"], [0.8, 1.8, 0.28, 0.06, "#3a3d45"]];
  for (const [x, y, w, h, c] of tools) g.box(at(o, x, y, -0.56, w, h, 0.04), rgb(c));
  // A vise on the right, a box of parts on the left.
  g.box(at(o, 0.85, 1.07, 0.25, 0.3, 0.2, 0.22), iron);
  g.box(at(o, 0.85, 1.2, 0.38, 0.4, 0.04, 0.04), iron);
  g.box(at(o, -0.8, 1.06, -0.2, 0.45, 0.18, 0.35), rgb("#6b5a3a"));
  for (let k = 0; k < 4; k++) g.box(at(o, -0.92 + k * 0.08, 1.17, -0.2, 0.05, 0.05, 0.05), rgb("#c9a45c"));
  // The blueprint, glowing faintly, and the lamp over it.
  g.box(at(rotateY(clone(o), 0.12), 0, 0.975, 0.05, 0.9, 0.01, 0.6), rgb("#7fb8e8"), 0.45);
  g.box(at(o, 0.35, 1.3, -0.45, 0.04, 0.7, 0.04), iron);
  g.box(at(o, 0.35, 1.65, -0.25, 0.04, 0.04, 0.45), iron);
  g.add(frustumTris(8, 0.4), scale(rotateX(translate(clone(o), 0.35, 1.68, -0.02), Math.PI), 0.15, 0.14, 0.15), rgb("#2f4a52"), 0, [0, 0.5, 0]);
  g.box(at(o, 0.35, 1.53, -0.02, 0.1, 0.03, 0.1), rgb("#ffe3a0"), 1);
}

/** The supply tent: an A-frame of canvas, a medic chest and a field radio in front. */
function buildSupply(g: Geo, o: Mat4): void {
  const canvas = rgb("#a59a7a");
  const dark = rgb("#4e3826");
  const lean = 0.62;
  for (const side of [-1, 1]) {
    const m = rotateZ(translate(clone(o), side * 0.62, 0.95, -0.25), side * lean);
    g.box(at(m, 0, 0, 0, 0.05, 2.25, 2.1), side < 0 ? canvas : shade(canvas, 0.88));
  }
  g.box(at(o, 0, 0.98, -1.3, 1.9, 1.9, 0.04), shade(canvas, 0.75));
  for (const z of [0.8, -1.3]) g.box(at(o, 0, 1.0, z, 0.08, 2.0, 0.08), dark);
  g.box(at(o, 0, 1.98, -0.25, 0.08, 0.08, 2.3), dark);
  // The medic chest, white with a red cross.
  g.box(at(o, -0.55, 0.3, 1.05, 0.7, 0.6, 0.5), rgb("#e8e2d0"));
  g.box(at(o, -0.55, 0.32, 1.31, 0.42, 0.12, 0.02), rgb("#c8352d"));
  g.box(at(o, -0.55, 0.32, 1.31, 0.12, 0.42, 0.02), rgb("#c8352d"));
  // The field radio on a crate, its aerial up and a light that blinks (drawn each frame).
  g.box(at(o, 0.55, 0.3, 1.05, 0.65, 0.6, 0.55), rgb("#7d5b3b"));
  g.box(at(o, 0.55, 0.78, 1.05, 0.5, 0.36, 0.32), rgb("#4f5a3e"));
  g.box(at(o, 0.55, 0.8, 1.22, 0.36, 0.2, 0.02), rgb("#2b2826"));
  g.box(at(o, 0.72, 1.4, 0.95, 0.025, 1.0, 0.025), rgb("#2b2826"));
  // Sacks heaped inside.
  for (let k = 0; k < 3; k++) g.add(blobTris(3, 6, mulberry32(k + 5), 0.3), scale(translate(clone(o), -0.4 + k * 0.4, 0.25, -0.8), 0.3, 0.3, 0.3), rgb(k % 2 ? "#94845f" : "#a08f6c"));
}

/** The wave clock: a wooden tower with a clock on both faces, a bell on top and a winch at its foot. */
function buildClockTower(g: Geo, o: Mat4): void {
  const wood = rgb("#5a4030");
  const dark = rgb("#3e2c20");
  const brass = rgb("#c9a45c");
  for (const x of [-0.55, 0.55]) for (const z of [-0.55, 0.55]) g.box(at(o, x, 2.6, z, 0.16, 5.2, 0.16), dark);
  g.box(at(o, 0, 1.1, 0, 1.1, 2.2, 1.1), wood);
  for (const y of [2.2, 4.4, 5.2]) g.box(at(o, 0, y, 0, 1.3, 0.12, 1.3), dark);
  g.box(at(o, 0, CLOCK_Y, 0, 1.08, 1.6, 1.08), shade(wood, 1.1));
  // A pointed roof over the bell.
  g.add(frustumTris(4, 0), scale(rotateY(translate(clone(o), 0, 5.26, 0), Math.PI / 4), 1.05, 0.9, 1.05), rgb("#5a3a34"), 0, [0, 0.3, 0]);
  g.add(frustumTris(10, 0.35), scale(translate(clone(o), 0, 4.5, 0), 0.24, 0.36, 0.24), brass, 0, [0, 0.4, 0]);
  // A clock face toward the fire and one toward the field. The hands are drawn every frame.
  for (const side of [1, -1]) {
    const face = rotateX(translate(clone(o), 0, CLOCK_Y, side * 0.55), side * Math.PI / 2);
    g.add(frustumTris(24, 1), scale(clone(face), 0.5, 0.06, 0.5), brass, 0, [0, 0.5, 0]);
    g.add(frustumTris(24, 1), scale(clone(face), 0.43, 0.08, 0.43), rgb("#f1e6c8"), 0.25, [0, 0.5, 0]);
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      const m = rotateZ(translate(clone(o), 0, CLOCK_Y, side * 0.635), a);
      g.box(at(m, 0, 0.34, 0, k % 3 ? 0.03 : 0.05, k % 3 ? 0.06 : 0.1, 0.01), rgb("#2a221c"));
    }
  }
  // The winch at the front: a drum and a crank handle.
  g.add(frustumTris(10, 1), scale(rotateZ(translate(clone(o), -0.3, 1.0, 0.7), Math.PI / 2), 0.18, 0.6, 0.18), dark, 0, [0, 0.5, 0]);
  g.box(at(o, 0.38, 1.0, 0.7, 0.06, 0.06, 0.06), brass);
  g.box(at(o, 0.42, 0.85, 0.7, 0.05, 0.3, 0.05), brass);
}

// ---- effects --------------------------------------------------------------------------

interface Particle {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  age: number; life: number;
  size: number; grow: number;
  c: Vec3; a: number;
  kind: number;
  add: boolean;
  drag: number;
  grav: number;
  rot: number;
  spin: number;
}

interface Beam { a: Vec3; b: Vec3; w: number; c: Vec3; age: number; life: number }
interface Decal { x: number; z: number; size: number; rot: number; c: Vec3; a: number; kind: number; born: number }
interface Light { x: number; y: number; z: number; r: number; c: Vec3; until: number; dur: number }
interface Floater { x: number; y: number; z: number; text: string; color: string; t0: number; big: boolean }

/** A light for one frame: lanterns, the fire, stations, power-ups. */
export interface FrameLight { x: number; y: number; z: number; r: number; c: Vec3 }

/** What the post pass lays over the frame: wounds, a greyer screen when low or down, a power-up's tint. */
export interface PostFx { hurt: number; low: number; dead: number; tint: Vec3; tintK: number }

/** A static mesh on the GPU, drawn while `shown()` says so. */
export interface Mesh { vao: WebGLVertexArrayObject; buf: WebGLBuffer; count: number; shown: () => boolean }

/**
 * The renderer without the game: WebGL setup, the passes, the effects and every model that moves.
 * `View` draws the game with it, and the asset gallery (gallery.ts) draws one model at a time.
 */
export class Stage {
  readonly canvas: HTMLCanvasElement;
  protected overlay: HTMLCanvasElement;
  protected o2d: CanvasRenderingContext2D;
  protected gl: WebGL2RenderingContext;
  private lit: Program;
  private ground: Program;
  private sky: Program;
  private part: Program;
  private beam: Program;
  private decalP: Program;
  private post: Program;
  /** Static meshes, drawn in order. */
  protected meshes: Mesh[] = [];
  private boxVao: WebGLVertexArrayObject;
  private instBuf: WebGLBuffer;
  /** This frame's instanced boxes: a 4×4 matrix, then colour and emission. */
  protected inst = new Float32Array(MAX_INST * INST_FLOATS);
  protected nInst = 0;
  private groundVao: WebGLVertexArrayObject;
  private emptyVao: WebGLVertexArrayObject;
  private partVao: WebGLVertexArrayObject;
  private partBuf: WebGLBuffer;
  private partData = new Float32Array(MAX_PART * 10);
  private beamVao: WebGLVertexArrayObject;
  private beamBuf: WebGLBuffer;
  private beamData = new Float32Array(MAX_BEAMS * 11);
  private decalVao: WebGLVertexArrayObject;
  private decalBuf: WebGLBuffer;
  private decalData = new Float32Array((MAX_DECALS + 200) * 9);
  private fbo: WebGLFramebuffer | null = null;
  private colorTex: WebGLTexture | null = null;
  private depthTex: WebGLTexture | null = null;
  protected fw = 0;
  protected fh = 0;
  protected dpr = 1;

  protected particles: Particle[] = [];
  protected beams: Beam[] = [];
  protected decals: Decal[] = [];
  protected lights: Light[] = [];
  /** Additive glows rebuilt every frame (eyes, lanterns, muzzles). */
  protected glows: { x: number; y: number; z: number; s: number; c: Vec3; a: number }[] = [];
  protected frameDecals: Decal[] = [];
  // Light uniforms, filled each frame (the shader reads only the first uNL).
  private lightPos = new Float32Array(MAX_LIGHTS * 4);
  private lightCol = new Float32Array(MAX_LIGHTS * 3);

  protected vp: Mat4 = identity();
  protected camM: Mat4 = identity();
  protected eyeV: Vec3 = [0, EYE, 0];
  /** White-out from a nuke, 0..1. */
  protected flash = 0;
  /**
   * The sky's clock, in ms. Clouds drift and stars twinkle by it, and in the game it only
   * runs while a wave is on: between waves the sky holds still.
   */
  protected skyT = 0;
  /** 0..1: the sun sinks and the sky deepens as a wave wears on, and recovers between waves. */
  protected dusk = 0;
  /** Fog density: the field's own, thinner in the gallery. */
  protected fog = FOG;
  /** Flame particles owed to the camp fire (it emits a steady stream). */
  private fireAcc = 0;
  private sun: Vec3;
  private lightDir: Vec3;
  private zcol = new Map<number, ZPalette>();
  private ro: ResizeObserver;
  private acid: { x0: number; z0: number; x1: number; z1: number; t0: number; ms: number }[] = [];
  private clouds: { x: number; z: number; until: number }[] = [];
  private gasAcc = 0;

  /** `clock` is the time effects are stamped with: the room's synced clock in the game. */
  constructor(
    root: HTMLElement,
    protected clock: () => number,
  ) {
    this.canvas = document.createElement("canvas");
    this.canvas.className = "hz-canvas";
    this.overlay = document.createElement("canvas");
    this.overlay.className = "hz-overlay";
    root.append(this.canvas, this.overlay);
    const gl = this.canvas.getContext("webgl2", { antialias: false, alpha: false, powerPreference: "high-performance" });
    if (!gl) throw new Error("WebGL2 unavailable");
    this.gl = gl;
    this.o2d = this.overlay.getContext("2d")!;

    this.sun = [0, 0, 0];
    this.lightDir = [0, 0, 0];
    this.placeSun();

    this.lit = program(gl, LIT_VS, LIT_FS);
    this.ground = program(gl, GROUND_VS, GROUND_FS);
    this.sky = program(gl, SKY_VS, SKY_FS);
    this.part = program(gl, PART_VS, PART_FS);
    this.beam = program(gl, BEAM_VS, BEAM_FS);
    this.decalP = program(gl, DECAL_VS, DECAL_FS);
    this.post = program(gl, POST_VS, POST_FS);

    // One unit box, instanced for every moving body part.
    const boxGeo = new Geo();
    boxGeo.box(identity(), WHITE);
    const bdata = new Float32Array(boxGeo.data);
    this.boxVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.boxVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, bdata, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 40, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 40, 12);
    this.instBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.inst.byteLength, gl.DYNAMIC_DRAW);
    for (let i = 0; i < 5; i++) {
      gl.enableVertexAttribArray(2 + i);
      gl.vertexAttribPointer(2 + i, 4, gl.FLOAT, false, INST_FLOATS * 4, i * 16);
      gl.vertexAttribDivisor(2 + i, 1);
    }

    // The ground: one big quad, shaded procedurally.
    this.groundVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.groundVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    const G = 600;
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-G, -G, G, -G, G, G, -G, -G, G, G, -G, G]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.emptyVao = gl.createVertexArray()!;

    const quad = new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]);
    const beamQuad = new Float32Array([0, -1, 1, -1, 1, 1, 0, -1, 1, 1, 0, 1]);
    const instanced = (corners: Float32Array, layout: number[], data: Float32Array): [WebGLVertexArrayObject, WebGLBuffer] => {
      const vao = gl.createVertexArray()!;
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, corners, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      const buf = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, data.byteLength, gl.DYNAMIC_DRAW);
      const stride = layout.reduce((a, b) => a + b, 0) * 4;
      let off = 0;
      layout.forEach((n, i) => {
        gl.enableVertexAttribArray(1 + i);
        gl.vertexAttribPointer(1 + i, n, gl.FLOAT, false, stride, off);
        gl.vertexAttribDivisor(1 + i, 1);
        off += n * 4;
      });
      return [vao, buf];
    };
    [this.partVao, this.partBuf] = instanced(quad, [4, 4, 2], this.partData);
    [this.beamVao, this.beamBuf] = instanced(beamQuad, [4, 4, 3], this.beamData);
    [this.decalVao, this.decalBuf] = instanced(quad, [4, 4, 1], this.decalData);
    gl.bindVertexArray(null);

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.canvas);
    this.resize();
  }

  destroy(): void {
    this.ro.disconnect();
    this.canvas.remove();
    this.overlay.remove();
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }

  private resize(): void {
    const gl = this.gl;
    this.dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const w = Math.max(1, Math.floor(this.canvas.clientWidth * this.dpr));
    const h = Math.max(1, Math.floor(this.canvas.clientHeight * this.dpr));
    this.overlay.width = Math.floor(this.canvas.clientWidth * this.dpr);
    this.overlay.height = Math.floor(this.canvas.clientHeight * this.dpr);
    if (w === this.fw && h === this.fh) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.fw = w;
    this.fh = h;
    if (this.colorTex) gl.deleteTexture(this.colorTex);
    if (this.depthTex) gl.deleteTexture(this.depthTex);
    if (this.fbo) gl.deleteFramebuffer(this.fbo);
    this.colorTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.depthTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.depthTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, w, h, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.colorTex, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.depthTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /** Put a static mesh on the GPU and draw it from now on, while `shown()` holds. */
  protected upload(geo: Geo, shown: () => boolean = () => true): Mesh {
    const gl = this.gl;
    const data = new Float32Array(geo.data);
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 40, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 40, 12);
    gl.enableVertexAttribArray(7);
    gl.vertexAttribPointer(7, 4, gl.FLOAT, false, 40, 24);
    gl.bindVertexArray(null);
    const mesh = { vao, buf, count: data.length / 10, shown };
    this.meshes.push(mesh);
    return mesh;
  }

  /** Drop every effect in flight: particles, beams, stains, flashes, acid and gas. */
  protected clearEffects(): void {
    this.particles.length = 0;
    this.beams.length = 0;
    this.decals.length = 0;
    this.lights.length = 0;
    this.acid.length = 0;
    this.clouds.length = 0;
    this.flash = 0;
  }

  /** Stop drawing a static mesh and free it. */
  protected drop(mesh: Mesh): void {
    const i = this.meshes.indexOf(mesh);
    if (i >= 0) this.meshes.splice(i, 1);
    this.gl.deleteVertexArray(mesh.vao);
    this.gl.deleteBuffer(mesh.buf);
  }

  // ---- effects API (called by the game) ------------------------------------------------------

  tracer(from: Vec3 | number[], to: Vec3 | number[], w: Weapon): void {
    if (w.tracerWidth <= 0) return;
    const rail = w.id === 8;
    this.beams.push({ a: [from[0], from[1], from[2]], b: [to[0], to[1], to[2]], w: w.tracerWidth, c: rgb(w.tracer), age: 0, life: rail ? 0.5 : w.id === 5 ? 0.18 : 0.07 });
    if (rail) {
      for (let i = 0; i < 40; i++) {
        const k = Math.random();
        this.spark(from[0] + (to[0] - from[0]) * k, from[1] + (to[1] - from[1]) * k, from[2] + (to[2] - from[2]) * k, rgb("#9ff6ff"), 0.6, 0.12);
      }
    }
    this.light(from[0], from[1], from[2], w.tracer, rail ? 14 : 7, rail ? 160 : 60);
  }

  light(x: number, y: number, z: number, color: string, r: number, ms: number): void {
    const now = this.clock();
    this.lights.push({ x, y, z, r, c: shade(rgb(color), 2.2), until: now + ms, dur: ms });
    if (this.lights.length > 24) this.lights.shift();
  }

  protected spark(x: number, y: number, z: number, c: Vec3, speed: number, life: number): void {
    this.emit({
      x, y, z, vx: (Math.random() - 0.5) * speed, vy: Math.random() * speed, vz: (Math.random() - 0.5) * speed,
      life, size: 0.06, grow: 0, c, a: 1, kind: 0, add: true, drag: 1, grav: 0,
    });
  }

  protected emit(p: Partial<Particle> & { x: number; y: number; z: number }): void {
    if (this.particles.length >= MAX_PART) return;
    this.particles.push({
      vx: 0, vy: 0, vz: 0, age: 0, life: 1, size: 0.2, grow: 0, c: WHITE, a: 1, kind: 0, add: false, drag: 0, grav: 0,
      rot: Math.random() * 6.28, spin: 0, ...p,
    });
  }

  dust(x: number, y: number, z: number): void {
    for (let i = 0; i < 5; i++) {
      this.emit({
        x, y, z, vx: (Math.random() - 0.5) * 2, vy: Math.random() * 1.6, vz: (Math.random() - 0.5) * 2,
        life: 0.5 + Math.random() * 0.4, size: 0.12, grow: 0.5, c: rgb("#b8a48a"), a: 0.6, drag: 2.5, grav: 1,
      });
    }
  }

  /** Ink spatter where a round lands in a zombie. */
  splash(x: number, y: number, z: number, n: number): void {
    for (let i = 0; i < n; i++) {
      this.emit({
        x, y, z, vx: (Math.random() - 0.5) * 4, vy: Math.random() * 3, vz: (Math.random() - 0.5) * 4,
        life: 0.5 + Math.random() * 0.4, size: 0.07 + Math.random() * 0.08, grow: -0.05,
        c: Math.random() < 0.3 ? rgb("#8e2c3a") : rgb("#24172a"), a: 1, kind: 2, drag: 1.5, grav: 9,
      });
    }
  }

  /** A zombie falls apart into ink and ash. */
  burstInk(x: number, z: number, size: number): void {
    for (let i = 0; i < 26; i++) {
      this.emit({
        x: x + (Math.random() - 0.5) * 0.5 * size, y: (0.4 + Math.random() * 1.3) * size, z: z + (Math.random() - 0.5) * 0.5 * size,
        vx: (Math.random() - 0.5) * 5, vy: 1 + Math.random() * 4, vz: (Math.random() - 0.5) * 5,
        life: 0.6 + Math.random() * 0.6, size: (0.1 + Math.random() * 0.14) * size, grow: -0.08,
        c: Math.random() < 0.25 ? rgb("#8e2c3a") : rgb("#1e1424"), a: 1, kind: 2, drag: 1.2, grav: 10,
      });
    }
    for (let i = 0; i < 10; i++) {
      this.emit({
        x: x + (Math.random() - 0.5) * size, y: Math.random() * 1.6 * size, z: z + (Math.random() - 0.5) * size,
        vx: (Math.random() - 0.5) * 0.6, vy: 0.6 + Math.random() * 0.8, vz: (Math.random() - 0.5) * 0.6,
        life: 1.6 + Math.random(), size: 0.25 * size, grow: 0.5, c: rgb("#8a8090"), a: 0.45, drag: 0.6, grav: -0.1,
      });
    }
  }

  decal(x: number, z: number, kind: number, size: number): void {
    const c = kind === 2 ? rgb("#1c1418") : Math.random() < 0.3 ? rgb("#5a1c28") : rgb("#1e1424");
    this.decals.push({ x, z, size, rot: Math.random() * 6.28, c, a: kind === 2 ? 0.75 : 0.85, kind, born: this.clock() });
    if (this.decals.length > MAX_DECALS) this.decals.shift();
  }

  /** A glob of acid in flight from a spitter. */
  spitAcid(x0: number, z0: number, x1: number, z1: number, ms: number): void {
    this.acid.push({ x0, z0, x1, z1, t0: this.clock(), ms });
  }

  /** A bloater's cloud, hanging over (x, z) until `until`. */
  gas(x: number, z: number, until: number): void {
    this.clouds.push({ x, z, until });
    for (let i = 0; i < 30; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.random() * 1.2;
      this.emit({
        x: x + Math.cos(a) * r, y: 1 + Math.random(), z: z + Math.sin(a) * r, vx: Math.cos(a) * 3, vy: Math.random() * 1.5, vz: Math.sin(a) * 3,
        life: 0.8 + Math.random() * 0.6, size: 0.4 + Math.random() * 0.4, grow: 1.2, c: rgb(Math.random() < 0.5 ? "#b0c86a" : "#c89ac8"),
        a: 0.55, kind: 0, drag: 2.5, grav: 0,
      });
    }
  }

  /** An acid glob landed: the game plays its splat. */
  protected onSplat(_x: number, _z: number): void {}

  /** Acid globs arcing through the air and splashing down; bloater clouds drifting. */
  protected drawHazards(now: number, dt: number): void {
    const green = rgb("#9dff4a");
    this.acid = this.acid.filter((a) => {
      const u = (now - a.t0) / a.ms;
      if (u >= 1) {
        for (let i = 0; i < 14; i++) {
          this.emit({
            x: a.x1, y: 0.15, z: a.z1, vx: (Math.random() - 0.5) * 5, vy: 1 + Math.random() * 2.5, vz: (Math.random() - 0.5) * 5,
            life: 0.4 + Math.random() * 0.4, size: 0.08 + Math.random() * 0.08, grow: -0.05, c: green, a: 1, kind: 2, drag: 1.5, grav: 9,
          });
        }
        this.decals.push({ x: a.x1, z: a.z1, size: 1.6, rot: Math.random() * 6.28, c: rgb("#3e5a1c"), a: 0.7, kind: 1, born: now });
        if (this.decals.length > MAX_DECALS) this.decals.shift();
        this.onSplat(a.x1, a.z1);
        return false;
      }
      const d = Math.hypot(a.x1 - a.x0, a.z1 - a.z0);
      const x = a.x0 + (a.x1 - a.x0) * u;
      const z = a.z0 + (a.z1 - a.z0) * u;
      const y = 1.6 * (1 - u) + 0.1 * u + 4 * (1 + d * 0.18) * u * (1 - u);
      this.glows.push({ x, y, z, s: 0.35, c: green, a: 1 });
      if (Math.random() < 0.5) {
        this.emit({ x, y, z, vx: 0, vy: 0, vz: 0, life: 0.3, size: 0.12, grow: -0.2, c: green, a: 0.8, kind: 0, add: true, drag: 0, grav: 2 });
      }
      return true;
    });
    this.clouds = this.clouds.filter((c) => c.until > now);
    this.gasAcc += dt * 14;
    while (this.gasAcc > 1) {
      this.gasAcc--;
      for (const c of this.clouds) {
        const a = Math.random() * Math.PI * 2;
        const r = Math.sqrt(Math.random()) * GAS_R;
        this.emit({
          x: c.x + Math.cos(a) * r, y: 0.3 + Math.random() * 1.2, z: c.z + Math.sin(a) * r, vx: (Math.random() - 0.5) * 0.4, vy: 0.2 + Math.random() * 0.3,
          vz: (Math.random() - 0.5) * 0.4, life: 1.2 + Math.random() * 0.8, size: 0.6 + Math.random() * 0.5, grow: 0.5,
          c: rgb(Math.random() < 0.5 ? "#a8c060" : "#b890c0"), a: 0.35, kind: 0, drag: 0.5, grav: 0,
        });
      }
    }
    for (const c of this.clouds) this.frameDecals.push({ x: c.x, z: c.z, size: GAS_R * 2, rot: 0, c: rgb("#7a9a3a"), a: 0.22, kind: 0, born: 0 });
  }

  flame(from: Vec3 | number[], dir: number[], range: number, mine: boolean): void {
    for (let i = 0; i < (mine ? 4 : 3); i++) {
      const s = 0.18;
      const vx = dir[0] + (Math.random() - 0.5) * s;
      const vy = dir[1] + (Math.random() - 0.5) * s;
      const vz = dir[2] + (Math.random() - 0.5) * s;
      const sp = range * (2.4 + Math.random() * 0.8);
      this.emit({
        x: from[0], y: from[1], z: from[2], vx: vx * sp, vy: vy * sp + 0.5, vz: vz * sp, life: 0.32 + Math.random() * 0.12,
        size: 0.12, grow: 2.6, c: Math.random() < 0.5 ? rgb("#ff8a3d") : rgb("#ffcf6b"), a: 0.9, add: true, drag: 3.2, grav: -2,
      });
    }
    if (Math.random() < 0.4) {
      this.emit({
        x: from[0] + dir[0] * range * 0.6, y: from[1] + dir[1] * range * 0.6 + 0.3, z: from[2] + dir[2] * range * 0.6,
        vx: (Math.random() - 0.5), vy: 1.2, vz: (Math.random() - 0.5), life: 1.2, size: 0.4, grow: 1.4, c: rgb("#3a2e36"), a: 0.35, drag: 1, grav: -0.4,
      });
    }
    this.light(from[0] + dir[0] * 3, from[1], from[2] + dir[2] * 3, "#ff8a3d", 9, 70);
  }

  smoke(x: number, y: number, z: number): void {
    this.emit({ x, y, z, life: 0.6, size: 0.1, grow: 0.5, c: rgb("#9a8e96"), a: 0.4, drag: 1, grav: -0.3 });
    this.emit({ x, y, z, life: 0.08, size: 0.25, c: rgb("#ffb36b"), a: 0.9, add: true });
  }

  explosion(x: number, y: number, z: number): void {
    for (let i = 0; i < 34; i++) {
      const a = Math.random() * 6.28;
      const e = Math.random() * 1.4;
      const sp = 3 + Math.random() * 7;
      this.emit({
        x, y, z, vx: Math.cos(a) * Math.cos(e) * sp, vy: Math.sin(e) * sp, vz: Math.sin(a) * Math.cos(e) * sp,
        life: 0.35 + Math.random() * 0.3, size: 0.5, grow: 2.2, c: Math.random() < 0.5 ? rgb("#ff7a2a") : rgb("#ffd27a"), a: 1, add: true, drag: 3,
      });
    }
    for (let i = 0; i < 18; i++) {
      this.emit({
        x: x + (Math.random() - 0.5) * 2, y: y + Math.random(), z: z + (Math.random() - 0.5) * 2,
        vx: (Math.random() - 0.5) * 2, vy: 1.5 + Math.random() * 2, vz: (Math.random() - 0.5) * 2,
        life: 1.6 + Math.random(), size: 0.9, grow: 1.6, c: rgb("#3b3040"), a: 0.55, drag: 1.2, grav: -0.3,
      });
    }
    for (let i = 0; i < 20; i++) this.spark(x, y, z, rgb("#ffe0a0"), 14, 0.5);
    this.light(x, y + 1, z, "#ff9a4a", 18, 450);
    this.decal(x, z, 2, 2.6);
  }

  /** Coins jump off the shop counter: the pool was spent. */
  /** Coins jump off the counter of the station where something was bought. */
  purchase(cost: number, st: StationDef): void {
    // A small burst that grows with the price, but a buying spree must not bury the counter.
    let coins = 0;
    for (const p of this.particles) if (p.kind === 1) coins++;
    const n = Math.min(Math.max(8, Math.min(40, Math.round(Math.log10(1 + cost) * 6))), Math.max(0, 120 - coins));
    const lift = st.id === Station.Armory ? 1.3 : 1.05;
    const [x, , z] = stationPoint(st, st.id === Station.Armory ? -0.7 : 0, 0, st.id === Station.Supply ? 1.1 : 0.4);
    const [fx, , fz] = stationPoint(st, 0, 0, 1);
    const ox = fx - st.x;
    const oz = fz - st.z;
    for (let i = 0; i < n; i++) {
      const out = 0.5 + Math.random() * 1.5;
      this.emit({
        x: x + (Math.random() - 0.5) * 0.3, y: lift, z: z + (Math.random() - 0.5) * 0.3,
        vx: (Math.random() - 0.5) * 2.5 + ox * out, vy: 2.5 + Math.random() * 2.5, vz: (Math.random() - 0.5) * 2.5 + oz * out,
        life: 1.2 + Math.random() * 0.6, size: 0.07, c: rgb(["#ffd36b", "#e8b84a", "#fff0b0"][i % 3]), a: 1, kind: 1,
        drag: 0.6, grav: 9, spin: (Math.random() - 0.5) * 20,
      });
    }
    this.light(x, lift + 0.3, z, "#ffd27a", 8, 500);
  }

  /** Chain lightning: jagged bolts between zombies. */
  arcs(segs: number[][]): void {
    const c = rgb("#9fd8ff");
    for (const s of segs.slice(0, 40)) {
      let a: Vec3 = [s[0], s[1], s[2]];
      const n = 5;
      for (let i = 1; i <= n; i++) {
        const k = i / n;
        const j = i === n ? 0 : 0.45;
        const b: Vec3 = [
          s[0] + (s[3] - s[0]) * k + (Math.random() - 0.5) * j,
          s[1] + (s[4] - s[1]) * k + (Math.random() - 0.5) * j,
          s[2] + (s[5] - s[2]) * k + (Math.random() - 0.5) * j,
        ];
        this.beams.push({ a, b, w: 0.07, c, age: 0, life: 0.16 });
        a = b;
      }
      for (let i = 0; i < 5; i++) this.spark(s[3], s[4], s[5], c, 5, 0.25);
    }
    const last = segs[segs.length - 1];
    if (last) this.light(last[3], last[4], last[5], "#9fd8ff", 10, 140);
  }

  /** A blast round: the body bursts in a ring of fire. */
  blast(x: number, z: number, r: number): void {
    const n = 18;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.3;
      const sp = r * (3.2 + Math.random());
      this.emit({
        x, y: 0.6 + Math.random() * 0.6, z, vx: Math.cos(a) * sp, vy: 0.5 + Math.random(), vz: Math.sin(a) * sp,
        life: 0.3 + Math.random() * 0.15, size: 0.35, grow: 1.4, c: Math.random() < 0.5 ? rgb("#ff6b3a") : rgb("#ffc46b"), a: 1, add: true, drag: 4,
      });
    }
    for (let i = 0; i < 5; i++) {
      this.emit({
        x: x + (Math.random() - 0.5), y: 0.5 + Math.random(), z: z + (Math.random() - 0.5),
        vx: (Math.random() - 0.5), vy: 1 + Math.random(), vz: (Math.random() - 0.5),
        life: 1.2 + Math.random() * 0.6, size: 0.6, grow: 1.2, c: rgb("#3b3040"), a: 0.45, drag: 1.2, grav: -0.3,
      });
    }
    this.light(x, 1.2, z, "#ff8a4a", r * 3, 220);
    this.decal(x, z, 2, r * 0.8);
  }

  /** A nuke: the screen whites out. */
  nuke(): void {
    this.flash = 1;
  }

  /** Sun and light direction for the current dusk. */
  protected placeSun(): void {
    const sunA = -0.9;
    const sunE = 0.11 - 0.07 * this.dusk;
    this.sun = norm([Math.cos(sunA) * Math.cos(sunE), Math.sin(sunE), Math.sin(sunA) * Math.cos(sunE)]);
    this.lightDir = norm([Math.cos(sunA), 0.75 - 0.3 * this.dusk, Math.sin(sunA)]);
  }

  // ---- the frame --------------------------------------------------------------------------

  /** Start a frame seen from `cam` (camera to world, the eye at its translation): sets the view and clears this frame's bodies. */
  protected begin(cam: Mat4): void {
    this.camM = cam;
    this.eyeV = [cam[12], cam[13], cam[14]];
    const view = invert(cam) ?? identity();
    this.vp = mul(perspective(FOV, this.fw / this.fh, NEAR, FAR), view);
    this.nInst = 0;
    this.glows.length = 0;
    this.frameDecals.length = 0;
  }

  /** Whether the frame buffers are up (they come with the first size). */
  protected get ready(): boolean {
    return this.fbo !== null;
  }

  /**
   * Draw the frame begun with `begin()`: sky, ground, static meshes, this frame's boxes, decals,
   * particles and glows, beams, then the post pass to the screen. `fixed` are this frame's lights;
   * the passing flashes are added to them.
   */
  protected render(now: number, fixed: FrameLight[], fx: PostFx): void {
    const gl = this.gl;
    if (!this.fbo) return;
    const cam = this.camM;
    const inv = invert(this.vp) ?? identity();

    // Lights: the frame's own and the transient flashes. The shader takes MAX_LIGHTS, so the
    // ones that reach nearest the eye win.
    const all = fixed;
    for (const l of this.lights) {
      if (l.until <= now) continue;
      all.push({ x: l.x, y: l.y, z: l.z, r: l.r, c: shade(l.c, (l.until - now) / l.dur) });
    }
    const reachOf = (l: { x: number; y: number; z: number; r: number }) => Math.sqrt(dist2(l, this.eyeV)) - l.r;
    const lights = all.length > MAX_LIGHTS ? all.sort((a, b) => reachOf(a) - reachOf(b)).slice(0, MAX_LIGHTS) : all;
    // The shader stops at uNL, so entries past the last light can keep old values.
    const L = this.lightPos;
    const LC = this.lightCol;
    lights.forEach((l, i) => {
      L.set([l.x, l.y, l.z, l.r], i * 4);
      LC.set(l.c, i * 3);
    });

    const common = (p: Program) => {
      gl.useProgram(p.prog);
      gl.uniformMatrix4fv(p.u("uVP"), false, this.vp);
      gl.uniform3fv(p.u("uCam"), this.eyeV);
      gl.uniform3fv(p.u("uSun"), this.sun);
      gl.uniform3fv(p.u("uLightDir"), this.lightDir);
      gl.uniform1f(p.u("uFog"), this.fog);
      gl.uniform1f(p.u("uTime"), now % 1e6);
      gl.uniform1f(p.u("uDusk"), this.dusk);
      gl.uniform4fv(p.u("uL"), L);
      gl.uniform3fv(p.u("uLC"), LC);
      gl.uniform1i(p.u("uNL"), lights.length);
    };

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.fw, this.fh);
    gl.depthMask(true);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // Sky.
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    common(this.sky);
    gl.uniformMatrix4fv(this.sky.u("uInv"), false, inv);
    gl.uniform1f(this.sky.u("uSky"), this.skyT);
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Opaque world.
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.CULL_FACE);
    common(this.ground);
    gl.bindVertexArray(this.groundVao);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    common(this.lit);
    gl.vertexAttrib4f(2, 1, 0, 0, 0);
    gl.vertexAttrib4f(3, 0, 1, 0, 0);
    gl.vertexAttrib4f(4, 0, 0, 1, 0);
    gl.vertexAttrib4f(5, 0, 0, 0, 1);
    gl.vertexAttrib4f(6, 1, 1, 1, 0);
    for (const m of this.meshes) {
      if (!m.shown()) continue;
      gl.bindVertexArray(m.vao);
      gl.drawArrays(gl.TRIANGLES, 0, m.count);
    }

    if (this.nInst) {
      gl.bindVertexArray(this.boxVao);
      gl.vertexAttrib4f(7, 1, 1, 1, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.inst, 0, this.nInst * INST_FLOATS);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 36, this.nInst);
    }

    // Ground decals: shadows and ink.
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    // Persistent decals first, then this frame's shadows, up to the buffer's room.
    const cap = MAX_DECALS + 200;
    const nd = Math.min(this.decals.length + this.frameDecals.length, cap);
    if (nd) {
      let i = 0;
      for (const list of [this.decals, this.frameDecals]) {
        for (let k = 0; k < list.length && i < nd; k++, i++) {
          const d = list[k];
          const fade = d.born ? Math.max(0, 1 - (now - d.born) / 90000) : 1;
          this.decalData.set([d.x, d.z, d.size, d.rot, d.c[0], d.c[1], d.c[2], d.a * fade, d.kind], i * 9);
        }
      }
      common(this.decalP);
      gl.bindVertexArray(this.decalVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.decalBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.decalData, 0, nd * 9);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, nd);
    }

    // Particles: blended first, then the additive glows.
    const right: Vec3 = [cam[0], cam[1], cam[2]];
    const up: Vec3 = [cam[4], cam[5], cam[6]];
    const drawParts = (add: boolean) => {
      let n = 0;
      const pd = this.partData;
      for (const p of this.particles) {
        if (p.add !== add || n >= MAX_PART) continue;
        const k = p.age / p.life;
        const fade = add ? 1 - k : Math.min(1, (1 - k) * 2.5);
        pd.set([p.x, p.y, p.z, Math.max(0.01, p.size + p.grow * p.age), p.c[0], p.c[1], p.c[2], p.a * fade, p.kind, p.rot], n * 10);
        n++;
      }
      if (add) {
        for (const g of this.glows) {
          if (n >= MAX_PART) break;
          pd.set([g.x, g.y, g.z, g.s, g.c[0], g.c[1], g.c[2], g.a, 0, 0], n * 10);
          n++;
        }
      }
      if (!n) return;
      common(this.part);
      gl.uniform3fv(this.part.u("uRight"), right);
      gl.uniform3fv(this.part.u("uUp"), up);
      gl.uniform1f(this.part.u("uAdd"), add ? 1 : 0);
      gl.bindVertexArray(this.partVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, pd, 0, n * 10);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, n);
    };
    drawParts(false);
    gl.blendFunc(gl.ONE, gl.ONE);
    drawParts(true);

    const nb = Math.min(this.beams.length, MAX_BEAMS);
    if (nb) {
      for (let i = 0; i < nb; i++) {
        const b = this.beams[i];
        const k = 1 - b.age / b.life;
        this.beamData.set([b.a[0], b.a[1], b.a[2], b.w * (0.6 + 0.4 * k), b.b[0], b.b[1], b.b[2], k, b.c[0], b.c[1], b.c[2]], i * 11);
      }
      common(this.beam);
      gl.bindVertexArray(this.beamVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.beamBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.beamData, 0, nb * 11);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, nb);
    }
    gl.depthMask(true);
    gl.disable(gl.BLEND);

    // Post to the screen.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.fw, this.fh);
    gl.disable(gl.DEPTH_TEST);
    gl.useProgram(this.post.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
    gl.uniform1i(this.post.u("uColor"), 0);
    gl.uniform1f(this.post.u("uTime"), now % 1e6);
    gl.uniform1f(this.post.u("uHurt"), fx.hurt);
    gl.uniform1f(this.post.u("uLow"), fx.low);
    gl.uniform1f(this.post.u("uDead"), fx.dead);
    gl.uniform1f(this.post.u("uFlash"), this.flash);
    gl.uniform3fv(this.post.u("uTint"), fx.tint);
    gl.uniform1f(this.post.u("uTintK"), fx.tintK);
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.activeTexture(gl.TEXTURE0);
  }

  protected updateEffects(now: number, dt: number): void {
    const ps = this.particles;
    for (let i = ps.length - 1; i >= 0; i--) {
      const p = ps[i];
      p.age += dt;
      if (p.age >= p.life) {
        ps[i] = ps[ps.length - 1];
        ps.pop();
        continue;
      }
      const drag = Math.exp(-p.drag * dt);
      p.vx *= drag;
      p.vz *= drag;
      p.vy = p.vy * drag - p.grav * dt;
      if (p.kind === 1) {
        // Paper flutters as it falls.
        p.vx += Math.sin(p.age * 7 + p.rot) * 6 * dt;
        p.vz += Math.cos(p.age * 5 + p.rot) * 6 * dt;
        p.vy = Math.max(p.vy, -1.2);
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      p.rot += p.spin * dt;
      if (p.y < 0.02 && p.grav > 0) {
        p.y = 0.02;
        p.vy = 0;
        p.vx *= 0.5;
        p.vz *= 0.5;
        if (p.kind === 1 || p.kind === 3) p.spin = 0;
      }
    }
    for (let i = this.beams.length - 1; i >= 0; i--) {
      this.beams[i].age += dt;
      if (this.beams[i].age >= this.beams[i].life) this.beams.splice(i, 1);
    }
    this.lights = this.lights.filter((l) => l.until > now);
    this.flash = Math.max(0, this.flash - dt * 1.2);
  }

  // ---- bodies ---------------------------------------------------------------------------------

  push(m: Mat4, c: Vec3, e = 0): void {
    if (this.nInst >= MAX_INST) return;
    const o = this.nInst++ * INST_FLOATS;
    this.inst.set(m, o);
    this.inst[o + 16] = c[0];
    this.inst[o + 17] = c[1];
    this.inst[o + 18] = c[2];
    this.inst[o + 19] = e;
  }

  protected colorsOf(z: ZView): ZPalette {
    const key = z.id * 16 + z.kind;
    let c = this.zcol.get(key);
    if (!c || this.zcol.size > 600) {
      if (this.zcol.size > 600) this.zcol.clear();
      const def = ZOMBIES[z.kind];
      const h = (z.id * 2654435761) >>> 0;
      const cloth = rgb(def.cloth[h % def.cloth.length]);
      const look = zombieLook(z.id);
      c = { skin: rgb(def.skin[(h >>> 8) % def.skin.length]), cloth, pants: rgb(look.pants), eyes: rgb(def.eyes), hair: rgb(look.hairC), look };
      this.zcol.set(key, c);
    }
    return c;
  }

  drawZombie(z: ZView, now: number, rise: number): void {
    const def = ZOMBIES[z.kind];
    if (!def) return;
    const dx = z.x - this.eyeV[0];
    const dz = z.z - this.eyeV[2];
    const dist = Math.hypot(dx, dz);
    if (dist > 260) return;
    const pal = this.colorsOf(z);
    const look = pal.look;
    const s = def.size * look.h;
    let fall = 0;
    let sink = 0;
    let dark = 0;
    if (z.dying) {
      const t = (now - z.dying) / 1000;
      fall = Math.min(1, t / 0.45);
      sink = Math.max(0, t - 1.1) * 0.8 * s;
      dark = Math.min(1, t * 0.9);
    }
    const tint = (c: Vec3): Vec3 => {
      let o = c;
      if (z.flash > 0) o = mixc(o, WHITE, z.flash * 0.65);
      if (dark) o = mixc(o, INK, dark);
      return o;
    };
    const root = rotateY(translate(identity(), z.x, rise - sink, z.z), -z.yaw);
    if (fall) rotateX(root, fall * fall * (z.kind === ZKind.Crawler ? 0.3 : 1.5));
    const sw = Math.sin(z.phase);
    const k = z.kind;
    const runner = k === ZKind.Runner;
    const brute = k === ZKind.Brute;
    const crawler = k === ZKind.Crawler;
    const wide = brute || k === ZKind.Ram ? 1.3 : k === ZKind.Bloater ? 1.55 : runner ? 0.85 : k === ZKind.Screamer ? 0.75 : 1;
    const hip = (def.hip ?? 0.95) * s;
    const still = z.dying ? 0 : 1;
    // Legs: striding, or dragged behind a crawler.
    for (const side of [-1, 1]) {
      const swing = crawler ? -1.45 + side * sw * 0.15 : side * sw * (runner ? 0.8 : 0.5) * still;
      const m = rotateX(translate(clone(root), side * 0.13 * s * wide, hip, 0), swing);
      this.push(at(m, 0, -0.45 * s, 0, 0.17 * s * wide, 0.9 * s, 0.2 * s), tint(pal.pants));
    }
    // Torso, swaying as it walks.
    const bob = Math.abs(Math.cos(z.phase)) * 0.05 * s;
    const tm = rotateZ(rotateX(translate(clone(root), 0, hip + bob, 0), -def.lean - z.attack * 0.15), sw * 0.07);
    this.push(at(tm, 0, 0.33 * s, 0, 0.46 * s * wide, 0.66 * s, 0.27 * s), tint(pal.cloth));
    // Head, lolling (a screamer's is thrown back, mouth open).
    const tilt = k === ZKind.Screamer ? -0.45 - 0.15 * Math.sin(now / 160) : def.lean * 0.4;
    const hm = rotateX(rotateZ(translate(clone(tm), 0, 0.66 * s, 0), Math.sin(z.phase * 0.5 + z.id) * 0.18), tilt);
    this.push(at(hm, 0, 0.15 * s, 0, 0.27 * s, 0.3 * s, 0.27 * s), tint(pal.skin));
    if (look.jaw && k !== ZKind.Screamer) {
      // A jaw hanging loose below a gaping mouth.
      this.push(at(hm, 0, 0.03 * s, -0.135 * s, 0.13 * s, 0.1 * s, 0.02 * s), tint(INK));
      this.push(at(hm, 0, -0.035 * s, -0.1 * s, 0.17 * s, 0.05 * s, 0.1 * s), tint(shade(pal.skin, 0.85)));
    } else {
      const mouth = k === ZKind.Screamer ? 0.12 : 0.045;
      this.push(at(hm, 0, 0.06 * s, -0.135 * s, 0.13 * s, mouth * s, 0.02 * s), tint(INK));
    }
    // Hair: none, a tuft, long and lank, or cropped. Rams wear a helmet instead.
    if (look.hair && k !== ZKind.Ram) {
      const hc = tint(pal.hair);
      if (look.hair === 1) this.push(at(hm, 0.07 * s, 0.32 * s, 0.03 * s, 0.1 * s, 0.07 * s, 0.12 * s), hc);
      else if (look.hair === 2) this.push(at(hm, 0, 0.2 * s, 0.07 * s, 0.3 * s, 0.36 * s, 0.17 * s), hc);
      else this.push(at(hm, 0, 0.31 * s, 0.01 * s, 0.285 * s, 0.05 * s, 0.285 * s), hc);
    }
    // A torn, darker patch on the shirt.
    this.push(at(tm, 0.08 * s, 0.22 * s, -0.135 * s, 0.18 * s, 0.22 * s, 0.01 * s), tint(shade(pal.cloth, 0.6)));
    this.dressZombie(z, k, s, wide, tm, hm, tint, now);
    if (!z.dying) {
      for (const side of [-1, 1]) this.push(at(hm, side * 0.065 * s, 0.18 * s, -0.14 * s, 0.06 * s, 0.035 * s, 0.02 * s), pal.eyes, 1);
      const eye = apply(hm, 0, 0.18 * s, -0.16 * s);
      // Bigger with distance so the eyes read through the fog before the bodies do.
      const glow = 0.07 + dist * 0.009;
      this.glows.push({ x: eye[0], y: eye[1], z: eye[2], s: glow, c: pal.eyes, a: Math.min(1.6, 0.2 + dist / 45) });
    }
    // Arms: reaching forward (runners swing them back, crawlers haul themselves along, screamers throw them up), raking when they attack.
    const reach = runner ? -0.5 : brute ? 0.6 : k === ZKind.Ram ? 0.9 : crawler ? 2.0 : k === ZKind.Screamer ? 2.7 : 1.3;
    const swing = runner ? 0.9 : crawler ? 0.4 : 0.12;
    const thick = brute || k === ZKind.Ram ? 1.4 : k === ZKind.Bloater ? 1.25 : 1;
    for (const side of [-1, 1]) {
      const rake = 2.1 + Math.sin(now / 85 + side) * 0.7;
      const base = reach + (runner || crawler ? -side * sw * swing : Math.sin(z.phase * 0.5 + side) * swing);
      const a = base + (rake - base) * z.attack;
      const am = rotateZ(rotateX(translate(clone(tm), side * 0.3 * s * wide, 0.6 * s, 0), a), side * (k === ZKind.Screamer ? 0.5 : 0.1));
      if (side === look.arm) {
        // A torn sleeve and a stump where an arm was.
        this.push(at(am, 0, -0.08 * s, 0, 0.15 * s * thick, 0.16 * s, 0.15 * s * thick), tint(pal.cloth));
        this.push(at(am, 0, -0.18 * s, 0, 0.11 * s * thick, 0.06 * s, 0.11 * s * thick), tint(shade(pal.skin, 0.6)));
        continue;
      }
      this.push(at(am, 0, -0.32 * s, 0, 0.13 * s * thick, 0.66 * s, 0.13 * s * thick), tint(side < 0 ? pal.skin : shade(pal.skin, 0.92)));
    }
    if (!z.dying || fall < 1) this.frameDecals.push({ x: z.x, z: z.z, size: def.r * 1.7, rot: 0, c: INK, a: 0.35, kind: 0, born: 0 });
  }

  /** What sets each special kind apart: a spitter's acid sack, a bloater's belly, plates and helmets. */
  protected dressZombie(z: ZView, k: number, s: number, wide: number, tm: Mat4, hm: Mat4, tint: (c: Vec3) => Vec3, now: number): void {
    if (k === ZKind.Spitter) {
      const swell = 1 + 0.25 * z.attack + 0.06 * Math.sin(now / 200 + z.id);
      this.push(at(hm, 0, -0.03 * s, -0.11 * s, 0.24 * s * swell, 0.17 * s * swell, 0.17 * s * swell), tint(rgb("#8fd14a")), 0.35);
      this.push(at(tm, 0, 0.62 * s, -0.05 * s, 0.2 * s, 0.1 * s, 0.2 * s), tint(rgb("#6fa83a")), 0.2);
    } else if (k === ZKind.Bloater) {
      this.push(at(tm, 0, 0.24 * s, -0.16 * s, 0.6 * s, 0.56 * s, 0.4 * s), tint(rgb("#c49aa8")));
      for (const [x, y] of [[-0.18, 0.36], [0.16, 0.14], [0.05, 0.42], [-0.08, 0.08]]) {
        this.push(at(tm, x * s, y * s, -0.37 * s, 0.09 * s, 0.09 * s, 0.04 * s), tint(rgb("#ffd36b")), 0.5);
      }
    } else if (k === ZKind.Ram) {
      const iron = tint(rgb("#4a4e56"));
      this.push(at(hm, 0, 0.2 * s, -0.04 * s, 0.34 * s, 0.24 * s, 0.38 * s), iron);
      this.push(at(hm, 0, 0.12 * s, -0.2 * s, 0.3 * s, 0.08 * s, 0.04 * s), tint(rgb("#2e3036")));
      for (const side of [-1, 1]) this.push(at(tm, side * 0.3 * s * wide, 0.62 * s, 0, 0.26 * s, 0.14 * s, 0.34 * s), iron);
    } else if (k === ZKind.Armoured) {
      const steel = tint(rgb("#7a808a"));
      this.push(at(tm, 0, 0.36 * s, -0.02 * s, 0.52 * s, 0.5 * s, 0.33 * s), steel);
      this.push(at(tm, 0, 0.36 * s, -0.19 * s, 0.06 * s, 0.46 * s, 0.01 * s), tint(rgb("#5a606a")));
      for (const side of [-1, 1]) this.push(at(tm, side * 0.3 * s, 0.62 * s, 0, 0.22 * s, 0.12 * s, 0.32 * s), steel);
    } else if (k === ZKind.Screamer && !z.dying) {
      // The call: a pale pulse that swells and fades.
      const t = ((now + z.id * 137) % 1400) / 1400;
      const head = apply(hm, 0, 0.1 * s, -0.12 * s);
      this.glows.push({ x: head[0], y: head[1], z: head[2], s: 0.3 + t * 1.6, c: rgb("#f4e6ff"), a: 0.5 * (1 - t) });
      this.frameDecals.push({ x: z.x, z: z.z, size: 1 + t * 4, rot: 0, c: rgb("#e8d8ff"), a: 0.18 * (1 - t), kind: 0, born: 0 });
    }
  }

  drawSurvivor(r: Survivor): void {
    const alive = (r.flags & PFlag.Alive) !== 0;
    const coat = rgb(r.color);
    const root = rotateY(translate(identity(), r.x, r.y, r.z), -r.yaw);
    if (!alive) translate(rotateX(root, 1.5), 0, 0.15, 0);
    const legs = rgb("#2a2a33");
    for (const side of [-1, 1]) {
      const m = rotateX(translate(clone(root), side * 0.12, 0.92, 0), side * Math.sin(r.phase) * 0.6);
      this.push(at(m, 0, -0.45, 0, 0.16, 0.9, 0.18), legs);
    }
    const tm = translate(clone(root), 0, 0.92, 0);
    this.push(at(tm, 0, 0.32, 0, 0.46, 0.64, 0.28), shade(coat, 0.75));
    this.push(at(tm, 0, 0.6, -0.02, 0.5, 0.1, 0.32), coat);
    const hm = translate(clone(tm), 0, 0.66, 0);
    this.push(at(hm, 0, 0.14, 0, 0.25, 0.28, 0.25), rgb("#d8b89a"));
    this.push(at(hm, 0, 0.3, 0, 0.5, 0.04, 0.5), rgb("#2a2420"));
    this.push(at(hm, 0, 0.38, 0, 0.28, 0.14, 0.28), rgb("#2a2420"));
    const aim = Math.PI / 2 + (alive ? r.pitch : 0);
    for (const side of [-1, 1]) {
      const am = rotateY(rotateX(translate(clone(tm), side * 0.28, 0.56, 0), aim), side * 0.25);
      this.push(at(am, 0, -0.28, 0, 0.12, 0.56, 0.12), shade(coat, 0.85));
    }
    const gm = rotateX(translate(clone(tm), 0.05, 0.5, -0.45), r.pitch);
    const w = WEAPONS[r.weapon] ?? WEAPONS[0];
    for (const p of w.model) this.push(at(gm, p.p[0] * 1.2, p.p[1] * 1.2, p.p[2] * 1.2, p.s[0] * 1.2, p.s[1] * 1.2, p.s[2] * 1.2), rgb(p.c), p.e ?? 0);
    if (r.muzzle > 0) {
      const mz = apply(gm, w.muzzle[0] * 1.2, w.muzzle[1] * 1.2, w.muzzle[2] * 1.2);
      this.glows.push({ x: mz[0], y: mz[1], z: mz[2], s: 0.5 * r.muzzle, c: rgb(w.tracer), a: 1 });
    }
    this.frameDecals.push({ x: r.x, z: r.z, size: 0.75, rot: 0, c: INK, a: 0.35, kind: 0, born: 0 });
  }

  /** The wave clock's hands on both faces, in the tower's frame `o`. `hand` is the minute hand's turn. */
  drawClockHands(o: Mat4, hand: number): void {
    const ink = rgb("#2a221c");
    for (const side of [1, -1]) {
      // Seen from its own side, each face runs clockwise.
      const hands: [number, number, number, number][] = [
        [hand / 12, 0.22, 0.05, 0.645],
        [hand, 0.33, 0.03, 0.655],
      ];
      for (const [a, len, wid, z] of hands) {
        const m = rotateZ(translate(clone(o), 0, CLOCK_Y, side * z), -side * a);
        this.push(at(m, 0, len / 2, 0, wid, len, 0.015), ink);
      }
      this.push(at(o, 0, CLOCK_Y, side * 0.665, 0.06, 0.06, 0.02), rgb("#c9a45c"));
    }
  }

  /** The camp fire's flames over the pit at the origin. */
  drawFire(now: number, dt: number): void {
    const f = 0.8 + 0.2 * Math.sin(now * 0.021) * Math.sin(now * 0.009 + 2);
    this.glows.push({ x: 0, y: 0.45, z: 0, s: 1.5 * f, c: rgb("#ff8a3d"), a: 0.8 });
    this.glows.push({ x: 0, y: 0.75, z: 0, s: 0.8 * f, c: rgb("#ffd27a"), a: 0.7 });
    this.fireAcc += dt * 26;
    while (this.fireAcc > 1) {
      this.fireAcc--;
      const a = Math.random() * Math.PI * 2;
      const r = Math.random() * 0.35;
      this.emit({
        x: Math.cos(a) * r, y: 0.2, z: Math.sin(a) * r, vx: (Math.random() - 0.5) * 0.3, vy: 1.2 + Math.random() * 1.2, vz: (Math.random() - 0.5) * 0.3,
        life: 0.35 + Math.random() * 0.35, size: 0.22 + Math.random() * 0.12, grow: -0.35, c: rgb(Math.random() < 0.5 ? "#ff8a3d" : "#ffc27a"),
        a: 0.9, kind: 0, add: true, drag: 0.5, grav: -0.5,
      });
      if (Math.random() < 0.08) this.spark(0, 0.5, 0, rgb("#ffd27a"), 1.6, 1.4);
    }
  }

  /** The supply tent's field radio blinks while a mortar strike can be called in. `o` is the tent's frame. */
  drawRadioLight(o: Mat4, now: number): void {
    if (Math.floor(now / 600) % 2 !== 0) return;
    const [x, y, z] = apply(o, 0.72, 1.92, 0.95);
    this.glows.push({ x, y, z, s: 0.18, c: rgb("#ff5a4a"), a: 0.9 });
  }

  /** A witch's totem or an engineer's machine. `aim` turns a turret's head. */
  drawGearPiece(g: { kind: number; x: number; z: number; left: number }, now: number, dt: number, aim: number): void {
    const def = GEAR[g.kind];
    if (!def) return;
    const c = rgb(def.color);
    const fade = Math.min(1, g.left / 3);
    const o = translate(identity(), g.x, 0, g.z);
    if (g.kind <= Gear.War) {
      // A carved pole with a glowing head and a ring on the ground showing its reach.
      this.push(at(o, 0, 0.7, 0, 0.16, 1.4, 0.16), rgb("#4a3a30"));
      this.push(at(rotateY(clone(o), now / 900), 0, 1.25, 0, 0.32, 0.08, 0.32), shade(c, 0.6));
      this.push(at(rotateY(clone(o), now / 600), 0, 1.55, 0, 0.22, 0.22, 0.22), c, 0.9);
      this.glows.push({ x: g.x, y: 1.55, z: g.z, s: 0.7 + 0.15 * Math.sin(now / 200), c, a: 0.8 * fade });
      this.frameDecals.push({ x: g.x, z: g.z, size: def.r * 2, rot: 0, c, a: 0.12 * fade, kind: 0, born: 0 });
    } else if (g.kind === Gear.Turret) {
      const metal = rgb("#3d4a52");
      for (let k = 0; k < 3; k++) {
        const leg = rotateX(rotateY(clone(o), (k * Math.PI * 2) / 3), -0.35);
        this.push(at(leg, 0, 0.45, 0, 0.06, 0.95, 0.06), rgb("#2a2420"));
      }
      const head = rotateY(translate(clone(o), 0, 1.0, 0), -aim);
      this.push(at(head, 0, 0, 0, 0.34, 0.24, 0.46), metal);
      this.push(at(head, 0, 0.02, -0.42, 0.07, 0.07, 0.5), rgb("#1f2427"));
      this.push(at(head, 0, 0.16, 0.05, 0.36, 0.05, 0.3), c);
    } else if (g.kind === Gear.Flame) {
      this.push(at(o, 0, 0.06, 0, 1.1, 0.12, 1.1), rgb("#3a3230"));
      for (let k = 0; k < 4; k++) {
        const a = (k / 4) * Math.PI * 2 + 0.4;
        this.push(at(o, Math.cos(a) * 0.4, 0.2, Math.sin(a) * 0.4, 0.1, 0.18, 0.1), rgb("#5a4a40"));
      }
      this.glows.push({ x: g.x, y: 0.4, z: g.z, s: 1.4, c, a: 0.5 * fade });
      this.frameDecals.push({ x: g.x, z: g.z, size: def.r * 2, rot: 0, c, a: 0.16 * fade, kind: 0, born: 0 });
      if (Math.random() < dt * 40) {
        const a = Math.random() * Math.PI * 2;
        const r = Math.random() * def.r;
        this.emit({
          x: g.x + Math.cos(a) * r, y: 0.1, z: g.z + Math.sin(a) * r, vx: 0, vy: 1.6 + Math.random(), vz: 0, life: 0.4 + Math.random() * 0.3,
          size: 0.25 + Math.random() * 0.2, grow: -0.3, c: rgb(Math.random() < 0.5 ? "#ff8a3d" : "#ffc27a"), a: 0.9, kind: 0, add: true, drag: 0.5, grav: -0.5,
        });
      }
    } else if (g.kind === Gear.Tesla) {
      this.push(at(o, 0, 0.15, 0, 0.6, 0.3, 0.6), rgb("#3a3d45"));
      this.push(at(o, 0, 1.0, 0, 0.16, 1.6, 0.16), rgb("#6a5a40"));
      for (let k = 0; k < 4; k++) this.push(at(o, 0, 0.5 + k * 0.35, 0, 0.34, 0.06, 0.34), rgb("#c9a45c"));
      this.push(at(o, 0, 2.05, 0, 0.3, 0.3, 0.3), c, 1);
      this.glows.push({ x: g.x, y: 2.05, z: g.z, s: 0.8 + 0.3 * Math.random(), c, a: 0.9 * fade });
    }
  }

  /** One barricade across a gap or gate, `hp` 0..1: planks fall away as it is battered, splinters when broken. */
  drawBarricade(g: Gate, hp: number): void {
    const wood = [rgb("#8a6a48"), rgb("#6e5034"), rgb("#7d5b3b")];
    const m = rotateY(translate(identity(), g.x, 0, g.z), Math.atan2(-g.tz, g.tx));
    const len = g.half * 2 + 0.3;
    // Two posts that stay, then up to six planks.
    for (const sd of [-1, 1]) this.push(at(m, sd * g.half, 0.75, 0, 0.16, 1.5, 0.16), rgb("#4e3826"));
    const n = hp <= 0 ? 0 : Math.ceil(hp * 6);
    for (let k = 0; k < 6; k++) {
      const tilt = Math.sin(g.id * 7.1 + k * 3.3) * 0.08;
      if (k < n) {
        if (k < 4) this.push(at(rotateZ(translate(clone(m), 0, 0.3 + k * 0.33, 0.04), tilt), 0, 0, 0, len, 0.22, 0.07), wood[(k + g.id) % 3]);
        else this.push(at(rotateZ(translate(clone(m), 0, 0.75, -0.06), k === 4 ? 0.42 : -0.42), 0, 0, 0, len * 0.95, 0.2, 0.07), wood[(k + g.id + 1) % 3]);
      } else if (k < 4) {
        // Splintered stubs where a plank was.
        for (const sd of [-1, 1]) this.push(at(rotateZ(translate(clone(m), sd * (g.half - 0.25), 0.3 + k * 0.33, 0.04), sd * 0.5 + tilt), 0, 0, 0, 0.4, 0.16, 0.06), wood[k % 3]);
      }
    }
  }

  /** A sentry turret at (x, z), aimed at `aim`, last fired at `fired`. */
  drawSentry(x: number, z: number, aim: number, fired: number, now: number): void {
    const metal = rgb("#3d4a52");
    const brass = rgb("#c9a45c");
    const base = translate(identity(), x, 0, z);
    for (let k = 0; k < 3; k++) {
      const leg = rotateX(rotateY(clone(base), (k / 3) * Math.PI * 2), 0.45);
      this.push(at(leg, 0, 0.45, 0, 0.07, 1.0, 0.07), rgb("#2a2420"));
    }
    const since = now - fired;
    const recoil = since < 120 ? (1 - since / 120) * 0.08 : 0;
    const head = rotateY(translate(clone(base), 0, 1.3, 0), -aim);
    this.push(at(head, 0, 0, 0, 0.42, 0.3, 0.52), metal);
    this.push(at(head, 0, 0.17, 0, 0.44, 0.05, 0.54), brass);
    this.push(at(head, 0, 0.02, -0.5 + recoil, 0.08, 0.08, 0.6), rgb("#1f2427"));
    // A glowing eye; brighter while it is shooting.
    const hot = since < 400 ? 1 : 0.4;
    this.push(at(head, 0.12, 0.05, -0.27, 0.08, 0.06, 0.02), rgb("#ff7a5a"), hot);
    if (since < 60) {
      const mz = apply(head, 0, 0.02, -0.85);
      this.glows.push({ x: mz[0], y: mz[1], z: mz[2], s: 0.35, c: rgb("#ffd27a"), a: 1 });
    }
    this.frameDecals.push({ x, z, size: 0.9, rot: 0, c: INK, a: 0.3, kind: 0, born: 0 });
  }

  /** A power-up waiting on the field: a spinning token under a pillar of light. */
  drawPickup(p: { kind: number; x: number; z: number; id: number }, now: number): void {
    const def = POWERS[p.kind];
    if (!def) return;
    const c = rgb(def.color);
    const y = 1.0 + Math.sin(now / 300 + p.id) * 0.15;
    const m = rotateY(translate(identity(), p.x, y, p.z), now / 400 + p.id);
    rotateZ(m, 0.6);
    this.push(at(m, 0, 0, 0, 0.42, 0.42, 0.42), c, 0.9);
    this.push(at(m, 0, 0, 0, 0.5, 0.12, 0.12), shade(c, 0.6), 0.4);
    this.glows.push({ x: p.x, y, z: p.z, s: 1.1, c, a: 0.55 + 0.2 * Math.sin(now / 120) });
    this.beams.push({ a: [p.x, 0, p.z], b: [p.x, 14, p.z], w: 0.18, c, age: 0, life: 0.02 });
    this.frameDecals.push({ x: p.x, z: p.z, size: 1.1, rot: 0, c: shade(c, 0.4), a: 0.4, kind: 0, born: 0 });
  }

  /** A weapon's model in the frame `m` (gun space). Spinning parts turn by `spin` round the barrel axis. */
  drawWeapon(m: Mat4, w: Weapon, spin: number): void {
    // Spinning parts turn round the barrel axis, which runs through the muzzle.
    const axis = w.muzzle[1];
    const spun = rotateZ(translate(clone(m), 0, axis, 0), spin);
    for (const p of w.model) {
      if (p.spin) this.push(at(spun, p.p[0], p.p[1] - axis, p.p[2], p.s[0], p.s[1], p.s[2]), rgb(p.c), p.e ?? 0);
      else this.push(at(m, p.p[0], p.p[1], p.p[2], p.s[0], p.s[1], p.s[2]), rgb(p.c), p.e ?? 0);
    }
  }

  /** The flash at a weapon's muzzle, `f` 1..0 as it fades: a six-pointed star of fire and a tongue thrown forward, turned by `rot`. */
  drawMuzzleFlash(m: Mat4, w: Weapon, f: number, rot: number): void {
    const p = apply(m, w.muzzle[0], w.muzzle[1], w.muzzle[2]);
    const big = w.id === 2 || w.id === 5 || w.id === 8 ? 1.6 : 1;
    this.glows.push({ x: p[0], y: p[1], z: p[2], s: 0.16 * big * (0.6 + f), c: rgb(w.tracer), a: f });
    const hot = mixc(rgb(w.tracer), WHITE, 0.45);
    const star = rotateZ(translate(clone(m), w.muzzle[0], w.muzzle[1], w.muzzle[2] - 0.02 * big), rot);
    for (let k = 0; k < 3; k++) this.push(at(rotateZ(clone(star), (k * Math.PI) / 3), 0, 0, 0, 0.014 * big, 0.17 * big * f, 0.006), hot, 1);
    this.push(at(star, 0, 0, -0.06 * big * f, 0.035 * big * f, 0.035 * big * f, 0.13 * big * f), hot, 1);
    if (f > 0.85) this.light(p[0], p[1], p[2], w.tracer, 7, 50);
  }
}

/** The game's view: the stage seen through a player's eyes, with the HUD marks on top. */
export class View extends Stage {
  private floaters: Floater[] = [];
  private gunM: Mat4 = identity();
  private sway = { x: 0, y: 0, yaw: 0, pitch: 0 };
  private swap = 0;
  private barrelRot = 0;
  private flashRot = 0;
  private barrelRate = 0;
  private clockHand = 0;
  /** Eases the sky's clock between still (0) and running (1), so it never jumps. */
  private skyRate = 0;
  private duskWave = -1;
  private duskSize = 1;

  constructor(
    private game: Game,
    root: HTMLElement,
  ) {
    super(root, () => game.net.now());
    // Static scenery, merged into one mesh, then the base's pieces, each drawn once the team has built it.
    this.upload(buildScenery());
    this.upload(buildPalisade(), () => BASE.palisade);
    this.upload(buildSteps(), () => BASE.steps);
    this.upload(buildNest(), () => BASE.nest);
  }

  protected override onSplat(x: number, z: number): void {
    this.game.audio.play("splat", this.game.volumeAt(x, z));
  }

  muzzle(): Vec3 {
    const w = this.game.weapon;
    const p = apply(this.gunM, w.muzzle[0], w.muzzle[1], w.muzzle[2]);
    return [p[0], p[1], p[2]];
  }

  floater(x: number, y: number, z: number, text: string, color: string, big: boolean): void {
    this.floaters.push({ x, y, z, text, color, t0: this.game.net.now(), big });
    if (this.floaters.length > 60) this.floaters.shift();
  }

  /** After you fire: a puff of smoke at the muzzle and, for guns that have them, a spent case flicked out to the right. */
  shotFx(w: Weapon): void {
    this.flashRot = Math.random() * Math.PI;
    if (w.fire === Kind.Flame) return;
    const mz = this.muzzle();
    const o = apply(this.gunM, 0, 0, 0);
    const fwd = apply(this.gunM, 0, 0, -1);
    const fx = fwd[0] - o[0], fy = fwd[1] - o[1], fz = fwd[2] - o[2];
    const fl = Math.hypot(fx, fy, fz) || 1;
    if (w.id !== 7 || Math.random() < 0.35) {
      this.emit({
        x: mz[0], y: mz[1], z: mz[2], vx: (fx / fl) * 0.8, vy: 0.35, vz: (fz / fl) * 0.8,
        life: 0.55 + Math.random() * 0.3, size: 0.03, grow: 0.28, c: rgb("#b8aeb4"), a: 0.28, drag: 2.5, grav: -0.5,
      });
    }
    if (w.fire !== Kind.Hitscan || w.id === 8) return;
    const port = apply(this.gunM, 0.04, 0.03, w.id === 2 ? -0.02 : 0.02);
    const right = apply(this.gunM, 1, 0, 0);
    const rx = right[0] - o[0], ry = right[1] - o[1], rz = right[2] - o[2];
    const rl = Math.hypot(rx, ry, rz) || 1;
    const sp = 2.2 + Math.random() * 1.2;
    this.emit({
      x: port[0], y: port[1], z: port[2],
      vx: (rx / rl) * sp + (Math.random() - 0.5) * 0.6, vy: (ry / rl) * sp + 1.6 + Math.random(), vz: (rz / rl) * sp + (Math.random() - 0.5) * 0.6,
      life: 1.1, size: w.id === 2 ? 0.022 : 0.014, grow: 0, c: rgb(w.id === 2 ? "#b0402c" : "#d9b45a"), a: 1, kind: 3, drag: 0.4, grav: 9.8,
      rot: Math.random() * 6, spin: (Math.random() < 0.5 ? -1 : 1) * (14 + Math.random() * 10),
    });
  }

  /** Advance the sky's clock and dusk: both move only while a wave is on. */
  private updateSky(dt: number): void {
    const w = this.game.world;
    const wave = w.phase === Phase.Wave;
    this.skyRate += ((wave ? 1 : 0) - this.skyRate) * Math.min(1, dt * 0.8);
    if (this.skyRate < 1e-3 && !wave) this.skyRate = 0;
    this.skyT = (this.skyT + dt * 1000 * this.skyRate) % 1e6;
    let target = 0;
    if (wave) {
      const id = w.run * 65536 + w.wave;
      if (id !== this.duskWave) {
        this.duskWave = id;
        this.duskSize = Math.max(1, w.left);
      }
      target = Math.max(0, Math.min(1, 1 - w.left / this.duskSize));
    }
    const before = this.dusk;
    this.dusk += (target - this.dusk) * Math.min(1, dt * (target > this.dusk ? 0.4 : 0.2));
    if (Math.abs(this.dusk - before) > 1e-4) this.placeSun();
  }

  private buffTint(now: number): { c: Vec3; k: number } {
    const b = this.game.world.buffs;
    // The power-up with the most time left colours the edges, pulsing as it runs out.
    let best = -1;
    let left = 0;
    for (let i = 0; i < 3; i++) {
      const l = b[i] - now;
      if (l > left) {
        left = l;
        best = i;
      }
    }
    if (best < 0) return { c: [0, 0, 0], k: 0 };
    const color = POWERS[[1, 2, 4][best]].color;
    const pulse = left < 3000 ? 0.5 + 0.5 * Math.sin(now / 90) : 1;
    return { c: rgb(color), k: 0.35 * pulse };
  }

  // ---- the frame --------------------------------------------------------------------------

  draw(now: number, dt: number): void {
    const game = this.game;
    if (!this.ready) return;
    const me = game.me;

    // Camera: yaw/pitch from the player, with shake and a tilt when down.
    const shake = game.shake * 0.02;
    const yaw = me.yaw + (Math.random() - 0.5) * shake;
    const pitch = me.pitch + (Math.random() - 0.5) * shake;
    const eye = game.eye();
    const cam = rotateX(rotateY(translate(identity(), eye[0], eye[1], eye[2]), -yaw), pitch);
    if (!me.alive) rotateZ(cam, 0.35);
    this.begin(cam);

    this.updateGun(now, dt);
    this.updateEffects(now, dt);
    this.floaters = this.floaters.filter((f) => now - f.t0 < 1100);
    this.updateSky(dt);

    // Instances: zombies, survivors, the gun, the clock hands.
    for (const z of game.zviews.values()) this.drawZombie(z, now, game.riseOffset(z));
    for (const s of game.survivors.values()) if (game.net.peers.has(s.id)) this.drawSurvivor(s);
    this.drawClock(now, dt);
    this.drawCamp(now, dt);
    this.drawSentries(now);
    this.drawBarricades();
    this.drawHazards(now, dt);
    this.drawGear(now, dt);
    this.drawPickups(now);
    if (me.alive) this.drawGun();
    for (const [x, z] of LANTERNS) {
      const f = 0.8 + 0.2 * Math.sin(now * 0.013 + x) * Math.sin(now * 0.007 + z);
      this.glows.push({ x: x + 0.52, y: 2.12, z, s: 0.9, c: rgb("#ffb46a"), a: 0.55 * f });
    }
    for (const g of game.grenades) this.glows.push({ x: g.x, y: g.y, z: g.z, s: 0.35, c: rgb("#ffb36b"), a: 1 });
    for (const sh of game.shells) {
      const left = (sh.t - now) / 1000;
      if (left < 0.7) {
        const y = left * 60;
        this.beams.push({ a: [sh.x, y + 6, sh.z], b: [sh.x, y, sh.z], w: 0.12, c: rgb("#ffd27a"), age: 0, life: 0.02 });
      }
    }

    // Lights: the camp's lanterns, fire and stations, and power-ups. The flashes are added by render().
    const all: FrameLight[] = [];
    for (const [x, z] of LANTERNS) {
      const f = 0.85 + 0.15 * Math.sin(now * 0.011 + x * 3);
      all.push({ x: x + 0.52, y: 2.1, z, r: 11, c: shade(rgb("#ffb46a"), 1.1 * f) });
    }
    const fire = 0.85 + 0.15 * Math.sin(now * 0.017) * Math.sin(now * 0.0071 + 1);
    all.push({ x: 0, y: 0.9, z: 0, r: 9, c: shade(rgb("#ff9a4a"), 1.4 * fire) });
    const armory = STATIONS[Station.Armory];
    const [ax, , az] = stationPoint(armory, 0, 0, 1.3);
    all.push({ x: ax, y: 2.0, z: az, r: 6, c: shade(rgb("#ffcf8a"), 0.6 + (now - game.boughtAt < 1500 ? 0.8 : 0)) });
    const [bx, , bz] = stationPoint(STATIONS[Station.Bench], 0.35, 0, 0.1);
    all.push({ x: bx, y: 1.4, z: bz, r: 4, c: shade(rgb("#ffe3a0"), 0.7) });
    if (game.canWind) {
      const [cx, , cz] = stationPoint(STATIONS[Station.Clock], 0, 0, 1.2);
      all.push({ x: cx, y: CLOCK_Y, z: cz, r: 6, c: shade(rgb("#ffe3a0"), 0.5 + 0.2 * Math.sin(now / 250)) });
    }
    for (const p of game.world.pickups) {
      all.push({ x: p.x, y: 1.4, z: p.z, r: 7, c: shade(rgb(POWERS[p.kind]?.color ?? "#ffffff"), 1.3 + 0.4 * Math.sin(now / 150)) });
    }

    const tint = this.buffTint(now);
    this.render(now, all, {
      hurt: game.hurt,
      low: me.alive ? Math.max(0, 1 - me.hp / (game.maxHp * 0.35)) : 0,
      dead: me.alive ? 0 : 1,
      tint: tint.c,
      tintK: tint.k,
    });
    this.drawOverlay(now);
  }

  /** The hands of the wave clock: they spin once someone winds it, and it glows while it waits. */
  private drawClock(now: number, dt: number): void {
    const w = this.game.world;
    const st = STATIONS[Station.Clock];
    const counting = w.phase === Phase.Break && w.phaseEnd > 0;
    this.clockHand += dt * (counting ? 14 : 0.25);
    this.drawClockHands(rotateY(translate(identity(), st.x, 0, st.z), st.rot), this.clockHand);
    if (this.game.canWind) {
      const [x, , z] = stationPoint(st, 0, 0, 0.8);
      this.glows.push({ x, y: CLOCK_Y, z, s: 1.3, c: rgb("#ffe3a0"), a: 0.16 + 0.08 * Math.sin(now / 250) });
    }
  }

  /** The camp fire's flames, the radio's blinking light and the glow under the station you are at. */
  private drawCamp(now: number, dt: number): void {
    this.drawFire(now, dt);
    const sup = STATIONS[Station.Supply];
    this.drawRadioLight(rotateY(translate(identity(), sup.x, 0, sup.z), sup.rot), now);
    // The station you can use glows on the ground under it.
    const st = this.game.focusStation;
    if (st) {
      const [x, , z] = stationPoint(st, 0, 0, 0.6);
      this.frameDecals.push({ x, z, size: st.reach * 1.1, rot: 0, c: rgb("#ffd27a"), a: 0.22 + 0.06 * Math.sin(now / 200), kind: 0, born: 0 });
    }
  }

  /** Witches' totems and engineers' machines. */
  private drawGear(now: number, dt: number): void {
    for (const g of this.game.world.gear) this.drawGearPiece(g, now, dt, this.game.turretAim.get(g.id) ?? 0);
  }

  /** Barricades in the gaps and gates that are built. */
  private drawBarricades(): void {
    const w = this.game.world;
    for (const g of GATES) if (gateBuilt(g, w.upgrades)) this.drawBarricade(g, w.gates[g.id] ?? 1);
  }

  /** The team's sentry turrets around the camp. */
  private drawSentries(now: number): void {
    const n = Math.min(6, this.game.world.upgrades[Up.Sentry] ?? 0);
    for (let i = 0; i < n; i++) {
      const [x, z] = sentryPos(i);
      const v = this.game.sentries[i];
      this.drawSentry(x, z, v.aim, v.fired, now);
    }
  }

  /** Power-ups waiting on the field. */
  private drawPickups(now: number): void {
    for (const p of this.game.world.pickups) this.drawPickup(p, now);
  }

  private updateGun(now: number, dt: number): void {
    const game = this.game;
    const g = game.gun;
    const me = game.me;
    // The minigun's barrels spin up with the trigger and run down after.
    const w = game.weapon;
    const target = w.spin && g.spin > 0 ? 38 * Math.min(1, g.spin / w.spin) : 0;
    this.barrelRate += (target - this.barrelRate) * Math.min(1, dt * (target > this.barrelRate ? 6 : 1.5));
    this.barrelRot = (this.barrelRot + this.barrelRate * dt) % (Math.PI * 2);
    // Sway lags behind the view.
    const dyaw = me.yaw - this.sway.yaw;
    const dpitch = me.pitch - this.sway.pitch;
    this.sway.yaw = me.yaw;
    this.sway.pitch = me.pitch;
    this.sway.x += (Math.max(-0.06, Math.min(0.06, -dyaw * 0.6)) - this.sway.x) * Math.min(1, dt * 10);
    this.sway.y += (Math.max(-0.06, Math.min(0.06, -dpitch * 0.6)) - this.sway.y) * Math.min(1, dt * 10);
    const swapping = g.swapEnd > now ? (g.swapEnd - now) / 380 : 0;
    this.swap += (swapping - this.swap) * Math.min(1, dt * 20);
    let reload = 0;
    if (g.reloadEnd > now) {
      const k = (now - g.reloadStart) / (g.reloadEnd - g.reloadStart);
      reload = Math.sin(Math.min(1, Math.max(0, k)) * Math.PI);
    }
    const bobK = Math.min(1, me.speed / 6);
    const bx = Math.cos(me.bob) * 0.018 * bobK;
    const by = Math.abs(Math.sin(me.bob)) * 0.022 * bobK;
    const kick = g.kick;
    const m = translate(clone(this.camM), 0.16 + bx + this.sway.x, -0.16 - by + this.sway.y - reload * 0.06 - this.swap * 0.2, -0.38 + kick * 0.04);
    rotateX(m, kick * 0.12 - reload * 0.8);
    rotateZ(m, reload * 0.5);
    rotateY(m, 0.05);
    // Held small and close, like a painting of a gun rather than a wall.
    scale(m, 0.55, 0.55, 0.55);
    this.gunM = m;
  }

  private drawGun(): void {
    const game = this.game;
    const w = game.weapon;
    const m = this.gunM;
    this.drawWeapon(m, w, this.barrelRot);
    // Hands in fingerless gloves of your colour.
    const coat = rgb(game.color);
    this.push(at(m, 0, -0.085, 0.07, 0.075, 0.08, 0.09), rgb("#d8b89a"));
    this.push(at(m, 0, -0.1, 0.12, 0.08, 0.05, 0.05), shade(coat, 0.8));
    const front = Math.min(-0.16, w.muzzle[2] * 0.5);
    this.push(at(m, -0.01, -0.065, front, 0.08, 0.07, 0.08), rgb("#d8b89a"));
    if (game.gun.flash > 0 && w.fire !== Kind.Flame) this.drawMuzzleFlash(m, w, game.gun.flash, this.flashRot);
  }

  // ---- the 2D overlay ---------------------------------------------------------------------------

  private project(x: number, y: number, z: number): [number, number] | null {
    const p = apply(this.vp, x, y, z);
    if (p[3] <= 0.05) return null;
    const w = this.overlay.width;
    const h = this.overlay.height;
    return [((p[0] / p[3]) * 0.5 + 0.5) * w, (1 - ((p[1] / p[3]) * 0.5 + 0.5)) * h];
  }

  private drawOverlay(now: number): void {
    const c = this.o2d;
    const game = this.game;
    const W = this.overlay.width;
    const H = this.overlay.height;
    const k = this.dpr;
    c.clearRect(0, 0, W, H);
    c.textAlign = "center";
    c.textBaseline = "middle";

    // Teammates: names and health, through the fog.
    for (const r of game.survivors.values()) {
      if (!game.net.peers.has(r.id)) continue;
      const alive = (r.flags & PFlag.Alive) !== 0;
      const p = this.project(r.x, r.y + (alive ? 2.25 : 0.8), r.z);
      if (!p) continue;
      const d = Math.hypot(r.x - this.eyeV[0], r.z - this.eyeV[2]);
      c.globalAlpha = Math.max(0.55, 1 - d / 120);
      c.font = `600 ${12 * k}px ui-rounded, system-ui, sans-serif`;
      c.fillStyle = "rgba(20,14,24,0.6)";
      const role = ROLES[r.role];
      const label = alive ? `${role ? role.glyph + " " : ""}${r.name}` : `✚ ${r.name} is down`;
      const tw = c.measureText(label).width + 10 * k;
      c.fillRect(p[0] - tw / 2, p[1] - 9 * k, tw, 16 * k);
      c.fillStyle = alive ? r.color : "#ff8a8a";
      c.fillText(label, p[0], p[1]);
      if (alive) {
        const bw = 44 * k;
        c.fillStyle = "rgba(20,14,24,0.7)";
        c.fillRect(p[0] - bw / 2, p[1] + 9 * k, bw, 3 * k);
        c.fillStyle = r.hp / r.maxHp > 0.35 ? "#cfe8a0" : "#ff7070";
        c.fillRect(p[0] - bw / 2, p[1] + 9 * k, (bw * Math.max(0, r.hp)) / Math.max(1, r.maxHp), 3 * k);
      }
      c.globalAlpha = 1;
    }

    // Station names float over them nearby; the one in reach lights up with its key.
    c.font = `700 ${12 * k}px ui-rounded, system-ui, sans-serif`;
    for (const sp of game.spots) {
      const d = Math.hypot(sp.x - this.eyeV[0], sp.z - this.eyeV[2]);
      if (d > 20 || (!sp.station && !sp.prompt())) continue;
      const on = game.focus === sp && !game.shopOpen;
      const p = this.project(sp.x, sp.y + (on ? 0.12 : 0), sp.z);
      if (!p) continue;
      c.globalAlpha = on ? 1 : Math.max(0, Math.min(0.75, 1.1 - d / 18));
      const label = on ? `E · ${sp.name}` : sp.name;
      c.lineWidth = 3 * k;
      c.strokeStyle = "rgba(20,10,24,0.85)";
      c.strokeText(label, p[0], p[1]);
      c.fillStyle = on ? "#ffd27a" : "#f1e6c8";
      c.fillText(label, p[0], p[1]);
    }
    c.globalAlpha = 1;

    // Battered barricades show their health to everyone.
    for (const g of GATES) {
      const hp = game.world.gates[g.id] ?? 1;
      if (hp >= 1 || !gateBuilt(g, game.world.upgrades)) continue;
      const d = Math.hypot(g.x - this.eyeV[0], g.z - this.eyeV[2]);
      if (d > 45) continue;
      const p = this.project(g.x, 2.35, g.z);
      if (!p) continue;
      const bw = 56 * k;
      c.globalAlpha = Math.max(0.5, 1 - d / 60);
      c.fillStyle = "rgba(20,14,24,0.75)";
      c.fillRect(p[0] - bw / 2 - k, p[1] - k, bw + 2 * k, 6 * k);
      c.fillStyle = hp > 0.5 ? "#d9a877" : hp > 0.2 ? "#ffb35a" : "#ff6a5a";
      c.fillRect(p[0] - bw / 2, p[1], bw * Math.max(0, hp), 4 * k);
      if (hp <= 0) {
        c.font = `700 ${11 * k}px ui-rounded, system-ui, sans-serif`;
        c.fillStyle = "#ff8a7a";
        c.fillText("broken", p[0], p[1] - 9 * k);
      }
      c.globalAlpha = 1;
    }

    // Power-up names, so people know what to run for.
    c.font = `700 ${12 * k}px ui-rounded, system-ui, sans-serif`;
    for (const pu of game.world.pickups) {
      const def = POWERS[pu.kind];
      const p = def && this.project(pu.x, 2.1, pu.z);
      if (!p) continue;
      const d = Math.hypot(pu.x - this.eyeV[0], pu.z - this.eyeV[2]);
      c.globalAlpha = Math.max(0.5, 1 - d / 90);
      c.lineWidth = 3 * k;
      c.strokeStyle = "rgba(20,10,24,0.8)";
      c.strokeText(def.name, p[0], p[1]);
      c.fillStyle = def.color;
      c.fillText(def.name, p[0], p[1]);
    }
    c.globalAlpha = 1;

    // Damage numbers and cash.
    for (const f of this.floaters) {
      const t = (now - f.t0) / 1000;
      const p = this.project(f.x, f.y + t * (f.big ? 1.2 : 0.8), f.z);
      if (!p) continue;
      c.globalAlpha = Math.max(0, 1 - t / 1.1);
      c.font = `${f.big ? 800 : 700} ${(f.big ? 18 : 13) * k}px ui-rounded, system-ui, sans-serif`;
      c.lineWidth = 3 * k;
      c.strokeStyle = "rgba(20,10,24,0.8)";
      c.strokeText(f.text, p[0], p[1]);
      c.fillStyle = f.color;
      c.fillText(f.text, p[0], p[1]);
    }
    c.globalAlpha = 1;

    const cx = W / 2;
    const cy = H / 2;
    if (game.me.alive && !game.shopOpen) {
      // Crosshair opens with spread and recoil.
      const w = game.weapon;
      const gap = (5 + w.spread * 260 * (game.me.speed > 1 ? 1.6 : 1) + game.gun.kick * 7) * k;
      c.strokeStyle = "rgba(250,240,225,0.9)";
      c.lineWidth = 1.6 * k;
      c.beginPath();
      if (w.fire === Kind.Flame || w.pellets > 1) {
        c.arc(cx, cy, gap + 4 * k, 0, Math.PI * 2);
      } else {
        const l = 7 * k;
        c.moveTo(cx - gap - l, cy); c.lineTo(cx - gap, cy);
        c.moveTo(cx + gap, cy); c.lineTo(cx + gap + l, cy);
        c.moveTo(cx, cy - gap - l); c.lineTo(cx, cy - gap);
        c.moveTo(cx, cy + gap); c.lineTo(cx, cy + gap + l);
      }
      c.stroke();
      c.fillStyle = "rgba(250,240,225,0.9)";
      c.fillRect(cx - k, cy - k, 2 * k, 2 * k);
      // Hit marker.
      const hm = game.hitMark;
      const age = now - hm.t;
      if (age < (hm.kill ? 320 : 160)) {
        const s = (hm.kill ? 11 : 7) * k;
        const g2 = 4 * k;
        c.strokeStyle = hm.kill ? "#ff5a4a" : hm.head ? "#ffd36b" : "#fff";
        c.lineWidth = (hm.kill ? 3 : 2) * k;
        c.beginPath();
        for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
          c.moveTo(cx + sx * g2, cy + sy * g2);
          c.lineTo(cx + sx * (g2 + s), cy + sy * (g2 + s));
        }
        c.stroke();
      }
      // Reload ring.
      const gun = game.gun;
      if (gun.reloadEnd > now) {
        const kk = (now - gun.reloadStart) / (gun.reloadEnd - gun.reloadStart);
        c.strokeStyle = "rgba(250,240,225,0.8)";
        c.lineWidth = 2.5 * k;
        c.beginPath();
        c.arc(cx, cy, 22 * k, -Math.PI / 2, -Math.PI / 2 + kk * Math.PI * 2);
        c.stroke();
      }
    }

    this.drawRadar();
  }

  private drawRadar(): void {
    const c = this.o2d;
    const game = this.game;
    const k = this.dpr;
    const R = 64 * k;
    const cx = this.overlay.width - R - 18 * k;
    const cy = this.overlay.height - R - 150 * k;
    const range = 100;
    const me = game.me;
    const rx = Math.cos(me.yaw);
    const rz = Math.sin(me.yaw);
    const fx = Math.sin(me.yaw);
    const fz = -Math.cos(me.yaw);
    const toR = (x: number, z: number): [number, number, number] => {
      const dx = x - me.x;
      const dz = z - me.z;
      const lx = dx * rx + dz * rz;
      const lf = dx * fx + dz * fz;
      const d = Math.hypot(lx, lf);
      const s = (Math.min(d, range) / range) * R;
      return [cx + (lx / (d || 1)) * s, cy - (lf / (d || 1)) * s, d];
    };
    c.fillStyle = "rgba(18,12,24,0.55)";
    c.strokeStyle = "rgba(240,225,210,0.25)";
    c.lineWidth = 1 * k;
    c.beginPath();
    c.arc(cx, cy, R, 0, Math.PI * 2);
    c.fill();
    c.stroke();
    c.beginPath();
    c.arc(cx, cy, R * (BOUND_R / range), 0, Math.PI * 2);
    c.setLineDash([3 * k, 4 * k]);
    c.stroke();
    c.setLineDash([]);
    // Landmarks, faintly, so the radar helps tell the directions apart.
    c.strokeStyle = "rgba(240,225,210,0.22)";
    c.lineWidth = 2 * k;
    c.beginPath();
    for (let z = CAMP_R; z <= BOUND_R; z += 8) {
      const [x, y] = toR(roadX(z), z);
      if (z === CAMP_R) c.moveTo(x, y);
      else c.lineTo(x, y);
    }
    c.stroke();
    c.beginPath();
    const [d0x, d0y] = toR(DITCH.x0, DITCH.z);
    const [d1x, d1y] = toR(DITCH.x1, DITCH.z);
    c.moveTo(d0x, d0y);
    c.lineTo(d1x, d1y);
    c.stroke();
    c.fillStyle = "rgba(240,225,210,0.3)";
    for (const [x, z, s] of [[RUINS.x, RUINS.z, 4], [TOWER.x, TOWER.z, 3]] as const) {
      const [lx, ly] = toR(x, z);
      c.fillRect(lx - s * k, ly - s * k, 2 * s * k, 2 * s * k);
    }
    // The camp.
    const [sx, sy] = toR(0, 0);
    c.strokeStyle = "#b8ff9a";
    c.lineWidth = 1.5 * k;
    c.beginPath();
    c.arc(sx, sy, Math.max(3 * k, R * (CAMP_R / range)), 0, Math.PI * 2);
    c.stroke();
    if (BASE.palisade) {
      c.strokeStyle = "rgba(217,168,119,0.8)";
      c.beginPath();
      c.arc(sx, sy, R * (WALL_R / range), 0, Math.PI * 2);
      c.stroke();
    }
    // Broken barricades blink red.
    if (Math.floor(game.net.now() / 400) % 2 === 0) {
      c.fillStyle = "#ff5a4a";
      for (const g of GATES) {
        if (!gateBuilt(g, game.world.upgrades) || (game.world.gates[g.id] ?? 1) > 0) continue;
        const [gx, gy] = toR(g.x, g.z);
        c.fillRect(gx - 2.5 * k, gy - 2.5 * k, 5 * k, 5 * k);
      }
    }
    for (const z of game.zviews.values()) {
      if (z.dying) continue;
      const [x, y, d] = toR(z.x, z.z);
      c.fillStyle = ZOMBIES[z.kind]?.eyes ?? "#ff9248";
      c.globalAlpha = d > range ? 0.5 : 0.95;
      const s = ((ZOMBIES[z.kind]?.size ?? 1) > 1.2 ? 3.5 : 2.2) * k;
      c.beginPath();
      c.arc(x, y, s, 0, Math.PI * 2);
      c.fill();
    }
    c.globalAlpha = 1;
    // Power-ups: a pulsing diamond.
    for (const p of game.world.pickups) {
      const [x, y] = toR(p.x, p.z);
      const s = (4 + Math.sin(game.net.now() / 120)) * k;
      c.fillStyle = POWERS[p.kind]?.color ?? "#fff";
      c.beginPath();
      c.moveTo(x, y - s);
      c.lineTo(x + s, y);
      c.lineTo(x, y + s);
      c.lineTo(x - s, y);
      c.closePath();
      c.fill();
    }
    for (const r of game.survivors.values()) {
      if (!game.net.peers.has(r.id)) continue;
      const [x, y] = toR(r.x, r.z);
      c.fillStyle = r.color;
      c.beginPath();
      c.arc(x, y, 3 * k, 0, Math.PI * 2);
      c.fill();
    }
    // You, facing up.
    c.fillStyle = "#f6ecd8";
    c.beginPath();
    c.moveTo(cx, cy - 6 * k);
    c.lineTo(cx - 4 * k, cy + 4 * k);
    c.lineTo(cx + 4 * k, cy + 4 * k);
    c.closePath();
    c.fill();
  }
}

interface ZPalette {
  skin: Vec3;
  cloth: Vec3;
  pants: Vec3;
  eyes: Vec3;
  hair: Vec3;
  look: ZombieLook;
}

function norm(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

function dist2(a: { x: number; y: number; z: number }, b: Vec3): number {
  return (a.x - b[0]) ** 2 + (a.y - b[1]) ** 2 + (a.z - b[2]) ** 2;
}
