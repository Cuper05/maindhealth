/**
 * Limpieza de ECG crudo (MD100C_P / ChoiceMMed: 250 Hz, ADC 12 bits).
 *
 * Solo filtrado lineal de fase cero sobre la señal medida. Aquí no se
 * sintetiza, promedia ni redibuja ningún latido: lo que sale es lo que midió
 * el sensor, dentro de la banda de un monitor de paciente.
 *
 * Bandas (ver docs/ecg-monitor-wave-generation.md):
 *  - Monitor (IEC 60601-2-27 / AHA): 0.67–40 Hz + notch 60 Hz, fase cero.
 *  - Cirugía (Mindray/EDAN «Surgery» / muscle filter): 1–20 Hz + notch;
 *    se usa en pantalla cuando el SQI dice que hay ruido. El cribado sigue
 *    en modo monitor.
 * Fase cero = pasada ida y vuelta (Kligfield 2007, ref. 41; igual que
 * scipy.signal.filtfilt / NeuroKit2 / BioSPPy).
 */

/** Tasa del stream BLE del MD100C_P (medido ~250 Hz; manual cita ADC 500 Hz). */
export const MD100C_SAMPLE_RATE_HZ = 250;

/** Modo monitor: cribado y señal «oficial» de calidad. */
export const ECG_FILTER = {
  highpassHz: 0.67,
  lowpassHz: 40,
  notchHz: 60,
  notchQ: 30,
} as const;

/**
 * Modo cirugía / muscle (monitores Mindray uMEC / BeneVision, EDAN):
 * más agresivo contra EMG y deriva; puede aplastar detalle del QRS.
 */
export const ECG_SURGERY_FILTER = {
  highpassHz: 1,
  lowpassHz: 20,
  notchHz: 60,
  notchQ: 30,
} as const;

/**
 * Banda de PANTALLA para electrodo seco de dedos (MD100C_P).
 * Estudios de finger-ECG (biometría) usan ~0.5–30 / 1–30 Hz; aquí 1–18 Hz
 * quita más hiss/EMG que el monitor 0.67–40 sin inventar latidos.
 * El cribado clínico sigue en modo monitor.
 */
export const ECG_DISPLAY_FILTER = {
  highpassHz: 1,
  lowpassHz: 18,
  notchHz: 60,
  notchQ: 30,
} as const;

export type EcgFilterMode = "monitor" | "surgery";

/** Banda de detección de QRS de Pan & Tompkins (1985). */
export const QRS_BAND = { lowHz: 5, highHz: 15 } as const;

/**
 * Rieles del ADC de 12 bits vistos en capturas reales (728 y 3368):
 * amplificador saturado = dedos fuera de las placas. No es señal cardiaca.
 */
export const ADC12_RAIL_LOW = 728;
export const ADC12_RAIL_HIGH = 3368;
/**
 * El amplificador se pega al riel también con los dedos puestos (un pico
 * que se recorta dura decenas de ms). Eso no es «sin contacto»: sin contacto
 * el riel se queda pegado o el aparato deja de transmitir. Por debajo de este
 * tiempo se repara el recorte; de aquí para arriba se dibuja como hueco.
 */
/** 0.75 s: apretar un poco pega el riel ~0.3–0.6 s; no es lead-off real. */
const LEAD_OFF_MIN_SEC = 0.75;
/** Recuperación del amplificador justo después de un tramo sin contacto. */
const LEAD_OFF_RECOVERY_SEC = 0.04;

export type EcgWaveFormat = "adc12" | "unknown";

export type CleanEcgOptions = {
  sampleRateHz?: number;
  /** "adc12" activa la detección de dedos fuera por saturación del ADC. */
  format?: EcgWaveFormat;
  /**
   * monitor (default) = 0.67–40 Hz; surgery = 1–20 Hz.
   * El cribado del kiosko usa siempre monitor; surgery es para pantalla.
   */
  mode?: EcgFilterMode;
};

