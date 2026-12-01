import { describe, expect, it } from "vitest";
import {
  ADC12_RAIL_HIGH,
  ADC12_RAIL_LOW,
  ECG_FILTER,
  ECG_SURGERY_FILTER,
  MD100C_SAMPLE_RATE_HZ,
  bandpassQrs,
  cleanEcgSignal,
  narrowToSurgeryBand,
  cleanEcgForDisplay,
  fillShortGapsForDisplay,
  ECG_DISPLAY_FILTER,
  toneRms,
} from "./ecg-preprocess";
import {
  ADC_MID,
  FIXTURE_FS,
  beatsAt,
  regularRTimes,
  toRawAdc,
} from "./ecg-test-fixtures";

const FS = FIXTURE_FS;

function sine(freqHz: number, seconds: number, amp = 100, offset = ADC_MID) {
  const n = Math.round(seconds * FS);
  return Array.from(
    { length: n },
    (_, i) => offset + amp * Math.sin((2 * Math.PI * freqHz * i) / FS),
  );
}

/** Ganancia del filtro a una frecuencia, medida en el centro del tramo. */
function gainAt(
  freqHz: number,
  filter: (x: number[]) => number[],
  seconds = 40,
): number {
  const amp = 100;
  const out = filter(sine(freqHz, seconds, amp));
  const mid = out.slice(Math.round(out.length * 0.25), Math.round(out.length * 0.75));
  return toneRms(mid, FS, freqHz) / (amp / Math.SQRT2);
}

const clean = (x: number[]) => cleanEcgSignal(x, { sampleRateHz: FS });

describe("cleanEcgSignal · respuesta en frecuencia (filtro de monitor)", () => {
  it("la tasa por defecto es la del MD100C_P (250 Hz)", () => {
    expect(MD100C_SAMPLE_RATE_HZ).toBe(250);
    expect(ECG_FILTER).toMatchObject({ highpassHz: 0.67, lowpassHz: 40, notchHz: 60 });
  });

  it("quita la deriva de línea base (0.1 Hz)", () => {
    expect(gainAt(0.1, clean, 80)).toBeLessThan(0.02);
  });

  it("−3 dB en el corte bajo de 0.67 Hz (AHA, fase cero)", () => {
    const g = gainAt(0.67, clean, 80);
    expect(g).toBeGreaterThan(0.66);
    expect(g).toBeLessThan(0.75);
  });

  it("deja pasar intacta la banda del ECG (2–25 Hz)", () => {
    for (const f of [2, 5, 10, 17, 25]) {
      const g = gainAt(f, clean);
      expect(g, `${f} Hz`).toBeGreaterThan(0.95);
      expect(g, `${f} Hz`).toBeLessThan(1.02);
    }
  });

  it("−3 dB en el corte alto de 40 Hz (banda de monitor IEC 60601-2-27)", () => {
    const g = gainAt(40, clean);
    expect(g).toBeGreaterThan(0.64);
    expect(g).toBeLessThan(0.76);
  });

  it("suprime la red eléctrica de 60 Hz y el ruido muscular alto", () => {
    expect(gainAt(60, clean)).toBeLessThan(0.02);
    expect(gainAt(100, clean)).toBeLessThan(0.01);
  });
});

describe("cleanEcgSignal · modo cirugía (1–20 Hz)", () => {
  const surgery = (x: number[]) =>
    cleanEcgSignal(x, { sampleRateHz: FS, mode: "surgery" });

  it("define la banda Mindray/EDAN Surgery", () => {
    expect(ECG_SURGERY_FILTER).toMatchObject({
      highpassHz: 1,
      lowpassHz: 20,
      notchHz: 60,
    });
  });

  it("atenúa más el ruido muscular alto que el modo monitor", () => {
    const gMon = gainAt(30, clean);
    const gSur = gainAt(30, surgery);
    expect(gSur).toBeLessThan(gMon * 0.5);
    expect(gSur).toBeLessThan(0.25);
  });

  it("narrowToSurgeryBand deja pasar ~10 Hz y corta ~30 Hz", () => {
    const mid = sine(10, 20, 100, 0);
    const hi = sine(30, 20, 100, 0);
    const midOut = narrowToSurgeryBand(mid, FS);
    const hiOut = narrowToSurgeryBand(hi, FS);
    const g10 = toneRms(midOut.slice(FS * 4, FS * 16), FS, 10) / (100 / Math.SQRT2);
    const g30 = toneRms(hiOut.slice(FS * 4, FS * 16), FS, 30) / (100 / Math.SQRT2);
    expect(g10).toBeGreaterThan(0.85);
    expect(g30).toBeLessThan(0.25);
  });

  it("narrowToSurgeryBand conserva NaN de sin contacto", () => {
    const x = Array.from({ length: FS * 2 }, (_, i) =>
      i > FS && i < FS + 20 ? Number.NaN : Math.sin(i / 10) * 40,
    );
    const out = narrowToSurgeryBand(x, FS);
    expect(Number.isNaN(out[FS + 5]!)).toBe(true);
    expect(Number.isFinite(out[10]!)).toBe(true);
  });
});

