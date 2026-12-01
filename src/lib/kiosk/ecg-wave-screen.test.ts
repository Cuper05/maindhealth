import { describe, expect, it } from "vitest";
import { cleanEcgSignal } from "./ecg-preprocess";
import {
  TEMPLATE_SQI_ACCEPTABLE,
  analyzeEcgWave,
  assessLiveEcgContact,
  assessEcgCaptureAcceptability,
  longestFiniteRunSec,
  ECG_MIN_CONTINUOUS_USEFUL_SEC,
  ECG_MIN_RELIABLE_SEC,
  ECG_MIN_USEFUL_SEC,
  ECG_MAX_LEAD_OFF_FRAC,
  ECG_DEVICE_OX_MAX_DIFF_BPM,
  assessRrIrregularity,
  beatTemplateSqi,
  detectQrs,
  ecgFlagsToCsv,
  parseEcgFlagsCsv,
  selectBestEcgWindow,
} from "./ecg-wave-screen";
import {
  ADC_MID,
  FIXTURE_FS,
  beatsAt,
  motionArtifact,
  rTimesFromRr,
  regularRTimes,
  toRawAdc,
} from "./ecg-test-fixtures";
import {
  DEMO_ECG_SAMPLE_RATE_HZ,
  ECG_STRIP_SECONDS,
  buildDemoEcgWave,
  buildLiveMeasuredRhythmWave,
  buildMeasuredRhythmWave,
  selectClinicalEcgStrip,
  selectDisplayEcgStrip,
  selectLiveDisplayEcgStrip,
} from "./station-ecg";

const FS = FIXTURE_FS;

/** Crudo tipo MD100C_P (deriva + 60 Hz + ruido) → trazo limpio. */
function cleanBeats(rTimes: number[], seconds: number, amplitude = 260): number[] {
  return cleanEcgSignal(toRawAdc(beatsAt(rTimes, seconds, amplitude)), {
    sampleRateHz: FS,
    format: "adc12",
  });
}

function cleanRegular(bpm: number, seconds = 30): number[] {
  return cleanBeats(regularRTimes(bpm, seconds), seconds);
}

/** Puro movimiento, sin latidos distinguibles. */
function cleanMotion(seconds: number, seed = 11): number[] {
  return cleanEcgSignal(
    motionArtifact(seconds, seed).map((v) => Math.round(ADC_MID + v)),
    { sampleRateHz: FS, format: "adc12" },
  );
}

const pre = { sampleRateHz: FS, alreadyPreprocessed: true } as const;

describe("detectQrs (Pan–Tompkins)", () => {
  it("encuentra cada latido en su sitio a 72 lpm", () => {
    const seconds = 30;
    const rTimes = regularRTimes(72, seconds);
    const peaks = detectQrs(cleanBeats(rTimes, seconds), FS);
    expect(peaks.length).toBeGreaterThanOrEqual(rTimes.length - 2);
    expect(peaks.length).toBeLessThanOrEqual(rTimes.length);
    for (const p of peaks) {
      const nearest = Math.min(...rTimes.map((r) => Math.abs(r * FS - p)));
      expect(nearest).toBeLessThanOrEqual(2);
    }
  });

  it("no cuenta la onda T como latido aunque sea alta", () => {
    const seconds = 30;
    const rTimes = regularRTimes(60, seconds);
    const wave = beatsAt(rTimes, seconds);
    // T de 60 % del R, más alta que en el latido normal.
    for (const r of rTimes) {
      for (let i = 0; i < wave.length; i++) {
        const u = i / FS - (r + 0.25);
        if (Math.abs(u) < 0.3) wave[i]! += 110 * Math.exp(-(u * u) / (2 * 0.05 ** 2));
      }
    }
    const peaks = detectQrs(
      cleanEcgSignal(toRawAdc(wave), { sampleRateHz: FS, format: "adc12" }),
      FS,
    );
    expect(Math.abs(peaks.length - rTimes.length)).toBeLessThanOrEqual(2);
  });

  it("funciona con el QRS invertido (dedos al revés)", () => {
    const seconds = 30;
    const rTimes = regularRTimes(72, seconds);
    const inverted = cleanBeats(rTimes, seconds, -260);
    const peaks = detectQrs(inverted, FS);
    expect(Math.abs(peaks.length - rTimes.length)).toBeLessThanOrEqual(2);
    for (const p of peaks) expect(inverted[p]!).toBeLessThan(-150);
  });

  it("sigue latidos irregulares sin perder ni duplicar", () => {
    const seconds = 40;
    const rTimes = rTimesFromRr([0.62, 1.05, 0.7, 0.95, 0.6, 1.1, 0.8], seconds);
    const peaks = detectQrs(cleanBeats(rTimes, seconds), FS);
    expect(Math.abs(peaks.length - rTimes.length)).toBeLessThanOrEqual(2);
  });

  it("trazo muy corto → sin latidos", () => {
    expect(detectQrs(cleanRegular(72, 1), FS)).toEqual([]);
  });
});

