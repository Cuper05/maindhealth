/**
 * Señales de prueba para los tests del ECG (no se usan en la app).
 * Latidos P–QRS–T hechos con gaussianas, en cuentas de ADC como las del
 * MD100C_P, con los estorbos típicos: línea base que deriva, 60 Hz y ruido.
 */

export const FIXTURE_FS = 250;
export const ADC_MID = 2048;

/** PRNG determinista (mulberry32) para que los tests no varíen. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LOBES = [
  { t: -0.16, sigma: 0.025, a: 0.18 }, // P
  { t: -0.04, sigma: 0.012, a: -0.2 }, // Q
  { t: 0, sigma: 0.012, a: 1 }, // R
  { t: 0.03, sigma: 0.012, a: -0.28 }, // S
  { t: 0.2, sigma: 0.05, a: 0.35 }, // T
];

/** Latidos con R en los instantes dados (s). Devuelve onda centrada en 0. */
export function beatsAt(
  rTimesSec: number[],
  seconds: number,
  amplitude = 260,
  fs = FIXTURE_FS,
): number[] {
  const n = Math.round(seconds * fs);
  const out = new Array<number>(n).fill(0);
  for (const r of rTimesSec) {
    const from = Math.max(0, Math.floor((r - 0.4) * fs));
    const to = Math.min(n, Math.ceil((r + 0.5) * fs));
    for (let i = from; i < to; i++) {
      const d = i / fs - r;
      for (const l of LOBES) {
        const u = d - l.t;
        out[i]! += amplitude * l.a * Math.exp(-(u * u) / (2 * l.sigma * l.sigma));
      }
    }
  }
  return out;
}

/** Instantes de R para un ritmo regular a `bpm`. */
export function regularRTimes(bpm: number, seconds: number, first = 0.5): number[] {
  const rr = 60 / bpm;
  const out: number[] = [];
  for (let t = first; t < seconds - 0.3; t += rr) out.push(t);
  return out;
}

/** Instantes de R a partir de una lista de RR (s) que se repite. */
export function rTimesFromRr(rr: number[], seconds: number, first = 0.5): number[] {
  const out: number[] = [];
  let t = first;
  for (let i = 0; t < seconds - 0.3; i++) {
    out.push(t);
    t += rr[i % rr.length]!;
  }
  return out;
}

export type RawOptions = {
  /** Amplitud de la deriva de línea base (cuentas), a 0.25 Hz. */
  wander?: number;
  /** Amplitud de la interferencia de 60 Hz (cuentas). */
  mains?: number;
  /** Desviación del ruido blanco (cuentas). */
  noise?: number;
  seed?: number;
};

/** Onda centrada en 0 → cuentas crudas de ADC de 12 bits con estorbos. */
export function toRawAdc(
  wave: number[],
  { wander = 120, mains = 25, noise = 4, seed = 7 }: RawOptions = {},
  fs = FIXTURE_FS,
): number[] {
  const rnd = seededRandom(seed);
  return wave.map((v, i) => {
    const t = i / fs;
    const g = (rnd() + rnd() + rnd() + rnd() - 2) * Math.sqrt(3); // ~N(0,1)
    return Math.round(
      ADC_MID +
        v +
        wander * Math.sin(2 * Math.PI * 0.25 * t) +
        mains * Math.sin(2 * Math.PI * 60 * t) +
        noise * g,
    );
  });
}

/**
 * Artefacto de movimiento: caminata aleatoria en la banda del ECG, grande
 * frente al QRS. Ningún filtro lo quita; el cribado debe reconocerlo.
 */
export function motionArtifact(
  seconds: number,
  seed = 11,
  rms = 250,
  fs = FIXTURE_FS,
): number[] {
  const rnd = seededRandom(seed);
  const n = Math.round(seconds * fs);
  const out = new Array<number>(n);
  let y = 0;
  let v = 0;
  for (let i = 0; i < n; i++) {
    v = 0.9 * v + (rnd() - 0.5);
    y = 0.98 * y + v;
    out[i] = y;
  }
  // Escala a un RMS del orden del QRS y lo deja dentro de los rieles del
  // ADC (si saturara sería «sin contacto», que es otro caso).
  const mean = out.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(out.reduce((a, b) => a + (b - mean) ** 2, 0) / n) || 1;
  return out.map((v2) => Math.max(-1200, Math.min(1200, ((v2 - mean) / sd) * rms)));
}
