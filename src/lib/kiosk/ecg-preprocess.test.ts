import { describe, expect, it } from "vitest";
import {
  filterEcgClinical,
  kalmanFilterEcg,
  preparePatientKalmanWave,
  preprocessEcgWave,
  repairContactGaps,
  stripProtocolConstant,
  toneRms,
} from "./ecg-preprocess";
import { analyzeEcgWave } from "./ecg-wave-screen";
import { buildSyntheticEcgWave } from "./station-ecg";

describe("stripProtocolConstant", () => {
  it("quita el 34 intercalado del MD100C_P", () => {
    const raw = [34, 146, 34, 147, 34, 152, 34, 138, 34, 135];
    expect(stripProtocolConstant(raw)).toEqual([146, 147, 152, 138, 135]);
  });
});

describe("repairContactGaps", () => {
  it("interpola runs planos bajos típicos (~45)", () => {
    const raw = [120, 130, 45, 45, 45, 45, 140, 150];
    const out = repairContactGaps(raw);
    expect(out[0]).toBe(120);
    expect(out[7]).toBe(150);
    // Los 45 ya no quedan planos en el hueco.
    expect(out.slice(2, 6).every((v) => v > 50)).toBe(true);
    expect(out[2]!).toBeGreaterThan(120);
    expect(out[2]!).toBeLessThan(140);
  });
});

describe("kalmanFilterEcg", () => {
  it("atenúa ruido blanco sin borrar un pico tipo R", () => {
    const clean: number[] = [];
    for (let i = 0; i < 300; i++) {
      let y = 0;
      const d = Math.abs(i - 150);
      if (d <= 3) y = 200 * (1 - d / 3) ** 2;
      clean.push(y);
    }
    const noisy = clean.map((v, i) => v + ((i * 17) % 7) - 3);
    const out = kalmanFilterEcg(noisy, { sampleRateHz: 100, smooth: true });
    let rawNoise = 0;
    let filtNoise = 0;
    for (let i = 1; i < noisy.length; i++) {
      if (i > 140 && i < 160) continue; // fuera del QRS
      rawNoise += Math.abs(noisy[i]! - noisy[i - 1]!);
      filtNoise += Math.abs(out[i]! - out[i - 1]!);
    }
    expect(filtNoise).toBeLessThan(rawNoise * 0.85);
    expect(Math.max(...out)).toBeGreaterThan(80);
  });

  it("preparePatientKalmanWave mantiene longitud de ventana", () => {
    const raw = Array.from({ length: 1000 }, (_, i) => 100 + Math.sin(i / 8) * 30);
    const out = preparePatientKalmanWave(raw, {
      sampleRateHz: 100,
      windowSec: 3,
      alreadyPreprocessed: true,
    });
    expect(out.length).toBe(300);
    const mean = out.reduce((a, b) => a + b, 0) / out.length;
    expect(Math.abs(mean - 512)).toBeLessThan(5);
  });
});

describe("filterEcgClinical", () => {
  it("atenúa un tono 60 Hz cuando fs >= 130", () => {
    const fs = 180;
    const n = fs * 4;
    const tone: number[] = [];
    for (let i = 0; i < n; i++) {
      tone.push(100 * Math.sin((2 * Math.PI * 60 * i) / fs));
    }
    const filtered = filterEcgClinical(tone, fs);
    // Descarta transitorio inicial del IIR.
    const rawRms = toneRms(tone.slice(fs), fs, 60);
    const filtRms = toneRms(filtered.slice(fs), fs, 60);
    expect(filtRms).toBeLessThan(rawRms * 0.35);
  });

  it("conserva energía ~5 Hz (banda útil) a 60 Hz", () => {
    const fs = 60;
    const n = fs * 5;
    const wave: number[] = [];
    for (let i = 0; i < n; i++) {
      wave.push(80 * Math.sin((2 * Math.PI * 5 * i) / fs));
    }
    const filtered = filterEcgClinical(wave, fs);
    const rawRms = toneRms(wave.slice(fs), fs, 5);
    const filtRms = toneRms(filtered.slice(fs), fs, 5);
    expect(filtRms).toBeGreaterThan(rawRms * 0.35);
  });

  it("atenúa HF ~25 Hz de forma moderada", () => {
    const fs = 60;
    const n = fs * 5;
    const tone: number[] = [];
    for (let i = 0; i < n; i++) {
      tone.push(100 * Math.sin((2 * Math.PI * 25 * i) / fs));
    }
    const filtered = filterEcgClinical(tone, fs);
    const rawRms = toneRms(tone.slice(fs), fs, 25);
    const filtRms = toneRms(filtered.slice(fs), fs, 25);
    expect(filtRms).toBeLessThan(rawRms * 0.55);
  });

  it("atenúa dentado Nyquist (alternancia sample-a-sample)", () => {
    const jagged: number[] = [];
    for (let i = 0; i < 240; i++) {
      jagged.push(500 + (i % 2 === 0 ? 80 : -80) + 10 * Math.sin(i / 20));
    }
    const filtered = filterEcgClinical(jagged, 60);
    let rawDiff = 0;
    let filtDiff = 0;
    for (let i = 1; i < jagged.length; i++) {
      rawDiff += Math.abs(jagged[i]! - jagged[i - 1]!);
      filtDiff += Math.abs(filtered[i]! - filtered[i - 1]!);
    }
    expect(filtDiff).toBeLessThan(rawDiff * 0.25);
  });

  it("preprocessEcgWave strip + filtra y mantiene longitud post-strip", () => {
    const raw: number[] = [];
    for (let i = 0; i < 200; i++) {
      raw.push(34, 500 + 40 * Math.sin(i / 4));
    }
    const out = preprocessEcgWave(raw, { sampleRateHz: 60 });
    expect(out.length).toBe(200);
    expect(out.every((v) => Number.isFinite(v))).toBe(true);
  });
});

describe("cribado con preproceso clínico", () => {
  it("onda sintética regular ~72 no cae a poor", () => {
    const wave = buildSyntheticEcgWave(60 * 20, 72);
    const r = analyzeEcgWave(wave, { sampleRateHz: 60 });
    expect(["good", "fair"]).toContain(r.quality);
    expect(r.flags).not.toContain("poor_signal");
    expect(r.estimatedHr).not.toBeNull();
    if (r.estimatedHr != null) {
      expect(r.estimatedHr).toBeGreaterThan(55);
      expect(r.estimatedHr).toBeLessThan(95);
    }
  });
});