describe("calidad de señal (Orphanidou: plantilla de latido)", () => {
  it("latidos limpios correlacionan con su plantilla", () => {
    const sig = cleanRegular(72, 20);
    const sqi = beatTemplateSqi(sig, detectQrs(sig, FS), FS);
    expect(sqi).not.toBeNull();
    expect(sqi!).toBeGreaterThan(0.9);
  });

  it("el movimiento puro queda bajo el umbral aceptable", () => {
    for (const seed of [11, 23, 42]) {
      const sig = cleanMotion(20, seed);
      const sqi = beatTemplateSqi(sig, detectQrs(sig, FS), FS);
      // Movimiento: por debajo del umbral estricto Orphanidou (0.66).
      if (sqi != null) expect(sqi, `seed ${seed}`).toBeLessThan(0.66);
    }
  });

  it("selectBestEcgWindow elige el tramo quieto, no el movido", () => {
    // 25 s de movimiento + 20 s quieto + 15 s de movimiento.
    const quiet = beatsAt(regularRTimes(72, 20), 20);
    const a = motionArtifact(25, 5);
    const b = motionArtifact(15, 9);
    const raw = [...a, ...quiet, ...b].map((v) => Math.round(ADC_MID + v));
    const sig = cleanEcgSignal(raw, { sampleRateHz: FS, format: "adc12" });
    const w = selectBestEcgWindow(sig, FS, 10);
    expect(w.acceptable).toBe(true);
    expect(w.end - w.start).toBe(10 * FS);
    expect(w.start).toBeGreaterThanOrEqual(24 * FS);
    expect(w.end).toBeLessThanOrEqual(46 * FS);
  });

  it("trazo más corto que la ventana → se devuelve entero", () => {
    const sig = cleanRegular(72, 6);
    const w = selectBestEcgWindow(sig, FS, 10);
    expect(w.start).toBe(0);
    expect(w.end).toBe(sig.length);
  });
});

