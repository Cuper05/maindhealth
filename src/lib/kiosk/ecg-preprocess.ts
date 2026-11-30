/**
 * Preprocesamiento clínico de ECG (MD100C_P / ChoiceMMed).
 * Strip del canal ~34 + limpieza anti-spike + IIR (Z / bilineal):
 *   mediana → anti-Nyquist → HP ~0.5 Hz → LP cascada ~12 Hz → MA corta.
 * Señal real limpia — no sustituye morfología por un template.
 *
 * A ~60 Hz (Nyquist 30) un LP “40 Hz” casi no suaviza; por eso el corte
 * de monitorización se fija ~12 Hz (conserva QRS, mata el dentado HF).
 */

export type EcgPreprocessOptions = {
  sampleRateHz?: number;
  /** Si true, no vuelve a quitar el ~34. */
  alreadyStripped?: boolean;
};

const DEFAULT_FS = 60;
const HP_HZ = 0.5;
/** Banda de monitorización limpia (finger ECG); QRS sigue visible. */
const LP_HZ = 12;
const NOTCH_HZ = 60;
/** Q Butterworth ≈ 1/√2. */
const BUTTER_Q = 1 / Math.SQRT2;
/** Notch estrecho (red eléctrica MX 60 Hz). */
const NOTCH_Q = 30;

type BiquadCoeffs = {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
};

/**
 * Quita el canal constante ~34 intercalado (MD100C_P).
 * Si no, el trazo se ve triangular en lugar de onda biológica.
 */
export function stripProtocolConstant(raw: number[]): number[] {
  const pts = raw.filter((n) => Number.isFinite(n));
  if (pts.length < 4) return pts;

  const even = pts.filter((_, i) => i % 2 === 0);
  const odd = pts.filter((_, i) => i % 2 === 1);

  const mostlyConstant = (xs: number[]): { ok: boolean; val: number } => {
    if (!xs.length) return { ok: false, val: 0 };
    const counts = new Map<number, number>();
    for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
    let best = xs[0]!;
    let n = 0;
    for (const [v, c] of counts) {
      if (c > n) {
        best = v;
        n = c;
      }
    }
    return { ok: n >= Math.max(2, Math.floor(xs.length * 0.65)), val: best };
  };

  const e = mostlyConstant(even);
  const o = mostlyConstant(odd);
  if (e.ok && !o.ok && e.val >= 20 && e.val <= 45) return odd;
  if (o.ok && !e.ok && o.val >= 20 && o.val <= 45) return even;

  const counts = new Map<number, number>();
  for (const x of pts) counts.set(x, (counts.get(x) ?? 0) + 1);
  let mode = pts[0]!;
  let modeN = 0;
  for (const [v, c] of counts) {
    if (c > modeN) {
      mode = v;
      modeN = c;
    }
  }
  if (
    modeN >= Math.max(3, Math.floor(pts.length * 0.35)) &&
    mode >= 20 &&
    mode <= 45
  ) {
    const cleaned = pts.filter((p) => p !== mode);
    if (cleaned.length >= 2) return cleaned;
  }
  return pts;
}

/** Mediana móvil (odd window) — rechaza spikes de contacto/BLE. */
export function medianFilter(samples: number[], window = 5): number[] {
  const w = Math.max(3, window | 0);
  const odd = w % 2 === 1 ? w : w + 1;
  const half = Math.floor(odd / 2);
  const out = new Array<number>(samples.length);
  const buf = new Array<number>(odd);
  for (let i = 0; i < samples.length; i++) {
    let n = 0;
    for (let j = i - half; j <= i + half; j++) {
      const idx = j < 0 ? 0 : j >= samples.length ? samples.length - 1 : j;
      buf[n++] = samples[idx]!;
    }
    buf.length = n;
    buf.sort((a, b) => a - b);
    out[i] = buf[Math.floor(n / 2)]!;
  }
  return out;
}

/**
 * Media de 2 taps: mata oscilación a Nyquist (diente de sierra sample-a-sample)
 * típica si queda residuo del canal intercalado.
 */
export function antiNyquistAverage(samples: number[]): number[] {
  if (samples.length < 2) return samples.slice();
  const out = new Array<number>(samples.length);
  out[0] = samples[0]!;
  for (let i = 1; i < samples.length; i++) {
    out[i] = 0.5 * (samples[i]! + samples[i - 1]!);
  }
  return out;
}

/** Media móvil corta (FIR) para remate visual sin inventar latidos. */
export function movingAverage(samples: number[], window: number): number[] {
  const w = Math.max(3, window | 0);
  const half = Math.floor(w / 2);
  const out = new Array<number>(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let sum = 0;
    let n = 0;
    for (let j = i - half; j <= i + half; j++) {
      if (j < 0 || j >= samples.length) continue;
      sum += samples[j]!;
      n++;
    }
    out[i] = sum / n;
  }
  return out;
}

