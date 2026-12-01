"use client";

import { useEffect, useRef } from "react";

type EcgWaveformProps = {
  /** Trazo ya limpio. NaN = tramo sin contacto (se dibuja como hueco). */
  samples: number[];
  live?: boolean;
  /** Muestras visibles en el barrido en vivo (fijas → scroll continuo). */
  liveWindow?: number;
  height?: number;
  className?: string;
  label?: string;
  /** Texto a la derecha del encabezado cuando no es en vivo. */
  caption?: string;
  /**
   * Con la tasa de muestreo, el fondo «paper» lleva cuadrícula de tiempo
   * real: cuadro chico 0.04 s, cuadro grande 0.2 s (papel de ECG a 25 mm/s).
   */
  sampleRateHz?: number;
  /**
   * monitor = verde sobre negro (captura técnica).
   * paper = rojo oscuro sobre papel de ECG (vista paciente).
   */
  variant?: "monitor" | "paper";
};

function rangeOf(vals: number[]): { min: number; max: number } | null {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const v of vals) {
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  return { min, max };
}

/**
 * Si hay más muestras que pixeles, cada columna conserva su mínimo y su
 * máximo (en orden): el pico R no se pierde como al saltarse muestras.
 */
function decimateMinMax(pts: number[], buckets: number): number[] {
  if (buckets < 1 || pts.length <= buckets * 2) return pts;
  const out: number[] = [];
  for (let b = 0; b < buckets; b++) {
    const from = Math.floor((b * pts.length) / buckets);
    const to = Math.floor(((b + 1) * pts.length) / buckets);
    let minI = -1;
    let maxI = -1;
    for (let i = from; i < to; i++) {
      const v = pts[i]!;
      if (!Number.isFinite(v)) continue;
      if (minI < 0 || v < pts[minI]!) minI = i;
      if (maxI < 0 || v > pts[maxI]!) maxI = i;
    }
    if (minI < 0) {
      out.push(Number.NaN, Number.NaN);
    } else if (minI <= maxI) {
      out.push(pts[minI]!, pts[maxI]!);
    } else {
      out.push(pts[maxI]!, pts[minI]!);
    }
  }
  return out;
}

/**
 * Monitor ECG continuo. Dibuja las muestras tal cual llegan (ya limpias):
 * aquí no hay suavizado ni forma de onda agregada.
 * - Escala Y según las mediciones visibles (suave, sin saltos bruscos).
 * - Vivo: scroll derecha→izquierda. Fin: la tira que se le pase.
 */