describe("analyzeEcgWave", () => {
  it("marca poor_signal con pocos puntos", () => {
    const r = analyzeEcgWave([1, 2, 3, 4, 5]);
    expect(r.quality).toBe("poor");
    expect(r.flags).toEqual(["poor_signal"]);
    expect(r.estimatedHr).toBeNull();
  });

  it("señal plana → poor sin sospechas clínicas", () => {
    const flat = Array.from({ length: FS * 15 }, () => ADC_MID);
    const r = analyzeEcgWave(flat, { sampleRateHz: FS, format: "adc12" });
    expect(r.quality).toBe("poor");
    expect(r.flags).toEqual(["poor_signal"]);
  });

  it("ritmo regular ~72: buena señal, FC correcta y sin banderas", () => {
    const r = analyzeEcgWave(cleanRegular(72, 40), pre);
    expect(r.quality).toBe("good");
    expect(r.estimatedHr).not.toBeNull();
    expect(Math.abs(r.estimatedHr! - 72)).toBeLessThanOrEqual(2);
    expect(r.flags).toEqual([]);
    expect(r.signalQualityIndex!).toBeGreaterThan(0.9);
    expect(r.summaryEs).toMatch(/sin discrepancias evidentes|ritmo aparente regular/);
    expect(r.summaryEs).toMatch(/latidos/);
    expect(r.disclaimerEs.toLowerCase()).toMatch(/no diagnostica|no es diagn/);
  });

  it("da el mismo resultado partiendo del crudo del sensor", () => {
    const seconds = 40;
    const raw = toRawAdc(beatsAt(regularRTimes(72, seconds), seconds));
    const r = analyzeEcgWave(raw, { sampleRateHz: FS, format: "adc12" });
    expect(r.quality).toBe("good");
    expect(Math.abs(r.estimatedHr! - 72)).toBeLessThanOrEqual(2);
  });

  it("bradicardia estimada < 60", () => {
    const r = analyzeEcgWave(cleanRegular(48, 40), pre);
    expect(r.flags).toContain("bradycardia");
    expect(Math.abs(r.estimatedHr! - 48)).toBeLessThanOrEqual(2);
  });

  it("taquicardia estimada > 100", () => {
    const r = analyzeEcgWave(cleanRegular(125, 40), pre);
    expect(r.flags).toContain("tachycardia");
    expect(Math.abs(r.estimatedHr! - 125)).toBeLessThanOrEqual(3);
  });

  it("QRS invertido: misma FC", () => {
    const seconds = 40;
    const r = analyzeEcgWave(cleanBeats(regularRTimes(72, seconds), seconds, -260), pre);
    expect(Math.abs(r.estimatedHr! - 72)).toBeLessThanOrEqual(2);
    expect(r.flags).not.toContain("poor_signal");
  });

  it("puro movimiento: no inventa FC ni taquicardia", () => {
    for (const seed of [11, 23, 42, 77]) {
      const r = analyzeEcgWave(cleanMotion(60, seed), pre);
      expect(r.estimatedHr, `seed ${seed}`).toBeNull();
      expect(r.flags).not.toContain("tachycardia");
      expect(r.flags).not.toContain("bradycardia");
      expect(r.flags).not.toContain("irregular");
      expect(r.flags).not.toContain("possible_af");
      expect(
        r.flags.includes("low_confidence") || r.flags.includes("poor_signal"),
      ).toBe(true);
      expect(r.quality).not.toBe("good");
    }
  });

  it("movimiento + un tramo quieto: la FC sale solo del tramo quieto", () => {
    const quiet = beatsAt(regularRTimes(66, 25), 25);
    const raw = [...motionArtifact(30, 5), ...quiet, ...motionArtifact(20, 9)].map(
      (v) => Math.round(ADC_MID + v),
    );
    const r = analyzeEcgWave(raw, { sampleRateHz: FS, format: "adc12" });
    expect(r.estimatedHr).not.toBeNull();
    expect(Math.abs(r.estimatedHr! - 66)).toBeLessThanOrEqual(3);
    expect(r.flags).not.toContain("tachycardia");
    expect(r.flags).not.toContain("poor_signal");
  });

  it("dedos fuera más de la mitad del tiempo → repetir", () => {
    const seconds = 40;
    const raw = toRawAdc(beatsAt(regularRTimes(72, seconds), seconds));
    for (let i = 10 * FS; i < 36 * FS; i++) raw[i] = 0;
    const r = analyzeEcgWave(raw, { sampleRateHz: FS, format: "adc12" });
    expect(r.quality).toBe("poor");
    expect(r.flags).toEqual(["poor_signal"]);
    expect(r.leadOffFraction).toBeGreaterThan(0.5);
    expect(r.summaryEs).toMatch(/fuera de las placas/);
  });

  it("un rato sin contacto no impide leer el resto", () => {
    const seconds = 50;
    const raw = toRawAdc(beatsAt(regularRTimes(72, seconds), seconds));
    for (let i = 5 * FS; i < 12 * FS; i++) raw[i] = 0;
    const r = analyzeEcgWave(raw, { sampleRateHz: FS, format: "adc12" });
    expect(Math.abs(r.estimatedHr! - 72)).toBeLessThanOrEqual(2);
    expect(r.leadOffFraction).toBeGreaterThan(0.1);
    expect(r.flags).not.toContain("irregular");
  });

  it("hr_mismatch si el oxímetro difiere más de 12 lpm", () => {
    const sig = cleanRegular(72, 40);
    expect(analyzeEcgWave(sig, { ...pre, oximeterHr: 90 }).flags).toContain("hr_mismatch");
    expect(analyzeEcgWave(sig, { ...pre, oximeterHr: 75 }).flags).not.toContain(
      "hr_mismatch",
    );
  });

  it("device_hr_mismatch solo con SQI usable y desacuerdo vs ECG", () => {
    const sig = cleanRegular(72, 40);
    const bad = analyzeEcgWave(sig, { ...pre, deviceHr: 110, oximeterHr: 72 });
    expect(bad.flags).toContain("device_hr_mismatch");
    const ok = analyzeEcgWave(sig, { ...pre, deviceHr: 74, oximeterHr: 72 });
    expect(ok.flags).not.toContain("device_hr_mismatch");
    const motion = analyzeEcgWave(cleanMotion(40, 3), {
      ...pre,
      deviceHr: 140,
    });
    expect(motion.flags).not.toContain("device_hr_mismatch");
  });

  it("selectClinicalEcgStrip entrega la señal limpia (no sintética)", () => {
    const sig = cleanRegular(72, 40);
    const strip = selectClinicalEcgStrip(sig, {
      sampleRateHz: FS,
      windowSec: ECG_STRIP_SECONDS,
    });
    expect(strip.samples.length).toBe(ECG_STRIP_SECONDS * FS);
    expect(strip.beatCount).toBeGreaterThan(8);
    // Misma energía relativa que la señal limpia (no plantilla ECGSYN fija).
    const srcMax = Math.max(...sig.map(Math.abs));
    const stripMax = Math.max(
      ...strip.samples.filter(Number.isFinite).map((v) => Math.abs(v)),
    );
    expect(stripMax).toBeGreaterThan(srcMax * 0.3);
  });

  it("la onda del modo demo pasa el cribado con su propia tasa", () => {
    const r = analyzeEcgWave(buildDemoEcgWave(30, 72), {
      sampleRateHz: DEMO_ECG_SAMPLE_RATE_HZ,
      alreadyPreprocessed: true,
    });
    expect(r.quality).toBe("good");
    expect(Math.abs(r.estimatedHr! - 72)).toBeLessThanOrEqual(2);
  });
});