type Biquad = {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
};

/** Q de las secciones de un Butterworth de orden par. */
function butterworthQs(order: number): number[] {
  const qs: number[] = [];
  for (let k = 0; k < order / 2; k++) {
    qs.push(1 / (2 * Math.cos(((2 * k + 1) * Math.PI) / (2 * order))));
  }
  return qs;
}

/**
 * Al filtrar ida y vuelta la atenuación se duplica (−6 dB en el corte).
 * Este factor mueve el corte de diseño para que el −3 dB del conjunto
 * quede en la frecuencia nominal.
 */
function zeroPhaseCorrection(order: number): number {
  return Math.pow(Math.SQRT2 - 1, 1 / (2 * order));
}

/** Biquads RBJ (transformada bilineal con pre-warping), a0 normalizado. */
function lowpassSection(fs: number, f0: number, q: number): Biquad {
  const w0 = (2 * Math.PI * f0) / fs;
  const cosw = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: (1 - cosw) / 2 / a0,
    b1: (1 - cosw) / a0,
    b2: (1 - cosw) / 2 / a0,
    a1: (-2 * cosw) / a0,
    a2: (1 - alpha) / a0,
  };
}

function highpassSection(fs: number, f0: number, q: number): Biquad {
  const w0 = (2 * Math.PI * f0) / fs;
  const cosw = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: (1 + cosw) / 2 / a0,
    b1: -(1 + cosw) / a0,
    b2: (1 + cosw) / 2 / a0,
    a1: (-2 * cosw) / a0,
    a2: (1 - alpha) / a0,
  };
}

function notchSection(fs: number, f0: number, q: number): Biquad {
  const w0 = (2 * Math.PI * f0) / fs;
  const cosw = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: 1 / a0,
    b1: (-2 * cosw) / a0,
    b2: 1 / a0,
    a1: (-2 * cosw) / a0,
    a2: (1 - alpha) / a0,
  };
}

/**
 * Frecuencia de diseño que deja el −3 dB del conjunto ida-y-vuelta justo en
 * `cutoffHz`. El factor se aplica en el dominio analógico (pre-warping de la
 * bilineal), así el corte queda exacto también cerca de Nyquist.
 */
function designFrequency(fs: number, cutoffHz: number, factor: number): number {
  return (fs / Math.PI) * Math.atan(Math.tan((Math.PI * cutoffHz) / fs) * factor);
}

/** Pasa-altas Butterworth con −3 dB en `cutoffHz` tras la pasada ida y vuelta. */
function zeroPhaseHighpass(fs: number, cutoffHz: number, order: number): Biquad[] {
  const f0 = designFrequency(fs, cutoffHz, zeroPhaseCorrection(order));
  return butterworthQs(order).map((q) => highpassSection(fs, f0, q));
}

/** Pasa-bajas Butterworth con −3 dB en `cutoffHz` tras la pasada ida y vuelta. */
function zeroPhaseLowpass(fs: number, cutoffHz: number, order: number): Biquad[] {
  const f0 = designFrequency(fs, cutoffHz, 1 / zeroPhaseCorrection(order));
  return butterworthQs(order).map((q) => lowpassSection(fs, f0, q));
}

/**
 * Una pasada causal. El estado arranca en régimen permanente para una
 * entrada constante x[0], así no hay escalón de arranque.
 */
function runBiquad(x: number[], c: Biquad): number[] {
  const n = x.length;
  const out = new Array<number>(n);
  if (n === 0) return out;
  const dcGain = (c.b0 + c.b1 + c.b2) / (1 + c.a1 + c.a2);
  let x1 = x[0]!;
  let x2 = x1;
  let y1 = dcGain * x1;
  let y2 = y1;
  for (let i = 0; i < n; i++) {
    const xi = x[i]!;
    const y = c.b0 * xi + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1;
    x1 = xi;
    y2 = y1;
    y1 = y;
    out[i] = y;
  }
  return out;
}