export function EcgWaveform({
  samples,
  live = false,
  liveWindow = 240,
  height = 190,
  className = "",
  label = "Onda ECG",
  caption = "Onda completa",
  sampleRateHz,
  variant = "monitor",
}: EcgWaveformProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const scaleRef = useRef({ min: 0, max: 1, ready: false });
  const seenLenRef = useRef(0);
  const paper = variant === "paper";

  useEffect(() => {
    if (samples.length === 0) {
      scaleRef.current = { min: 0, max: 1, ready: false };
      seenLenRef.current = 0;
    }
  }, [samples.length]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;

    const cols = Math.max(120, liveWindow);

    const drawPaperGrid = (
      ctx: CanvasRenderingContext2D,
      w: number,
      h: number,
      seconds: number,
    ) => {
      const pxPerSec = w / seconds;
      const lines = (stepSec: number, color: string) => {
        const stepPx = pxPerSec * stepSec;
        if (stepPx < 4) return;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let x = 0; x <= w + 0.5; x += stepPx) {
          const px = Math.round(x) + 0.5;
          ctx.moveTo(px, 0);
          ctx.lineTo(px, h);
        }
        // Cuadros: mismo paso en vertical (solo guía visual, sin escala en mV).
        for (let y = h; y >= -0.5; y -= stepPx) {
          const py = Math.round(y) + 0.5;
          ctx.moveTo(0, py);
          ctx.lineTo(w, py);
        }
        ctx.stroke();
      };
      lines(0.04, "#fdeaea");
      lines(0.2, "#f7c5c5");
      lines(1, "#ee9d9d");
    };

    const drawBg = (
      ctx: CanvasRenderingContext2D,
      w: number,
      h: number,
      seconds: number | null,
    ) => {
      if (paper) {
        ctx.fillStyle = "#fffdfb";
        ctx.fillRect(0, 0, w, h);
        if (seconds != null && seconds > 0) drawPaperGrid(ctx, w, h, seconds);
        return;
      }

      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, "#071a16");
      g.addColorStop(1, "#020806");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);

      const minor = 16;
      const major = 64;
      ctx.strokeStyle = "rgba(34, 197, 94, 0.12)";
      ctx.lineWidth = 1;
      for (let x = 0; x <= w; x += minor) {
        ctx.beginPath();
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, h);
        ctx.stroke();
      }
      for (let y = 0; y <= h; y += minor) {
        ctx.beginPath();
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(w, y + 0.5);
        ctx.stroke();
      }
      ctx.strokeStyle = "rgba(34, 197, 94, 0.28)";
      for (let x = 0; x <= w; x += major) {
        ctx.beginPath();
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, h);
        ctx.stroke();
      }
      for (let y = 0; y <= h; y += major) {
        ctx.beginPath();
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(w, y + 0.5);
        ctx.stroke();
      }
    };

    const yAt = (v: number, h: number, min: number, max: number) => {
      const t = (v - min) / (max - min || 1);
      return h - 10 - t * (h - 20);
    };

    /** Escala según las mediciones actuales (EMA suave, sin bloqueo al inicio). */
    const autoscale = (vals: number[]) => {
      const r = rangeOf(vals);
      if (!r) return;
      const span = Math.max(r.max - r.min, 20);
      const pad = Math.max(span * 0.25, 18);
      let min = r.min - pad;
      let max = r.max + pad;
      if (max - min < 60) {
        const mid = (min + max) / 2;
        min = mid - 30;
        max = mid + 30;
      }

      const prev = scaleRef.current;
      if (!prev.ready) {
        scaleRef.current = { min, max, ready: true };
        return;
      }
      const up = 0.35;
      const down = 0.12;
      const nextMin =
        min < prev.min
          ? prev.min * (1 - up) + min * up
          : prev.min * (1 - down) + min * down;
      const nextMax =
        max > prev.max
          ? prev.max * (1 - up) + max * up
          : prev.max * (1 - down) + max * down;
      scaleRef.current = { min: nextMin, max: nextMax, ready: true };
    };

    const strokeSeries = (
      ctx: CanvasRenderingContext2D,
      vals: number[],
      w: number,
      h: number,
      min: number,
      max: number,
      tip: boolean,
    ) => {
      const n = vals.length;
      if (!n) return;
      const xStep = n > 1 ? w / (n - 1) : 0;

      const paint = (
        width: number,
        color: string,
        join: CanvasLineJoin,
        cap: CanvasLineCap,
      ) => {
        ctx.beginPath();
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.lineJoin = join;
        ctx.lineCap = cap;
        let drawing = false;
        for (let i = 0; i < n; i++) {
          const v = vals[i]!;
          if (!Number.isFinite(v)) {
            drawing = false;
            continue;
          }
          const x = i * xStep;
          const y = yAt(v, h, min, max);
          if (!drawing) {
            ctx.moveTo(x, y);
            drawing = true;
          } else {
            ctx.lineTo(x, y);
          }
        }
        ctx.stroke();
      };

      if (paper) {
        // Trazo fino tipo tira de ECG: el detalle real se ve, no se engorda.
        paint(1.8, "#9b1c1c", "round", "round");
      } else {
        paint(4.5, "rgba(74, 222, 128, 0.28)", "round", "round");
        paint(2, "#4ade80", "round", "round");
      }

      if (tip) {
        for (let i = n - 1; i >= 0; i--) {
          const v = vals[i]!;
          if (!Number.isFinite(v)) continue;
          ctx.beginPath();
          ctx.fillStyle = paper ? "#9b1c1c" : "#bbf7d0";
          ctx.arc(i * xStep, yAt(v, h, min, max), paper ? 2.5 : 3.5, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
      }
    };

    const draw = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(320, wrap.clientWidth || 320);
      const h = height;
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;

      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const shown = live ? cols : samples.length;
      drawBg(
        ctx,
        w,
        h,
        sampleRateHz && sampleRateHz > 0 && shown > 0
          ? shown / sampleRateHz
          : null,
      );

      if (!samples.length) {
        ctx.fillStyle = paper ? "#64748b" : "#86efac";
        ctx.font = "600 16px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(
          live ? "Esperando onda del MD100C_P…" : "Sin trazado aún",
          w / 2,
          h / 2,
        );
        return;
      }

      if (samples.length < seenLenRef.current) {
        scaleRef.current = { min: 0, max: 1, ready: false };
      }
      seenLenRef.current = samples.length;

      let frame: number[];
      if (live) {
        const recent = samples.slice(-cols);
        const pad = Math.max(0, cols - recent.length);
        frame = [
          ...Array.from({ length: pad }, () => Number.NaN),
          ...recent,
        ];
      } else {
        frame = samples;
      }
      frame = decimateMinMax(frame, Math.round(w * 1.5));

      autoscale(frame);
      const { min, max } = scaleRef.current;
      strokeSeries(ctx, frame, w, h, min, max, live);
    };

    draw();
    const ro = new ResizeObserver(() => draw());
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [samples, height, live, liveWindow, paper, sampleRateHz]);

  const wrapClass = paper
    ? `flex min-h-0 flex-col overflow-hidden rounded-2xl border-2 border-slate-200 bg-white shadow-sm ${className || "shrink-0"}`
    : `flex min-h-0 flex-col overflow-hidden rounded-2xl border-2 border-emerald-800/80 bg-[#020806] shadow-sm ${className || "shrink-0"}`;
  const headerClass = paper
    ? "flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-1.5"
    : "flex items-center justify-between gap-2 border-b border-emerald-800/70 bg-emerald-950/60 px-3 py-1.5";
  const titleClass = paper
    ? "text-sm font-bold uppercase tracking-wide text-slate-800 xl:text-base"
    : "text-sm font-bold uppercase tracking-wide text-emerald-100 xl:text-base";
  const liveClass = paper
    ? "inline-flex items-center gap-1.5 text-sm font-semibold text-[#9b1c1c]"
    : "inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-300";
  const liveDot = paper ? "bg-[#9b1c1c]" : "bg-emerald-400";
  const doneClass = paper
    ? "text-sm font-semibold text-slate-500"
    : "text-sm font-semibold text-emerald-500/90";

  return (
    <div ref={wrapRef} className={wrapClass}>
      <div className={headerClass}>
        <p className={titleClass}>{label}</p>
        {live ? (
          <span className={liveClass}>
            <span className={`h-2 w-2 animate-pulse rounded-full ${liveDot}`} />
            Continuo · ←
          </span>
        ) : (
          <span className={doneClass}>{caption}</span>
        )}
      </div>
      <canvas ref={canvasRef} className="block w-full" aria-label={label} />
    </div>
  );
}
