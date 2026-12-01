import { describe, expect, it } from "vitest";
import { analyzeEcgWave, assessRrIrregularity } from "./ecg-wave-screen";
import {
  buildDisplaySinusFromSamples,
  buildMeasuredSinusWave,
  buildPatientSinusLive,
  buildSinusRhythmWave,
  buildSyntheticEcgWave,
  estimateHrForDisplay,
  findRealRPeaks,
  interpretAsSinusRhythmWave,
  stripProtocolConstant,
} from "./station-ecg";

describe("stripProtocolConstant", () => {
  it("quita el 34 intercalado del MD100C_P", () => {
    const raw = [34, 146, 34, 147, 34, 152, 34, 138, 34, 135];
    expect(stripProtocolConstant(raw)).toEqual([146, 147, 152, 138, 135]);
  });
});

/** Onda ~60 Hz (tasa post-filtro MD100C) con latidos a `bpm` (QRS ancho ~80 ms). */
function syntheticAtBpm(bpm: number, seconds = 20, sampleRate = 60): number[] {
  const n = seconds * sampleRate;
  const samplesPerBeat = Math.max(8, Math.round((60 / bpm) * sampleRate));
  const qrsHalf = Math.max(2, Math.round(sampleRate * 0.04));
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const phase = i % samplesPerBeat;
    let y = 500;
    const rPeak = Math.floor(samplesPerBeat * 0.26);
    const dR = Math.abs(phase - rPeak);
    if (dR <= qrsHalf) {
      const u = 1 - dR / qrsHalf;
      y += 220 * u * u;
    } else if (phase > rPeak + qrsHalf && phase < rPeak + qrsHalf + 4) {
      y -= 35;
    } else if (phase > samplesPerBeat * 0.55 && phase < samplesPerBeat * 0.7) {
      const u = (phase - samplesPerBeat * 0.55) / (samplesPerBeat * 0.15);
      y += 18 * Math.sin(u * Math.PI);
    }
    y += Math.sin(i / 25) * 3;
    out.push(y);
  }
  return out;
}

/**
 * RR irregulares ~70 lpm medios (cribado tipo FA): QRS claros, sin ruido
 * que multiplique picos; CV alto tras el filtro ±40% de FC.
 */
function irregularWave(seconds = 50, sampleRate = 60): number[] {
  const out: number[] = [];
  const gaps = [
    0.55, 1.1, 0.6, 1.05, 0.58, 1.15, 0.62, 1.0, 0.57, 1.12, 0.65, 1.08, 0.55,
    1.18, 0.6, 1.02, 0.58, 1.1, 0.63, 1.05,
  ];
  let gapIdx = 0;
  let nextPeak = Math.round(gaps[0]! * sampleRate);
  const total = seconds * sampleRate;
  const qrsHalf = Math.max(3, Math.round(sampleRate * 0.05));
  for (let t = 0; t < total; t++) {
    let y = 500;
    const dR = Math.abs(t - nextPeak);
    if (dR <= qrsHalf) {
      const u = 1 - dR / qrsHalf;
      y += 280 * u * u;
    } else if (t > nextPeak + qrsHalf && t < nextPeak + qrsHalf + 3) {
      y -= 45;
    }
    const tRel = t - nextPeak;
    if (tRel > sampleRate * 0.18 && tRel < sampleRate * 0.4) {
      const u =
        (tRel - sampleRate * 0.18) / Math.max(1, sampleRate * 0.22);
      y += 35 * Math.sin(Math.min(1, Math.max(0, u)) * Math.PI);
    }
    out.push(y);
    if (t === nextPeak + qrsHalf) {
      gapIdx = (gapIdx + 1) % gaps.length;
      nextPeak += Math.round(gaps[gapIdx]! * sampleRate);
    }
  }
  return out;
}