describe("assessRrIrregularity", () => {
  it("RR limpios muy irregulares → irregular (FA desactivada en lead de dedos)", () => {
    const rr = [
      0.55, 1.1, 0.6, 1.05, 0.58, 1.15, 0.62, 1.0, 0.57, 1.12, 0.65, 1.08,
      0.55, 1.18, 0.6, 1.02,
    ];
    const rhythm = assessRrIrregularity(rr, { peakCount: 20, outlierFrac: 0.05 });
    expect(rhythm.irregular).toBe(true);
    expect(rhythm.possibleAf).toBe(false);
  });

  it("RR regulares → no irregular", () => {
    const rr = [0.83, 0.85, 0.84, 0.86, 0.83, 0.85, 0.84];
    expect(assessRrIrregularity(rr).irregular).toBe(false);
  });
});

describe("assessLiveEcgContact", () => {
  it("sin datos aún → esperando + INOP", () => {
    const live = assessLiveEcgContact([], pre);
    expect(live.message).toMatch(/Esperando/);
    expect(live.inop).toBe(true);
  });

  it("dedos fuera ahora mismo → avisa sin contacto (sin ocultar onda)", () => {
    const sig = cleanRegular(72, 15);
    for (let i = sig.length - FS; i < sig.length; i++) sig[i] = Number.NaN;
    const live = assessLiveEcgContact(sig, pre);
    expect(live.quality).toBe("poor");
    expect(live.inop).toBe(true);
    expect(live.message).toMatch(/sin contacto/i);
  });

  it("saturación reciente (ADC a riel) → pide aflojar", () => {
    const sig = cleanRegular(72, 15);
    // Último medio segundo: ~50 % huecos (saturación intermitente).
    for (let i = sig.length - FS; i < sig.length; i += 2) sig[i] = Number.NaN;
    const live = assessLiveEcgContact(sig, pre);
    expect(live.quality).toBe("poor");
    expect(live.inop).toBe(true);
    expect(live.message).toMatch(/satura|afloje/i);
  });

  it("señal quieta → buena señal con FC", () => {
    const live = assessLiveEcgContact(cleanRegular(72, 20), pre);
    expect(live.quality).toBe("good");
    expect(live.inop).toBe(false);
    expect(live.message).toMatch(/Buena señal/);
    expect(live.message).toMatch(/FC est\. ~7[0-4] lpm/);
  });

  it("movimiento → avisa ruido; no presume FC", () => {
    const live = assessLiveEcgContact(cleanMotion(20, 23), pre);
    expect(live.quality).not.toBe("good");
    expect(live.inop).toBe(true);
    expect(live.message).toMatch(/ruido|quieto|limpia/i);
    expect(live.message).not.toMatch(/FC est/);
  });

  it("reacciona a lo reciente: tras moverse, 12 s quietos ya cuentan", () => {
    const quiet = beatsAt(regularRTimes(72, 12), 12);
    const raw = [...motionArtifact(8, 5), ...quiet].map((v) => Math.round(ADC_MID + v));
    const sig = cleanEcgSignal(raw, { sampleRateHz: FS, format: "adc12" });
    const live = assessLiveEcgContact(sig, pre);
    expect(live.quality).toBe("good");
    expect(live.inop).toBe(false);
  });
});