/** Direct Form II Transposed — H(z) = (b0 + b1 z⁻¹ + b2 z⁻²) / (1 + a1 z⁻¹ + a2 z⁻²). */
function applyBiquad(samples: number[], c: BiquadCoeffs): number[] {
  let z1 = 0;
  let z2 = 0;
  const out = new Array<number>(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i]!;
    const y = c.b0 * x + z1;
    z1 = c.b1 * x - c.a1 * y + z2;
    z2 = c.b2 * x - c.a2 * y;
    out[i] = y;
  }
  return out;
}

/** Coeficientes RBJ cookbook (bilineal), normalizados a a0 = 1. */
function butterworthLowpass(fs: number, f0: number, q = BUTTER_Q): BiquadCoeffs {
  const w0 = (2 * Math.PI * f0) / fs;
  const cosw = Math.cos(w0);
  const sinw = Math.sin(w0);
  const alpha = sinw / (2 * q);
  const b0 = (1 - cosw) / 2;
  const b1 = 1 - cosw;
  const b2 = (1 - cosw) / 2;
  const a0 = 1 + alpha;
  const a1 = -2 * cosw;
  const a2 = 1 - alpha;
  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
  };
}

function butterworthHighpass(fs: number, f0: number, q = BUTTER_Q): BiquadCoeffs {
  const w0 = (2 * Math.PI * f0) / fs;
  const cosw = Math.cos(w0);
  const sinw = Math.sin(w0);
  const alpha = sinw / (2 * q);
  const b0 = (1 + cosw) / 2;
  const b1 = -(1 + cosw);
  const b2 = (1 + cosw) / 2;
  const a0 = 1 + alpha;
  const a1 = -2 * cosw;
  const a2 = 1 - alpha;
  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
  };
}

function notchFilter(fs: number, f0: number, q = NOTCH_Q): BiquadCoeffs {
  const w0 = (2 * Math.PI * f0) / fs;
  const cosw = Math.cos(w0);
  const sinw = Math.sin(w0);
  const alpha = sinw / (2 * q);
  const b0 = 1;
  const b1 = -2 * cosw;
  const b2 = 1;
  const a0 = 1 + alpha;
  const a1 = -2 * cosw;
  const a2 = 1 - alpha;
  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
  };
}

/**
 * Cadena clínica sobre muestras ya numéricas (idealmente post-strip).
 * Padding causal + mediana + anti-Nyquist + HP/LP cascada + MA.
 */
export function filterEcgClinical(
  samples: number[],
  sampleRateHz = DEFAULT_FS,
): number[] {
  if (samples.length < 8) return samples.slice();
  const fs = Math.max(20, Math.min(500, sampleRateHz));
  const nyquist = fs / 2;

  // 1) Mediana corta: quita spikes sin aplanar el QRS.
  let y = medianFilter(samples, 5);
  // 2) Anti-diente de sierra a fs/2.
  y = antiNyquistAverage(y);

  const pad = Math.min(y.length, Math.round(fs * 1.2));
  const x0 = y[0]!;
  const padded = new Array<number>(pad + y.length);
  for (let i = 0; i < pad; i++) padded[i] = x0;
  for (let i = 0; i < y.length; i++) padded[pad + i] = y[i]!;

  const hpCut = Math.min(HP_HZ, nyquist * 0.05);
  y = applyBiquad(
    padded,
    butterworthHighpass(fs, Math.max(0.05, hpCut)),
  );

  // LP cascada (4º orden efectivo) ~12 Hz — mata el dentado de la captura.
  const lpCut = Math.min(LP_HZ, nyquist * 0.4);
  if (lpCut > hpCut * 2) {
    const lp = butterworthLowpass(fs, lpCut);
    y = applyBiquad(y, lp);
    y = applyBiquad(y, lp);
  }

  // Notch 60 Hz solo si hay margen espectral (p. ej. fs ≥ 130).
  if (NOTCH_HZ < nyquist * 0.92) {
    y = applyBiquad(y, notchFilter(fs, NOTCH_HZ));
  }

  y = y.slice(pad);

  // Remate FIR ~80 ms (sigue siendo la misma señal).
  const maWin = Math.max(3, Math.round(fs * 0.08));
  return movingAverage(y, maWin);
}

/**
 * Tubería completa: strip ~34 → IIR clínico.
 * Devuelve la misma longitud (post-strip); valores reales filtrados.
 */
export function preprocessEcgWave(
  raw: number[],
  options: EcgPreprocessOptions = {},
): number[] {
  const fs = options.sampleRateHz ?? DEFAULT_FS;
  const finite = (raw ?? []).filter((n) => Number.isFinite(n));
  if (finite.length === 0) return [];
  const stripped = options.alreadyStripped
    ? finite
    : stripProtocolConstant(finite);
  if (stripped.length < 8) return stripped;
  return filterEcgClinical(stripped, fs);
}

/** Energía RMS de una banda (aprox. DFT goertzel / tono puro). */
export function toneRms(samples: number[], fs: number, freqHz: number): number {
  if (!samples.length) return 0;
  const w = (2 * Math.PI * freqHz) / fs;
  let re = 0;
  let im = 0;
  for (let i = 0; i < samples.length; i++) {
    re += samples[i]! * Math.cos(w * i);
    im += samples[i]! * Math.sin(w * i);
  }
  const n = samples.length;
  return Math.sqrt((re * re + im * im) / (n * n));
}
