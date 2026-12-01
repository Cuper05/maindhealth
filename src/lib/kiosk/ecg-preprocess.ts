/**
 * Preprocesamiento clínico de ECG (MD100C_P / ChoiceMMed).
 * Señal REAL (sin template): strip ~34 → mediana → anti-Nyquist →
 * HP ~0.5 Hz → LP ~18 Hz → MA corta. IIR biquad (Z / bilineal).
 * Suavizado moderado: se ve limpia sin aplastar el trazo.
 */

export type EcgPreprocessOptions = {
  sampleRateHz?: number;
  /** Si true, no vuelve a quitar el ~34. */
  alreadyStripped?: boolean;
};

const DEFAULT_FS = 60;
const HP_HZ = 0.5;
/** Monitor suave (no muscle agresivo): conserva más detalle del QRS. */
const LP_MONITOR_HZ = 18;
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
  for (let i = 0; i < samples.length; i++) {
    const buf: number[] = [];
    for (let j = i - half; j <= i + half; j++) {
      const idx = j < 0 ? 0 : j >= samples.length ? samples.length - 1 : j;
      buf.push(samples[idx]!);
    }
    buf.sort((a, b) => a - b);
    out[i] = buf[Math.floor(buf.length / 2)]!;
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
 * Cadena monitor moderada (post-strip): mediana + anti-Nyquist + HP/LP + MA corta.
 */
export function filterEcgClinical(
  samples: number[],
  sampleRateHz = DEFAULT_FS,
): number[] {
  if (samples.length < 8) return samples.slice();
  const fs = Math.max(20, Math.min(500, sampleRateHz));
  const nyquist = fs / 2;

  // 1) Mediana corta: spikes sin aplastar el QRS.
  let y = medianFilter(samples, 3);
  // 2) Una pasada anti-Nyquist (diente de sierra).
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

  // LP simple ~18 Hz (menos agresivo que muscle 8 Hz).
  const lpCut = Math.min(LP_MONITOR_HZ, nyquist * 0.55);
  if (lpCut > hpCut * 2) {
    y = applyBiquad(y, butterworthLowpass(fs, lpCut));
  }

  if (NOTCH_HZ < nyquist * 0.92) {
    y = applyBiquad(y, notchFilter(fs, NOTCH_HZ));
  }

  y = y.slice(pad);

  // Remate ligero ~50 ms (sin SG para no “jabonar” el trazo).
  const maWin = Math.max(3, Math.round(fs * 0.05));
  return movingAverage(y, maWin);
}

/**
 * MD100C_P: tramos planos bajos (~45) = pérdida de contacto / basura BLE.
 * Los rellena por interpolación lineal entre vecinos válidos.
 */
export function repairContactGaps(samples: number[], floorMax = 50): number[] {
  const n = samples.length;
  if (n < 3) return samples.slice();
  const out = samples.slice();
  const bad = new Array<boolean>(n).fill(false);

  let i = 0;
  while (i < n) {
    const v = out[i]!;
    if (!(v <= floorMax)) {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < n && out[j]! <= floorMax) j += 1;
    const run = j - i;
    // Un solo punto bajo puede ser S; runs >= 3 son contacto perdido.
    if (run >= 3 || (run >= 2 && v <= 48)) {
      for (let k = i; k < j; k++) bad[k] = true;
    }
    i = j;
  }

  // Spikes sample-a-sample típicos del lead de dedos / BLE.
  for (let k = 1; k < n - 1; k++) {
    if (bad[k]) continue;
    const a = out[k - 1]!;
    const b = out[k]!;
    const c = out[k + 1]!;
    const jump = Math.abs(b - a);
    const back = Math.abs(c - b);
    const span = Math.abs(c - a);
    if (jump > 70 && back > 70 && span < jump * 0.55) {
      bad[k] = true;
    }
  }

  for (let k = 0; k < n; k++) {
    if (!bad[k]) continue;
    let L = k - 1;
    while (L >= 0 && bad[L]) L -= 1;
    let R = k + 1;
    while (R < n && bad[R]) R += 1;
    if (L >= 0 && R < n) {
      const t = (k - L) / (R - L);
      out[k] = out[L]! * (1 - t) + out[R]! * t;
    } else if (L >= 0) {
      out[k] = out[L]!;
    } else if (R < n) {
      out[k] = out[R]!;
    }
  }
  return out;
}

/**
 * Tubería completa: strip ~34 → reparar gaps → filtro muscle/monitor.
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
  const repaired = repairContactGaps(medianFilter(stripped, 5));
  return filterEcgClinical(repaired, fs);
}

/**
 * Kalman 1D adaptativo sobre la señal REAL (no simula PQRST).
 * - Q alto en innovaciones grandes → conserva QRS.
 * - Q bajo en reposo → baseline limpia tipo monitor.
 * Con `smooth: true` hace pasada ida+vuelta (casi cero lag) para la tira final.
 */
export function kalmanFilterEcg(
  samples: number[],
  opts?: { sampleRateHz?: number; smooth?: boolean },
): number[] {
  const pts = (samples ?? []).filter((n) => Number.isFinite(n));
  if (pts.length < 3) return pts.slice();

  const forwardPass = (xs: number[]): number[] => {
    const n = xs.length;
    const absDiff: number[] = [];
    for (let i = 1; i < n; i++) absDiff.push(Math.abs(xs[i]! - xs[i - 1]!));
    absDiff.sort((a, b) => a - b);
    const mad = absDiff[Math.floor(absDiff.length / 2)] ?? 1;
    const sigma = Math.max(0.8, mad * 1.4826);
    const R = sigma * sigma; // ruido de medición
    const qBase = (sigma * sigma) * 0.12;

    let x = xs[0]!;
    let P = R;
    const out = new Array<number>(n);
    out[0] = x;

    for (let i = 1; i < n; i++) {
      const z = xs[i]!;
      const innov = z - x;
      // Adaptativo: en el QRS la innovación crece → más confianza al dato.
      const qScale = 1 + Math.min(25, (innov * innov) / Math.max(R, 1e-6));
      const Q = qBase * qScale;

      P = P + Q;
      const K = P / (P + R);
      x = x + K * innov;
      P = (1 - K) * P;
      out[i] = x;
    }
    return out;
  };

  const fwd = forwardPass(pts);
  if (!opts?.smooth) return fwd;

  const rev = forwardPass(pts.slice().reverse()).reverse();
  const out = new Array<number>(pts.length);
  for (let i = 0; i < pts.length; i++) {
    out[i] = 0.5 * (fwd[i]! + rev[i]!);
  }
  return out;
}

export type PatientKalmanWaveOptions = {
  sampleRateHz?: number;
  /** Segundos finales del trazado (vivo / tira). */
  windowSec?: number;
  /** Si true, la entrada ya viene de preprocessEcgWave. */
  alreadyPreprocessed?: boolean;
  /** Ancla visual tipo papel (~512). */
  paperBaseline?: number;
};

/**
 * Onda REAL para vista paciente: preprocess clínico + Kalman suave.
 * No inventa latidos; solo limpia ruido del lead de dedos.
 */
export function preparePatientKalmanWave(
  raw: number[],
  options: PatientKalmanWaveOptions = {},
): number[] {
  const fs = options.sampleRateHz ?? DEFAULT_FS;
  const finite = (raw ?? []).filter((n) => Number.isFinite(n));
  if (finite.length === 0) return [];

  let pts = options.alreadyPreprocessed
    ? finite.slice()
    : preprocessEcgWave(finite, { sampleRateHz: fs });

  const windowSec = options.windowSec;
  if (windowSec && windowSec > 0 && pts.length > fs * windowSec) {
    pts = pts.slice(-Math.round(fs * windowSec));
  }
  if (pts.length < 8) return pts;

  // Vivo: solo forward (menos lag). Final: ida+vuelta más limpio.
  const smooth = !windowSec || windowSec >= 6;
  const kal = kalmanFilterEcg(pts, { sampleRateHz: fs, smooth });

  // Siempre anclar a baseline de papel para el canvas paciente.
  const baseline = options.paperBaseline ?? 512;
  const mean =
    kal.reduce((a, b) => a + b, 0) / Math.max(1, kal.length);
  return kal.map((v) => v - mean + baseline);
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