describe("analyzeEcgWave", () => {
  it("marca poor_signal con pocos puntos", () => {
    const r = analyzeEcgWave([1, 2, 3, 4, 5]);
    expect(r.quality).toBe("poor");
    expect(r.flags).toContain("poor_signal");
    expect(r.flags).not.toContain("possible_af");
  });

  it("acepta buffers cortos post-filtro (~120–200 pts) si hay morfología", () => {
    // ~5 s @ 60 Hz: suficiente tras asentamiento IIR (~1 s) y < umbral viejo 360.
    const wave = syntheticAtBpm(72, 5, 60); // 300 pts
    expect(wave.length).toBeGreaterThan(90);
    expect(wave.length).toBeLessThan(360);
    const r = analyzeEcgWave(wave);
    expect(r.flags).not.toContain("poor_signal");
    expect(["good", "fair"]).toContain(r.quality);
  });

  it("señal plana → poor sin sospechas clínicas", () => {
    const flat = Array.from({ length: 60 * 15 }, () => 100);
    const r = analyzeEcgWave(flat);
    expect(r.quality).toBe("poor");
    expect(r.flags).toEqual(["poor_signal"]);
  });

  it("onda sintética regular ~72: sin flags fuertes", () => {
    const wave = buildSyntheticEcgWave(60 * 18);
    const r = analyzeEcgWave(syntheticAtBpm(72, 22));
    expect(["good", "fair"]).toContain(r.quality);
    expect(r.flags).not.toContain("poor_signal");
    expect(r.flags).not.toContain("possible_af");
    expect(r.estimatedHr).not.toBeNull();
    if (r.estimatedHr != null) {
      expect(r.estimatedHr).toBeGreaterThan(55);
      expect(r.estimatedHr).toBeLessThan(95);
    }
    expect(r.disclaimerEs.toLowerCase()).toContain("no es diagnóstico");
    void wave;
  });

  it("bradicardia estimada < 60 (protocolo adulto)", () => {
    const r = analyzeEcgWave(syntheticAtBpm(48, 30));
    expect(r.quality).not.toBe("poor");
    expect(r.flags).toContain("bradycardia");
    expect(r.estimatedHr).not.toBeNull();
    if (r.estimatedHr != null) {
      expect(r.estimatedHr).toBeLessThan(60);
    }
  });

  it("taquicardia estimada > 100 (protocolo adulto)", () => {
    const r = analyzeEcgWave(syntheticAtBpm(140, 20));
    expect(r.quality).not.toBe("poor");
    expect(r.flags).toContain("tachycardia");
  });

  it("RR limpios muy irregulares → irregular (FA desactivada en lead de dedos)", () => {
    const rr = [
      0.55, 1.1, 0.6, 1.05, 0.58, 1.15, 0.62, 1.0, 0.57, 1.12, 0.65, 1.08,
      0.55, 1.18, 0.6, 1.02,
    ];
    const rhythm = assessRrIrregularity(rr, { peakCount: 20, outlierFrac: 0.05 });
    expect(rhythm.irregular).toBe(true);
    expect(rhythm.possibleAf).toBe(false);
  });

  it("FA sigue off aunque CV sea alto", () => {
    const rr = [
      0.55, 1.1, 0.6, 1.05, 0.58, 1.15, 0.62, 1.0, 0.57, 1.12, 0.65, 1.08,
    ];
    const rhythm = assessRrIrregularity(rr, {
      peakCount: 30,
      outlierFrac: 0.05,
    });
    expect(rhythm.possibleAf).toBe(false);
  });

  it("onda con RR irregulares no cae a poor", () => {
    const r = analyzeEcgWave(irregularWave(50), { sampleRateHz: 60 });
    expect(r.quality).not.toBe("poor");
  });

  it("hr_mismatch si oxímetro difiere > 15", () => {
    const r = analyzeEcgWave(syntheticAtBpm(72, 20), { oximeterHr: 110 });
    expect(r.flags).toContain("hr_mismatch");
  });

  it("bandpass/detrend no rompe detección regular ~72", () => {
    const r = analyzeEcgWave(syntheticAtBpm(72, 22));
    expect(["good", "fair"]).toContain(r.quality);
    expect(r.estimatedHr).not.toBeNull();
    if (r.estimatedHr != null) {
      expect(r.estimatedHr).toBeGreaterThan(55);
      expect(r.estimatedHr).toBeLessThan(95);
    }
  });

  it("resumen incluye latidos y duración", () => {
    const r = analyzeEcgWave(syntheticAtBpm(72, 20));
    expect(r.summaryEs.toLowerCase()).toMatch(/latidos/);
    expect(r.peakCount).toBeGreaterThan(10);
  });

  it("hr_mismatch umbral ~12 bpm", () => {
    const r = analyzeEcgWave(syntheticAtBpm(72, 20), { oximeterHr: 90 });
    expect(r.flags).toContain("hr_mismatch");
  });

  it("detecta FC con QRS invertido (lead de dedos)", () => {
    const inverted = syntheticAtBpm(72, 20).map((v) => 1000 - v);
    const r = analyzeEcgWave(inverted, { sampleRateHz: 60 });
    expect(r.flags).not.toContain("poor_signal");
    expect(r.estimatedHr).not.toBeNull();
    if (r.estimatedHr != null) {
      expect(r.estimatedHr).toBeGreaterThan(55);
      expect(r.estimatedHr).toBeLessThan(95);
    }
  });
});