/**
 * Filtrado de fase cero: extensión impar en los bordes, pasada hacia
 * adelante y pasada hacia atrás (mismo esquema que scipy.signal.filtfilt).
 */
function zeroPhaseFilter(
  x: number[],
  sections: Biquad[],
  padSamples: number,
): number[] {
  const n = x.length;
  if (n < 2 || sections.length === 0) return x.slice();
  const pad = Math.max(0, Math.min(padSamples, n - 1));
  const ext = new Array<number>(n + 2 * pad);
  const first = x[0]!;
  const last = x[n - 1]!;
  for (let i = 0; i < pad; i++) {
    ext[i] = 2 * first - x[pad - i]!;
    ext[pad + n + i] = 2 * last - x[n - 2 - i]!;
  }
  for (let i = 0; i < n; i++) ext[pad + i] = x[i]!;

  let y = ext;
  for (const s of sections) y = runBiquad(y, s);
  y.reverse();
  for (const s of sections) y = runBiquad(y, s);
  y.reverse();
  return y.slice(pad, pad + n);
}

function clampSampleRate(sampleRateHz: number | undefined): number {
  const fs = sampleRateHz ?? MD100C_SAMPLE_RATE_HZ;
  if (!Number.isFinite(fs) || fs < 20) return MD100C_SAMPLE_RATE_HZ;
  return Math.min(2000, fs);
}

function isRail(v: number): boolean {
  return v <= ADC12_RAIL_LOW || v >= ADC12_RAIL_HIGH;
}

/**
 * Recorre las rachas pegadas al riel. `onRun` recibe [from, to) de cada una.
 */
function eachRailRun(
  raw: number[],
  onRun: (from: number, to: number) => void,
): void {
  const n = raw.length;
  let i = 0;
  while (i < n) {
    if (!isRail(raw[i]!)) {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < n && isRail(raw[j]!)) j += 1;
    onRun(i, j);
    i = j;
  }
}

/**
 * Huecos de verdad: riel sostenido (dedos fuera, o el aparato dejó de
 * transmitir y el bridge rellenó con ceros) más un poco de recuperación.
 * Un recorte breve no cuenta: con los dedos puestos el ADC también toca
 * el riel y marcarlo borraba la onda entera.
 * Devuelve null si no hay ninguno.
 */
function leadOffMask(raw: number[], fs: number): boolean[] | null {
  const n = raw.length;
  const minRun = Math.round(fs * LEAD_OFF_MIN_SEC);
  const recovery = Math.round(fs * LEAD_OFF_RECOVERY_SEC);
  let mask: boolean[] | null = null;
  eachRailRun(raw, (from, to) => {
    if (to - from < minRun) return;
    mask ??= new Array<boolean>(n).fill(false);
    const end = Math.min(n, to + recovery);
    for (let k = from; k < end; k++) mask[k] = true;
  });
  return mask;
}

/** Recortes cortos: se reparan (no se dibujan como «sin contacto»). */
function clipMask(raw: number[], leadOff: boolean[] | null): boolean[] | null {
  const n = raw.length;
  let mask: boolean[] | null = null;
  eachRailRun(raw, (from, to) => {
    for (let k = from; k < to; k++) {
      if (leadOff?.[k]) continue;
      mask ??= new Array<boolean>(n).fill(false);
      mask[k] = true;
    }
  });
  return mask;
}

/** Puentea los tramos marcados con una recta para que el filtro no «timbre». */
function bridgeMasked(raw: number[], mask: boolean[]): number[] {
  const n = raw.length;
  const out = raw.slice();
  let i = 0;
  while (i < n) {
    if (!mask[i]) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < n && mask[j]) j += 1;
    const left = i > 0 ? raw[i - 1]! : null;
    const right = j < n ? raw[j]! : null;
    for (let k = i; k < j; k++) {
      if (left != null && right != null) {
        const t = (k - i + 1) / (j - i + 1);
        out[k] = left * (1 - t) + right * t;
      } else {
        out[k] = left ?? right ?? 0;
      }
    }
    i = j;
  }
  return out;
}