describe("cleanEcgForDisplay · basura del MD100C_P", () => {
  it("define banda de pantalla más cerrada que cirugía", () => {
    expect(ECG_DISPLAY_FILTER).toMatchObject({
      highpassHz: 1,
      lowpassHz: 18,
      notchHz: 60,
    });
  });

  it("rellena blinks cortos de NaN", () => {
    const x = Array.from({ length: FS * 2 }, (_, i) => Math.sin(i / 8) * 50);
    for (let i = FS; i < FS + 40; i++) x[i] = Number.NaN; // 160 ms
    const filled = fillShortGapsForDisplay(x, FS, 0.45);
    expect(filled.slice(FS, FS + 40).every(Number.isFinite)).toBe(true);
  });

  it("atenúa hiss ~30 Hz más que el monitor", () => {
    const hi = Array.from({ length: FS * 20 }, (_, i) =>
      Math.sin((2 * Math.PI * 30 * i) / FS) * 100,
    );
    const mon = cleanEcgSignal(hi, { sampleRateHz: FS });
    const disp = cleanEcgForDisplay(mon, FS);
    const gMon = toneRms(mon.slice(FS * 4, FS * 16), FS, 30);
    const gDisp = toneRms(disp.slice(FS * 4, FS * 16), FS, 30);
    expect(gDisp).toBeLessThan(gMon * 0.6);
  });
});

describe("cleanEcgSignal · sobre latidos", () => {
  const seconds = 30;
  const rTimes = regularRTimes(72, seconds);
  const ideal = beatsAt(rTimes, seconds);
  const raw = toRawAdc(ideal);
  const out = clean(raw);

  it("conserva la longitud y centra en cero", () => {
    expect(out.length).toBe(raw.length);
    const mean = out.reduce((a, b) => a + b, 0) / out.length;
    expect(Math.abs(mean)).toBeLessThan(3);
  });

  it("fase cero: el pico R queda en su sitio (±1 muestra = 4 ms)", () => {
    for (const r of rTimes.slice(2, -2)) {
      const c = Math.round(r * FS);
      let best = c - 20;
      for (let i = c - 20; i <= c + 20; i++) if (out[i]! > out[best]!) best = i;
      expect(Math.abs(best - c), `R en ${r.toFixed(2)} s`).toBeLessThanOrEqual(1);
    }
  });

  it("conserva la altura del QRS (no lo aplana) y quita los estorbos", () => {
    // Sobre la onda ideal sin estorbos el R baja muy poco con el pasa-bajas.
    const c = Math.round(rTimes[10]! * FS);
    expect(out[c]!).toBeGreaterThan(260 * 0.8);
    // La deriva de ±120 cuentas y los 60 Hz ya no están.
    expect(toneRms(out, FS, 0.25)).toBeLessThan(6);
    expect(toneRms(out, FS, 60)).toBeLessThan(1);
    // Lo que queda se parece a la onda ideal (misma forma, sin retraso).
    // (La ideal trae nivel de continua; el pasa-altas lo quita por diseño.)
    const idealMean = ideal.reduce((a, b) => a + b, 0) / ideal.length;
    let num = 0;
    let da = 0;
    let db = 0;
    for (let i = FS; i < out.length - FS; i++) {
      const ref = ideal[i]! - idealMean;
      num += out[i]! * ref;
      da += out[i]! ** 2;
      db += ref ** 2;
    }
    expect(num / Math.sqrt(da * db)).toBeGreaterThan(0.95);
  });
});