describe("selectDisplayEcgStrip (display limpio + mediano AHA)", () => {
  it("señal limpia → display band + ritmo ensemble/paced", () => {
    const sig = cleanRegular(72, 40);
    const strip = selectDisplayEcgStrip(sig, {
      sampleRateHz: FS,
      windowSec: ECG_STRIP_SECONDS,
      fallbackBpm: 72,
    });
    expect(strip.samples.length).toBe(ECG_STRIP_SECONDS * FS);
    expect(strip.filterMode).toBe("surgery");
    expect(["ensemble", "paced"]).toContain(strip.rhythmMode);
    expect(Math.abs((strip.displayBpm ?? 0) - 72)).toBeLessThanOrEqual(3);
    expect(detectQrs(strip.samples, FS).length).toBeGreaterThanOrEqual(8);
  });

  it("movimiento → sigue dibujando ensemble/paced limpio (no scribble)", () => {
    const strip = selectDisplayEcgStrip(cleanMotion(40, 7), {
      sampleRateHz: FS,
      windowSec: ECG_STRIP_SECONDS,
      fallbackBpm: 72,
    });
    expect(strip.filterMode).toBe("surgery");
    expect(["ensemble", "paced"]).toContain(strip.rhythmMode);
    expect(strip.samples.length).toBe(ECG_STRIP_SECONDS * FS);
    expect(detectQrs(strip.samples, FS).length).toBeGreaterThanOrEqual(6);
  });

  it("en vivo siempre limpia con ensemble/paced (nunca crudo)", () => {
    const live = selectLiveDisplayEcgStrip(cleanRegular(72, 20), {
      sampleRateHz: FS,
      liveSec: 4,
      fallbackBpm: 72,
    });
    expect(live.samples.length).toBe(4 * FS);
    expect(live.filterMode).toBe("surgery");
    expect(["ensemble", "paced"]).toContain(live.rhythmMode);
    expect(detectQrs(live.samples, FS).length).toBeGreaterThanOrEqual(3);
  });
});

describe("longestFiniteRunSec + assessEcgCaptureAcceptability", () => {
  it("mide el tramo continuo más largo", () => {
    const sig = cleanRegular(72, 12);
    // 2 s de hueco en medio.
    for (let i = 5 * FS; i < 7 * FS; i++) sig[i] = Number.NaN;
    expect(longestFiniteRunSec(sig, FS)).toBeCloseTo(5, 1);
  });

  it("rechaza lead-off alto o tramo continuo corto", () => {
    const short = cleanRegular(72, 40);
    // Deja solo ~3 s continuos útiles y el resto NaN → rail alto.
    for (let i = 3 * FS; i < short.length; i++) short[i] = Number.NaN;
    const screen = analyzeEcgWave(short, pre);
    const accept = assessEcgCaptureAcceptability(short, screen, FS);
    expect(accept.ok).toBe(false);
    expect(accept.continuousUsefulSec).toBeLessThan(ECG_MIN_CONTINUOUS_USEFUL_SEC);
    expect(
      accept.leadOffFraction > ECG_MAX_LEAD_OFF_FRAC ||
        accept.continuousUsefulSec < ECG_MIN_CONTINUOUS_USEFUL_SEC ||
        accept.usefulSec < ECG_MIN_USEFUL_SEC,
    ).toBe(true);
  });

  it("acepta señal quieta larga con FC y SQI alto", () => {
    const sig = cleanRegular(72, 40);
    const screen = analyzeEcgWave(sig, { ...pre, oximeterHr: 72, deviceHr: 73 });
    const accept = assessEcgCaptureAcceptability(sig, screen, FS);
    expect(screen.estimatedHr).not.toBeNull();
    expect(screen.signalQualityIndex).toBeGreaterThanOrEqual(TEMPLATE_SQI_ACCEPTABLE);
    expect(screen.reliableSec).toBeGreaterThanOrEqual(ECG_MIN_RELIABLE_SEC);
    expect(accept.ok).toBe(true);
    expect(accept.continuousUsefulSec).toBeGreaterThanOrEqual(
      ECG_MIN_CONTINUOUS_USEFUL_SEC,
    );
    expect(accept.usefulSec).toBeGreaterThanOrEqual(ECG_MIN_USEFUL_SEC);
  });

  it("no rechaza solo porque FC del aparato discrepa del SpO₂", () => {
    const sig = cleanRegular(72, 40);
    const screen = analyzeEcgWave(sig, {
      ...pre,
      oximeterHr: 72,
      deviceHr: 72 + ECG_DEVICE_OX_MAX_DIFF_BPM + 5,
    });
    const accept = assessEcgCaptureAcceptability(sig, screen, FS);
    // El byte del MD100C miente a menudo; el gate no debe tumbar una onda buena.
    expect(accept.ok).toBe(true);
    expect(screen.flags).toContain("device_hr_mismatch");
  });

  it("rechaza SQI bajo aunque haya muchos segundos de contacto", () => {
    const motion = cleanMotion(40, 7);
    const screen = analyzeEcgWave(motion, pre);
    const accept = assessEcgCaptureAcceptability(motion, {
      ...screen,
      // Simula captura larga con riel bajo pero latidos no correlacionados.
      quality: "fair",
      flags: [],
      estimatedHr: 88,
      leadOffFraction: 0.05,
      signalQualityIndex: 0.25,
      reliableSec: 2,
      oximeterHr: null,
      summaryEs: "ruido",
    }, FS);
    expect(accept.ok).toBe(false);
    expect(accept.reason).toMatch(/SQI/i);
  });

  it("acepta electrodo seco con SQI usable + SpO₂ aunque no haya FC ECG", () => {
    const sig = cleanRegular(72, 40);
    const accept = assessEcgCaptureAcceptability(sig, {
      quality: "fair",
      flags: ["low_confidence"],
      estimatedHr: null,
      leadOffFraction: 0.02,
      signalQualityIndex: 0.52,
      reliableSec: 0,
      oximeterHr: 72,
      deviceHr: 110,
      summaryEs: "sin FC confiable",
    }, FS);
    expect(accept.ok).toBe(true);
  });
});