function bandForMode(mode: EcgFilterMode) {
  return mode === "surgery" ? ECG_SURGERY_FILTER : ECG_FILTER;
}

/**
 * Señal cruda del sensor → trazo limpio centrado en 0 (mismas unidades ADC,
 * misma longitud). Los tramos sin contacto salen como NaN: se dibujan como
 * hueco, no se rellenan con nada inventado.
 */
export function cleanEcgSignal(
  raw: number[] | undefined | null,
  options: CleanEcgOptions = {},
): number[] {
  const x = (raw ?? []).filter((n) => Number.isFinite(n));
  const n = x.length;
  if (n === 0) return [];
  const fs = clampSampleRate(options.sampleRateHz);
  const band = bandForMode(options.mode ?? "monitor");

  if (n < 8) {
    const mean = x.reduce((a, b) => a + b, 0) / n;
    return x.map((v) => v - mean);
  }

  const mask = options.format === "adc12" ? leadOffMask(x, fs) : null;
  const clips =
    mask || options.format === "adc12" ? clipMask(x, mask) : null;
  let input = x;
  if (clips) input = bridgeMasked(input, clips);
  if (mask) input = bridgeMasked(input, mask);

  const nyquist = fs / 2;
  const sections: Biquad[] = [
    ...zeroPhaseHighpass(fs, band.highpassHz, 2),
  ];
  if (band.notchHz < nyquist * 0.9) {
    sections.push(notchSection(fs, band.notchHz, band.notchQ));
  }
  if (band.lowpassHz / zeroPhaseCorrection(4) < nyquist * 0.9) {
    sections.push(...zeroPhaseLowpass(fs, band.lowpassHz, 4));
  }

  const y = zeroPhaseFilter(input, sections, Math.round(fs * 2));
  if (mask) {
    for (let i = 0; i < n; i++) if (mask[i]) y[i] = Number.NaN;
  }
  return y;
}

/**
 * Estrecha una señal ya limpia en modo monitor a la banda de cirugía (1–20 Hz).
 * Conserva NaN (sin contacto). Pensado para pantalla cuando el SQI es bajo:
 * cascada aproximada de monitor→cirugía sin volver al ADC crudo.
 */
export function narrowToSurgeryBand(
  samples: number[],
  sampleRateHz?: number,
): number[] {
  return narrowToDisplayBand(samples, sampleRateHz, "surgery");
}

function narrowToDisplayBand(
  samples: number[],
  sampleRateHz: number | undefined,
  which: "surgery" | "display",
): number[] {
  const fs = clampSampleRate(sampleRateHz);
  const n = samples.length;
  if (n < 8) return samples.slice();
  const band = which === "display" ? ECG_DISPLAY_FILTER : ECG_SURGERY_FILTER;

  const mask = samples.map((v) => !Number.isFinite(v));
  const input = samples.map((v, i) => (mask[i] ? 0 : v));
  const sections: Biquad[] = [
    ...zeroPhaseHighpass(fs, band.highpassHz, 2),
    ...zeroPhaseLowpass(fs, band.lowpassHz, 4),
  ];
  if (band.notchHz < (fs / 2) * 0.9) {
    sections.push(notchSection(fs, band.notchHz, band.notchQ));
  }
  const y = zeroPhaseFilter(input, sections, Math.round(fs * 2));
  for (let i = 0; i < n; i++) if (mask[i]) y[i] = Number.NaN;
  return y;
}

/**
 * Rellena huecos NaN cortos (riel / blink de contacto) para que el filtro y el
 * ensemble de PANTALLA no se rompan. Los huecos largos (≥ maxGapSec) se dejan.
 * Solo para display — el cribado conserva NaN.
 */