describe("cleanEcgSignal · sin contacto", () => {
  const seconds = 20;
  const raw = toRawAdc(beatsAt(regularRTimes(72, seconds), seconds));
  // Dedos fuera de 8 a 11 s: el ADC se pega al riel bajo.
  for (let i = 8 * FS; i < 11 * FS; i++) raw[i] = ADC12_RAIL_LOW - 8;

  it("marca el tramo saturado como hueco (NaN) con formato adc12", () => {
    const out = cleanEcgSignal(raw, { sampleRateHz: FS, format: "adc12" });
    expect(out.length).toBe(raw.length);
    for (let i = 8 * FS; i < 11 * FS; i++) expect(Number.isNaN(out[i]!)).toBe(true);
    expect(Number.isFinite(out[6 * FS]!)).toBe(true);
    expect(Number.isFinite(out[13 * FS]!)).toBe(true);
  });

  it("los ceros de pausa del bridge también son hueco", () => {
    const paused = raw.slice();
    for (let i = 8 * FS; i < 11 * FS; i++) paused[i] = 0;
    const out = cleanEcgSignal(paused, { sampleRateHz: FS, format: "adc12" });
    expect(Number.isNaN(out[9 * FS]!)).toBe(true);
    // El hueco no deja un transitorio enorme en la señal vecina.
    const near = out.slice(12 * FS, 15 * FS).filter(Number.isFinite);
    expect(Math.max(...near.map(Math.abs))).toBeLessThan(400);
  });

  it("un recorte breve con los dedos puestos no es «sin contacto»", () => {
    const raw = toRawAdc(beatsAt(regularRTimes(72, seconds), seconds));
    // 40 ms pegado al riel: el amplificador recorta, los dedos siguen ahí.
    const at = 9 * FS;
    for (let i = at; i < at + Math.round(0.04 * FS); i++) raw[i] = ADC12_RAIL_LOW - 8;
    const out = cleanEcgSignal(raw, { sampleRateHz: FS, format: "adc12" });
    expect(out.every(Number.isFinite)).toBe(true);
    // Y el latido de al lado sigue en su sitio.
    const r = regularRTimes(72, seconds).find((t) => t > 9.3)!;
    const c = Math.round(r * FS);
    expect(out[c]!).toBeGreaterThan(150);
  });

  it("riel sostenido (dedos fuera) sí se dibuja como hueco", () => {
    const raw = toRawAdc(beatsAt(regularRTimes(72, seconds), seconds));
    // ≥0.75 s de riel = lead-off (antes 0.4 s; apretar breve ya no cuenta).
    for (let i = 8 * FS; i < 8 * FS + Math.round(0.9 * FS); i++) {
      raw[i] = ADC12_RAIL_LOW - 8;
    }
    const out = cleanEcgSignal(raw, { sampleRateHz: FS, format: "adc12" });
    expect(Number.isNaN(out[8 * FS + 100]!)).toBe(true);
    expect(Number.isFinite(out[7 * FS]!)).toBe(true);
    expect(Number.isFinite(out[10 * FS]!)).toBe(true);
  });

  it("riel corto (~0.5 s) por apretar no se marca como lead-off", () => {
    const raw = toRawAdc(beatsAt(regularRTimes(72, seconds), seconds));
    for (let i = 8 * FS; i < 8 * FS + Math.round(0.5 * FS); i++) {
      raw[i] = ADC12_RAIL_HIGH + 4;
    }
    const out = cleanEcgSignal(raw, { sampleRateHz: FS, format: "adc12" });
    expect(out.slice(8 * FS, 8 * FS + Math.round(0.5 * FS)).every(Number.isFinite)).toBe(
      true,
    );
  });

  it("sin formato conocido no inventa huecos", () => {
    const out = cleanEcgSignal(raw, { sampleRateHz: FS });
    expect(out.every(Number.isFinite)).toBe(true);
  });

  it("entrada vacía → salida vacía", () => {
    expect(cleanEcgSignal([])).toEqual([]);
    expect(cleanEcgSignal(null)).toEqual([]);
  });
});

describe("bandpassQrs (banda de detección Pan–Tompkins 5–15 Hz)", () => {
  const qrs = (x: number[]) => bandpassQrs(x, FS);
  it("pasa el QRS (10 Hz) y atenúa onda T/deriva (1 Hz) y músculo (40 Hz)", () => {
    expect(gainAt(10, qrs)).toBeGreaterThan(0.75);
    expect(gainAt(1, qrs)).toBeLessThan(0.05);
    expect(gainAt(40, qrs)).toBeLessThan(0.05);
  });
});