describe("buildMeasuredRhythmWave (generación a partir de la medición)", () => {
  it("con latidos limpios genera tira ensemble o paced con FC ~72", () => {
    const sig = cleanRegular(72, 40);
    const { samples, mode, displayBpm, beatCount } = buildMeasuredRhythmWave(sig, {
      sampleRateHz: FS,
      windowSec: ECG_STRIP_SECONDS,
      fallbackBpm: 80,
    });
    expect(samples.length).toBe(ECG_STRIP_SECONDS * FS);
    expect(beatCount).toBeGreaterThan(8);
    expect(Math.abs(displayBpm - 72)).toBeLessThanOrEqual(3);
    expect(["ensemble", "paced"]).toContain(mode);
    expect(detectQrs(samples, FS).length).toBeGreaterThanOrEqual(8);
    expect(Math.max(...samples.map(Math.abs))).toBeGreaterThan(120);
  });

  it("sin R claros usa el oxímetro y dibuja PQRST a ese ritmo", () => {
    const flat = Array.from({ length: FS * 20 }, () => 0);
    const { samples, mode, displayBpm } = buildMeasuredRhythmWave(flat, {
      sampleRateHz: FS,
      windowSec: 10,
      fallbackBpm: 66,
    });
    expect(mode).toBe("paced");
    expect(displayBpm).toBe(66);
    expect(detectQrs(samples, FS).length).toBeGreaterThanOrEqual(8);
  });

  it("en vivo genera 4 s al ritmo medido", () => {
    const live = buildLiveMeasuredRhythmWave(cleanRegular(72, 25), {
      sampleRateHz: FS,
      liveSec: 4,
      fallbackBpm: 72,
    });
    expect(["ensemble", "paced"]).toContain(live.mode);
    expect(live.samples.length).toBe(4 * FS);
    expect(detectQrs(live.samples, FS).length).toBeGreaterThanOrEqual(3);
  });
});

describe("banderas CSV", () => {
  it("ida y vuelta, ignorando basura", () => {
    expect(ecgFlagsToCsv(["bradycardia", "low_confidence"])).toBe(
      "bradycardia,low_confidence",
    );
    expect(parseEcgFlagsCsv("bradycardia, nope ,low_confidence")).toEqual([
      "bradycardia",
      "low_confidence",
    ]);
    expect(parseEcgFlagsCsv("")).toEqual([]);
  });
});