export function fillShortGapsForDisplay(
  samples: number[],
  sampleRateHz?: number,
  maxGapSec = 0.45,
): number[] {
  const fs = clampSampleRate(sampleRateHz);
  const maxGap = Math.max(1, Math.round(maxGapSec * fs));
  const out = samples.slice();
  const n = out.length;
  let i = 0;
  while (i < n) {
    if (Number.isFinite(out[i])) {
      i += 1;
      continue;
    }
    const start = i;
    while (i < n && !Number.isFinite(out[i])) i += 1;
    const end = i; // exclusive
    const len = end - start;
    if (len > maxGap) continue;
    const left = start > 0 && Number.isFinite(out[start - 1]) ? out[start - 1]! : null;
    const right = end < n && Number.isFinite(out[end]) ? out[end]! : null;
    for (let k = start; k < end; k++) {
      if (left != null && right != null) {
        const t = (k - start + 1) / (len + 1);
        out[k] = left * (1 - t) + right * t;
      } else {
        out[k] = left ?? right ?? 0;
      }
    }
  }
  return out;
}

/** Media móvil corta (fase cero aprox. centrada) para hiss residual de pantalla. */
export function smoothDisplayTrace(
  samples: number[],
  windowSamples = 5,
): number[] {
  const n = samples.length;
  if (n < 3) return samples.slice();
  const w = Math.max(3, windowSamples | 1); // impar
  const half = (w - 1) >> 1;
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(samples[i])) {
      out[i] = Number.NaN;
      continue;
    }
    let sum = 0;
    let count = 0;
    for (let k = -half; k <= half; k++) {
      const j = i + k;
      if (j < 0 || j >= n) continue;
      const v = samples[j]!;
      if (!Number.isFinite(v)) continue;
      sum += v;
      count += 1;
    }
    out[i] = count > 0 ? sum / count : samples[i]!;
  }
  return out;
}

/**
 * Pipeline de PANTALLA (no cribado): rellena blinks cortos → banda 1–18 Hz
 * → suavizado ligero. El MD100C_P en dedos secos llega muy sucio; esto es lo
 * que usan monitores/finger-ECG para dibujar sin inventar FC clínica.
 */
export function cleanEcgForDisplay(
  cleanMonitor: number[],
  sampleRateHz?: number,
): number[] {
  if (!cleanMonitor.length) return [];
  const filled = fillShortGapsForDisplay(cleanMonitor, sampleRateHz);
  const band = narrowToDisplayBand(filled, sampleRateHz, "display");
  return smoothDisplayTrace(band, 5);
}

/**
 * Banda de QRS de Pan & Tompkins (5–15 Hz), fase cero. Solo para detectar
 * latidos; nunca se dibuja. Los NaN (sin contacto) entran como 0.
 */
export function bandpassQrs(samples: number[], sampleRateHz?: number): number[] {
  const fs = clampSampleRate(sampleRateHz);
  const x = samples.map((v) => (Number.isFinite(v) ? v : 0));
  if (x.length < 8) return x;
  const sections: Biquad[] = [...zeroPhaseHighpass(fs, QRS_BAND.lowHz, 2)];
  if (QRS_BAND.highHz / zeroPhaseCorrection(2) < (fs / 2) * 0.9) {
    sections.push(...zeroPhaseLowpass(fs, QRS_BAND.highHz, 2));
  }
  return zeroPhaseFilter(x, sections, Math.round(fs * 0.5));
}

/** Amplitud RMS de un tono (correlación con seno/coseno a `freqHz`). */
export function toneRms(samples: number[], fs: number, freqHz: number): number {
  if (!samples.length) return 0;
  const w = (2 * Math.PI * freqHz) / fs;
  let re = 0;
  let im = 0;
  for (let i = 0; i < samples.length; i++) {
    re += samples[i]! * Math.cos(w * i);
    im += samples[i]! * Math.sin(w * i);
  }
  // |X(f)|/n = A/2 para un seno de amplitud A; su RMS es A/√2.
  const n = samples.length;
  return (Math.SQRT2 * Math.sqrt(re * re + im * im)) / n;
}
