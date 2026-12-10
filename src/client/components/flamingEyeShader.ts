/**
 * WebGL shaders for the flaming eye. The eye is drawn entirely on the GPU, so it stays smooth
 * in every browser (SVG filters, by contrast, are re-rendered on the CPU by Safari each frame).
 *
 * Coordinates: y runs from -1 (bottom) to 1 (top); x is scaled by the canvas aspect ratio.
 */

export const VERTEX_SHADER = `
attribute vec2 aPosition;
void main() {
    gl_Position = vec4(aPosition, 0.0, 1.0);
}
`

export const FRAGMENT_SHADER = `
precision highp float;

uniform vec2 uResolution;
uniform float uTime;
// The fire's colors: per channel (r, g, b), how steeply it rises with heat, and its gain.
uniform vec3 uRampPower;
uniform vec3 uRampGain;

const float TAU = 6.28318530718;

float hash(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}

float hash1(float n) {
    return hash(vec2(n, n * 0.618));
}

// Value noise that repeats every 'period' cells along x, so it can wrap around a circle.
float periodicNoise(vec2 p, float period) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float x0 = mod(i.x, period);
    float x1 = mod(i.x + 1.0, period);
    float a = hash(vec2(x0, i.y));
    float b = hash(vec2(x1, i.y));
    float c = hash(vec2(x0, i.y + 1.0));
    float d = hash(vec2(x1, i.y + 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// Fractal noise around the circle: x is the angle (0..period), y runs outward.
float polarFbm(vec2 p, float period) {
    float value = 0.0;
    float amplitude = 0.5;
    for (int i = 0; i < 5; i++) {
        value += amplitude * periodicNoise(p, period);
        p = vec2(p.x * 2.0, p.y * 2.0 + 3.7);
        period *= 2.0;
        amplitude *= 0.5;
    }
    return value;
}

// Random values joined by straight lines: gives lightning its sharp corners.
float kink(float x, float seed) {
    float i = floor(x);
    return mix(hash(vec2(i, seed)), hash(vec2(i + 1.0, seed)), fract(x)) - 0.5;
}

// From black through the palette's colors to white: each channel rises with heat on its own
// curve, so the channel that rises first sets the hue (red first: deep red -> orange -> yellow).
vec3 fireColor(float heat) {
    vec3 h = vec3(max(heat, 0.0));
    return clamp(pow(h, uRampPower) * uRampGain, 0.0, 1.0);
}

// How far a bolt strays from its base radius, 'along' turns from where it struck: sharp
// corners at three scales. 'crawl' lets the shape creep slightly while the bolt is lit.
float boltOffset(float along, float seed, float crawl) {
    float offset = kink(along * 14.0 + crawl, seed) * 0.11
                 + kink(along * 48.0 + crawl * 1.6, seed + 1.0) * 0.035
                 + kink(along * 160.0, seed + 2.0) * 0.011;
    return offset * smoothstep(0.0, 0.03, along);
}

// Distance to a bolt that runs around the eye, corrected for its slope so steep segments
// are as thin as flat ones.
float boltDistance(float r, float pathRadius, float slope) {
    float tangent = slope / (TAU * max(r, 0.1));
    return abs(r - pathRadius) / sqrt(1.0 + tangent * tangent);
}

// A hairline white core, a tight glow, and a little light cast onto the fire around it.
float boltShape(float d, float px) {
    return smoothstep(1.6 * px, 0.3 * px, d) * 1.6
         + exp(-d / (4.0 * px)) * 0.7
         + exp(-d * 14.0) * 0.22;
}

// Lightning crackling around the eye. Each bolt strikes from a point, races along a jagged
// path around the eye with forks splitting off, flashes and re-strikes, then fades. Strikes
// come at irregular intervals, and each keeps its shape for its whole (short) life.
float lightning(float r, float angle, float t, float px) {
    float total = 0.0;
    for (int i = 0; i < 4; i++) {
        float fi = float(i);
        float period = 0.9 + 1.4 * hash1(fi * 13.1 + 0.5);
        float local = t + hash1(fi * 7.7 + 0.3) * period;
        float epoch = floor(local / period);
        float age = local - epoch * period;
        float seed = epoch * 7.13 + fi * 31.7;
        if (age > 0.75 || hash1(seed + 9.0) < 0.15) continue;

        // A bright first stroke, a few re-strikes, then it fades.
        float flash = exp(-age * 4.5) * (0.55 + 0.45 * abs(sin(age * 41.0 + seed)));

        float start = hash1(seed + 2.0);
        float direction = hash1(seed + 5.0) < 0.5 ? -1.0 : 1.0;
        float span = 0.16 + 0.24 * hash1(seed + 3.0);
        float baseRadius = mix(0.22, 0.8, hash1(seed + 4.0));
        float grown = min(span, age * 4.0);
        float crawl = age * 3.0;

        // The whole eye flares a little while a bolt is lit.
        total += flash * 0.05;

        float along = fract((angle - start) * direction + 1.0);
        if (along > grown) continue;

        float e = 0.002;
        float pathRadius = baseRadius + boltOffset(along, seed, crawl);
        float slope = (boltOffset(along + e, seed, crawl) - boltOffset(along - e, seed, crawl)) / (2.0 * e);
        float strike = boltShape(boltDistance(r, pathRadius, slope), px) * smoothstep(span, span * 0.6, along);

        // Forks that split off the main bolt and veer inward or outward.
        for (int j = 0; j < 2; j++) {
            float fj = float(j);
            float forkSeed = seed + 17.0 + fj * 5.0;
            float forkStart = span * (0.2 + 0.6 * hash1(forkSeed));
            float forkLength = 0.04 + 0.08 * hash1(forkSeed + 1.0);
            float veer = (hash1(forkSeed + 2.0) < 0.5 ? -1.0 : 1.0) * (0.8 + 1.6 * hash1(forkSeed + 3.0));
            float s = along - forkStart;
            if (s < 0.0 || s > forkLength) continue;
            float forkRadius = baseRadius + boltOffset(forkStart, seed, crawl) + s * veer
                             + boltOffset(s, forkSeed, crawl) * 0.6;
            float forkSlope = veer
                + (boltOffset(s + e, forkSeed, crawl) - boltOffset(s - e, forkSeed, crawl)) / (2.0 * e) * 0.6;
            strike += boltShape(boltDistance(r, forkRadius, forkSlope), px) * smoothstep(forkLength, 0.0, s) * 0.7;
        }
        total += strike * flash;
    }
    return total;
}

void main() {
    vec2 uv = (gl_FragCoord.xy * 2.0 - uResolution) / uResolution.y;
    float t = uTime;

    // Almond-shaped eye: stretched wide, and tapering towards the left and right corners.
    vec2 q = vec2(uv.x / 1.7, uv.y);
    q.y *= 1.0 + 1.5 * q.x * q.x;
    float r = length(q);
    float angle = atan(q.y, q.x) / TAU + 0.5;   // 0..1 around the eye
    float flow = log(r + 0.04);                 // outward flow looks the same at every radius

    // Long, thin streaks of flame radiating outward and slowly churning.
    float swirl = angle + 0.012 * sin(t * 0.25 + r * 7.0);
    float streaks = polarFbm(vec2(swirl * 40.0, flow * 1.5 - t * 0.42), 40.0);
    float wisps = polarFbm(vec2(swirl * 26.0 + 7.0, flow * 2.4 - t * 0.6), 26.0);
    float fine = polarFbm(vec2(swirl * 72.0 + 3.0, flow * 3.2 - t * 0.75), 72.0);
    float edgeNoise = polarFbm(vec2(angle * 14.0 + 11.0, flow * 1.8 - t * 0.5), 14.0);

    // Ragged outer edge: wisps of flame reach out past the body of the eye, a little more upward.
    float radius = 0.56;
    float ragged = r - (edgeNoise - 0.42) * 0.42 - (wisps - 0.5) * 0.2 - max(q.y, 0.0) * 0.12 * wisps;
    float body = smoothstep(radius + 0.32, radius - 0.12, ragged);

    // Bright ring of fire around a darker, smouldering interior.
    float ring = smoothstep(0.14, 0.52, r);
    float streak = pow(streaks, 2.4);
    float heat = body * mix(0.3, 1.25, ring) * (0.2 + 1.6 * streak);
    heat += body * pow(fine, 6.0) * 2.6 * mix(0.6, 1.0, ring);   // glowing filaments
    heat += (1.0 - ring) * body * 0.1 * wisps;                   // embers deep in the iris

    // A soft outer glow.
    heat += exp(-max(r - radius, 0.0) * 4.0) * 0.08 * (0.5 + 0.5 * edgeNoise);

    // Lightning inside the fire, fading out beyond its edge.
    float px = 2.0 / uResolution.y;   // one pixel in these coordinates
    float bolts = lightning(r, angle, t, px) * smoothstep(radius + 0.5, radius, r);
    heat += bolts * 0.8;

    // Lizard-like slit pupil: a lens with pointed ends that slowly breathes, kept inside the fire.
    float pupilHeight = 0.46;
    float py = uv.y / pupilHeight;
    float breathe = 0.9 + 0.1 * sin(t * 0.45);
    float wobble = 1.0 + 0.2 * (periodicNoise(vec2(uv.y * 6.0, t * 0.7), 64.0) - 0.5);
    float halfWidth = 0.1 * max(1.0 - py * py, 0.0) * breathe * wobble;
    // Distance to the pupil's edge: sideways along its length, and to the tip point beyond its
    // ends, so the glow wraps smoothly around the tips instead of stopping in a straight line.
    float d = abs(py) < 1.0
        ? abs(uv.x) - halfWidth
        : length(vec2(uv.x, abs(uv.y) - pupilHeight));
    float pupil = smoothstep(0.012, -0.012, d);
    float rim = exp(-max(d, 0.0) * 22.0) * (1.0 - pupil);

    heat += rim * (0.55 + 0.35 * fine);
    heat = mix(heat, 0.04 + 0.05 * fine * (1.0 - abs(py)) + bolts * 0.3, pupil);

    vec3 color = fireColor(heat);
    // Lightning burns white-hot at its core.
    color = mix(color, vec3(1.0, 0.97, 0.9), clamp(bolts * 0.75, 0.0, 0.9));

    float alpha = clamp(heat * 1.9, 0.0, 1.0);
    alpha = max(alpha, pupil * 0.97);
    gl_FragColor = vec4(min(color, vec3(alpha)), alpha);
}
`