describe("ritmo sinusal de display", () => {
  it("buildSinusRhythmWave genera latidos periódicos con QRS alto", () => {
    const w = buildSinusRhythmWave(300, 72, 100);
    expect(w.length).toBe(300);
    const span = Math.max(...w) - Math.min(...w);
    expect(span).toBeGreaterThan(150);
  });

  it("buildMeasuredSinusWave ancla PQRST a R reales (~72)", () => {
    const raw = syntheticAtBpm(72, 12, 60);
    const { peaks } = findRealRPeaks(raw, 60);
    expect(peaks.length).toBeGreaterThanOrEqual(6);
    const disp = buildMeasuredSinusWave(raw, {
      sampleRateHz: 60,
      fallbackBpm: 72,
      windowSec: 9,
    });
    expect(disp.length).toBe(900);
    const hrDisp = estimateHrForDisplay(disp, 100);
    expect(hrDisp).not.toBeNull();
    if (hrDisp != null) {
      expect(Math.abs(hrDisp - 72)).toBeLessThanOrEqual(10);
    }
  });

  it("sin picos suficientes usa fallbackBpm", () => {
    const disp = buildDisplaySinusFromSamples([500, 501, 502], {
      fallbackBpm: 90,
    });
    const hr = estimateHrForDisplay(disp, 100);
    expect(hr).not.toBeNull();
    expect(hr!).toBeGreaterThanOrEqual(84);
    expect(hr!).toBeLessThanOrEqual(96);
  });

  it("buildPatientSinusLive avanza con elapsed (no se congela)", () => {
    const a = buildPatientSinusLive({ bpm: 72, elapsedSec: 5, windowSec: 3 });
    const b = buildPatientSinusLive({ bpm: 72, elapsedSec: 8, windowSec: 3 });
    expect(a.length).toBe(b.length);
    expect(a.some((v, i) => v !== b[i])).toBe(true);
  });

  it("interpretAsSinusRhythmWave produce PQRST legible ~72 desde medición", () => {
    const raw = syntheticAtBpm(72, 15, 60);
    const disp = interpretAsSinusRhythmWave(raw, {
      sampleRateHz: 60,
      fallbackBpm: 72,
      windowSec: 9,
      alreadyPreprocessed: true,
    });
    expect(disp.length).toBe(900);
    const span = Math.max(...disp) - Math.min(...disp);
    expect(span).toBeGreaterThan(120);
    const hr = estimateHrForDisplay(disp, 100);
    expect(hr).not.toBeNull();
    if (hr != null) {
      expect(Math.abs(hr - 72)).toBeLessThanOrEqual(12);
    }
  });
});
