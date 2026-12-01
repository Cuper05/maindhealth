#!/usr/bin/env python3
"""
Bridge MD100C_P (BLE Card ECG) → MaindHealth estación
http://127.0.0.1:3928

Solo captura la onda (trazado) para el kiosko y la entrega CRUDA: aquí no
se filtra ni se suaviza nada (la limpieza vive en src/lib/kiosk/ecg-preprocess.ts).
La frecuencia cardiaca oficial (lpm) NO se toma de este aparato:
viene del oxímetro CMS50D+ en el paso de SpO₂.

Protocolo de onda (verificado contra capturas reales, 2026-12):
  Cada trama viaja en dos notificaciones BLE de 20 B, ~11.4 tramas/s:
    H: 55 AA 22 22 00 + 15 B de muestras
    D: 18 B de muestras + 1 B de estado + 1 B checksum
  El byte de estado parece ser la FC que calcula el propio aparato (en las
  capturas limpias coincide con el RR visible: 70 lpm ↔ RR 0.85 s). Se guarda
  en la captura como referencia; el kiosko no lo usa.
  checksum = suma de los bytes de la trama desde el índice 2 hasta el
  penúltimo, módulo 256.
  Las muestras van empaquetadas a 12 bits, dos por cada 3 bytes:
    A = (b0 << 4) | (b1 >> 4)        B = ((b1 & 0x0F) << 8) | b2
  → 22 muestras por trama ≈ 250 Hz en el stream BLE (medido 249–252 Hz).
  El manual MD100C/Pro cita ADC interno 500 Hz; la onda por BLE llega a ~250 Hz.
  Banda del fabricante: 0.67–40 Hz (coincide con la limpieza del kiosko).
  Rieles del ADC (dedos fuera de las placas): 728 y 3368.
  Sin contacto el aparato manda 55 AA 24 02 00 01 01 28 y deja de transmitir
  onda; al volver manda 55 AA 24 02 00 00 01 27 y reanuda. Todo hueco de
  tiempo (pausa o trama perdida) se rellena con ceros para no comprimir RR.
"""

from __future__ import annotations

import asyncio
import json
import os
import statistics
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

from bleak import BleakClient

HOST = "127.0.0.1"
PORT = int(os.environ.get("ECG_BRIDGE_PORT", "3928"))
TARGET_ADDRESS = os.environ.get("ECG_MD100C_ADDRESS", "FB:1E:E4:A4:03:00").strip()
READ_TIMEOUT_MS = int(os.environ.get("ECG_READ_TIMEOUT_MS", "240000"))
# Segundos de captura desde que arranca la medición (1.5 min).
MIN_MEASURE_SEC = float(os.environ.get("ECG_MIN_MEASURE_SEC", "90"))
# Tasa del stream BLE (manual ADC 500 Hz; BLE medido ≈250 Hz en capturas).
SAMPLE_RATE_HZ = float(os.environ.get("ECG_SAMPLE_RATE_HZ", "250"))
# Las muestras son cuentas crudas del ADC de 12 bits.
WAVE_FORMAT = "adc12"
# Rieles observados con dedos fuera (capturas reales).
ADC_RAIL_LOW = 728
ADC_RAIL_HIGH = 3368
# Rellenar CUALQUIER hueco de reloj (≥1 muestra): si no, RR se comprime.
GAP_FILL_MIN_SAMPLES = 1
# Aviso «sin contacto» en /progress (alineado al lead-off del kiosko ~0.4 s).
STREAM_PAUSE_SEC = 0.4
# Valor con el que se marca el tiempo en pausa: por debajo del riel del ADC.
PAUSE_SAMPLE = 0
# Mínimo útil ≈ registro de 30 s del manual MD100C (no-riel + total).
MIN_USEFUL_SEC = float(os.environ.get("ECG_MIN_USEFUL_SEC", "30"))
MIN_WAVE_POINTS = int(
    os.environ.get("ECG_MIN_WAVE_POINTS", str(int(MIN_USEFUL_SEC * SAMPLE_RATE_HZ)))
)
HEX_LOG_LIMIT = int(os.environ.get("ECG_HEX_LOG_LIMIT", "80"))
# 120 s @ 250 Hz: cabe la medición completa de 1.5 min.
WAVE_BUFFER_MAX = int(os.environ.get("ECG_WAVE_BUFFER_MAX", "30000"))
# En vivo solo viajan los últimos 20 s; la onda completa va en /read.
WAVE_PROGRESS_POINTS = int(os.environ.get("ECG_WAVE_PROGRESS_POINTS", "5000"))

# Comandos de activación (mismos que ecg.py / script de estación).
ACTIVATE_COMMANDS = [
    bytes([0x01, 0x00]),
    bytes([0x55, 0xAA, 0x20, 0x00, 0x00, 0x00, 0x20]),
]

CAPTURE_DIR = os.environ.get(
    "ECG_CAPTURE_DIR",
    os.path.join(os.path.dirname(__file__), "captures"),
)
# Siempre guarda la onda al terminar (para iterar ruido/morfología).
# ECG_CAPTURE=0 lo apaga. Hex BLE se guarda salvo ECG_CAPTURE_HEX=0.
_CAPTURE_ENV = os.environ.get("ECG_CAPTURE", "1").strip().lower()
CAPTURE_ENABLED = _CAPTURE_ENV not in ("0", "false", "no", "off")
_CAPTURE_HEX_ENV = os.environ.get("ECG_CAPTURE_HEX", "1").strip().lower()
CAPTURE_HEX = CAPTURE_ENABLED and _CAPTURE_HEX_ENV not in ("0", "false", "no", "off")

_lock = threading.Lock()
_progress: dict[str, Any] = {"phase": "idle", "message": "Listo", "device": "md100c_p"}
_patient_done = False
_reading = False
# Nueva /read o POST /cancel: aborta measure_once para dejar empezar otra.
_cancel_requested = False
_loop: asyncio.AbstractEventLoop | None = None


class MeasureCancelled(RuntimeError):
    """La medición se canceló a propósito (nueva lectura o /cancel)."""
_wave_samples: deque[int] = deque(maxlen=WAVE_BUFFER_MAX)
_wave_total = 0
_hex_logged = 0
_wave_t0: float | None = None
_wave_t_first: float | None = None
_wave_t_last: float | None = None
_packet_log: list[dict[str, Any]] = []
_device_hr: list[int] = []


def _measured_rate_hz(total: int) -> float | None:
    """
    Tasa medida con los timestamps de llegada BLE. Solo diagnóstico (se guarda
    en la captura): la tasa que se reporta al kiosko es la nominal del aparato.
    """
    if total <= 8 or _wave_t_first is None or _wave_t_last is None:
        return None
    span = max(0.25, _wave_t_last - _wave_t_first)
    return round((total - 1) / span, 1)


def _device_hr_median() -> int | None:
    """Mediana de la FC que reporta el propio aparato (últimos ~10 s)."""
    recent = [v for v in _device_hr[-110:] if 30 <= v <= 240]
    if len(recent) < 10:
        return None
    return int(statistics.median(recent))


def set_progress(phase: str, message: str) -> None:
    with _lock:
        _progress["phase"] = phase
        _progress["message"] = message
        _progress["device"] = "md100c_p"
        _progress["wavePoints"] = _wave_total
        _progress["sampleRateHz"] = SAMPLE_RATE_HZ
        _progress["waveFormat"] = WAVE_FORMAT


def _missing_samples(now: float) -> int:
    """
    Muestras que el reloj dice que ya debieron llegar y no llegaron (pausa de
    transmisión o tramas perdidas). Se compara el total acumulado contra el
    tiempo transcurrido, no el hueco entre dos paquetes: así el jitter de BLE
    (paquetes que llegan tarde y en ráfaga, sin pérdida) no cuenta como hueco.
    Llamar con _lock tomado.
    """
    if _wave_t_first is None:
        return 0
    expected = (now - _wave_t_first) * SAMPLE_RATE_HZ
    return max(0, min(int(round(expected - _wave_total)), WAVE_BUFFER_MAX))


def get_progress() -> dict[str, Any]:
    with _lock:
        out = dict(_progress)
        wave = list(_wave_samples)
        # Pausa en curso: el buffer no avanza porque no llegan paquetes, así
        # que el hueco se agrega aquí para que la gráfica en vivo no se congele.
        if out.get("phase") == "measure":
            missing = _missing_samples(time.monotonic())
            if missing >= STREAM_PAUSE_SEC * SAMPLE_RATE_HZ:
                wave += [PAUSE_SAMPLE] * missing
                out["leadOff"] = True
                out["message"] = (
                    "Sin contacto. Dedos firmes en las placas, sin apretar; "
                    "brazos relajados."
                )
        out["wave"] = wave[-WAVE_PROGRESS_POINTS:]
        return out


def _useful_sample_count(wave: list[int]) -> int:
    """Muestras con contacto (fuera de rieles / pausa)."""
    return sum(1 for x in wave if ADC_RAIL_LOW < x < ADC_RAIL_HIGH)


def unpack_12bit(body: bytes) -> list[int]:
    """Dos muestras de 12 bits por cada 3 bytes: [AAAAAAAA][AAAABBBB][BBBBBBBB]."""
    pts: list[int] = []
    n = len(body) - (len(body) % 3)
    for i in range(0, n, 3):
        b0, b1, b2 = body[i], body[i + 1], body[i + 2]
        pts.append((b0 << 4) | (b1 >> 4))
        pts.append(((b1 & 0x0F) << 8) | b2)
    return pts


def _is_wave_head(data: bytes) -> bool:
    return len(data) == 20 and data[0] == 0x55 and data[1] == 0xAA and data[2] == 0x22


def _is_wave_tail(data: bytes) -> bool:
    return len(data) == 20 and not (data[0] == 0x55 and data[1] == 0xAA)


class WaveFrameAssembler:
    """
    Junta las dos notificaciones (H + D) de cada trama de onda, valida el
    checksum y devuelve las 22 muestras crudas de 12 bits.

    Trama con checksum malo o mitad huérfana: se descarta (el reloj rellena
    el hueco con pausa). No se inyectan muestras sin checksum.
    """

    def __init__(self) -> None:
        self._head: bytes | None = None
        self.checksum_errors = 0
        self.orphans = 0

    def reset(self) -> None:
        self._head = None
        self.checksum_errors = 0
        self.orphans = 0

    def feed(self, data: bytes) -> tuple[list[int], int | None]:
        """Devuelve (muestras, byte de FC del aparato o None)."""
        if _is_wave_head(data):
            if self._head is not None:
                # Cabeza previa sin cola: no inyectar (relleno por reloj).
                self.orphans += 1
            self._head = data
            return [], None

        if _is_wave_tail(data):
            head = self._head
            self._head = None
            if head is None:
                self.orphans += 1
                return [], None
            frame = head + data
            if (sum(frame[2:-1]) & 0xFF) != frame[-1]:
                self.checksum_errors += 1
                return [], None
            return unpack_12bit(head[5:20]) + unpack_12bit(data[:18]), data[18]

        # Tramas de control (55 AA 20 / 55 AA 24): no llevan onda.
        return [], None


_assembler = WaveFrameAssembler()


def _log_hex(data: bytes, note: str = "") -> None:
    global _hex_logged
    if _hex_logged >= HEX_LOG_LIMIT:
        return
    _hex_logged += 1
    hx = data.hex(" ")
    print(f"[ecg-bridge] BLE#{_hex_logged} len={len(data)} {note}[{hx}]", flush=True)


def notification_handler(_sender: Any, data: bytearray) -> None:
    global _wave_total, _wave_t0, _wave_t_first, _wave_t_last
    raw = bytes(data)
    now = time.monotonic()
    points, device_hr = _assembler.feed(raw)
    note = f"wave+{len(points)} " if points else ""
    _log_hex(raw, note)

    with _lock:
        if device_hr is not None:
            _device_hr.append(device_hr)
        if CAPTURE_HEX and len(_packet_log) < 8000:
            _packet_log.append(
                {
                    "t": round(now, 4),
                    "len": len(raw),
                    "hex": raw.hex(" "),
                    "points": points,
                }
            )

    if not points:
        return

    with _lock:
        if _wave_t0 is None:
            _wave_t0 = now
        if _wave_t_first is None:
            _wave_t_first = now
        # Pausa / trama perdida: rellenar todo hueco para no comprimir RR.
        missing = _missing_samples(now)
        if missing >= GAP_FILL_MIN_SAMPLES:
            _wave_samples.extend([PAUSE_SAMPLE] * missing)
            _wave_total += missing
        _wave_t_last = now
        _wave_samples.extend(points)
        _wave_total += len(points)
        n = _wave_total

    if n <= 16 or n % 24 == 0:
        set_progress(
            "measure",
            f"Onda en vivo… {n} puntos. Contacto firme sin apretar; luego Ya terminó.",
        )


async def _write_activate(client: BleakClient) -> None:
    for service in client.services:
        for char in service.characteristics:
            props = char.properties or []
            if "write" not in props and "write-without-response" not in props:
                continue
            for cmd in ACTIVATE_COMMANDS:
                try:
                    await client.write_gatt_char(char.uuid, cmd, response=False)
                    print(
                        f"[ecg-bridge] write {char.uuid} <- {cmd.hex(' ')}",
                        flush=True,
                    )
                except Exception as err:
                    print(f"[ecg-bridge] write fail {char.uuid}: {err}", flush=True)


async def _subscribe_all(client: BleakClient) -> None:
    for service in client.services:
        print(f"[ecg-bridge] service {service.uuid}", flush=True)
        for char in service.characteristics:
            props = list(char.properties or [])
            print(f"[ecg-bridge]  char {char.uuid} props={props}", flush=True)
            if "notify" not in props and "indicate" not in props:
                continue
            try:
                await client.start_notify(char.uuid, notification_handler)
                print(f"[ecg-bridge]  notify ON {char.uuid}", flush=True)
            except Exception as err:
                print(f"[ecg-bridge]  notify fail {char.uuid}: {err}", flush=True)


def _wave_stats(wave: list[int]) -> dict[str, Any]:
    if not wave:
        return {"n": 0}
    mn = min(wave)
    mx = max(wave)
    mean = sum(wave) / len(wave)
    # Muestras en el riel del ADC = dedos fuera de las placas.
    rail = sum(1 for x in wave if x <= ADC_RAIL_LOW or x >= ADC_RAIL_HIGH)
    diffs = [abs(wave[i] - wave[i - 1]) for i in range(1, len(wave))]
    mad = (sum(diffs) / len(diffs)) if diffs else 0.0
    return {
        "n": len(wave),
        "min": mn,
        "max": mx,
        "mean": round(mean, 1),
        "span": mx - mn,
        "railPct": round(100.0 * rail / len(wave), 1),
        "madDiff": round(mad, 2),
    }


def _save_capture(
    wave: list[int],
    total: int,
    measured_rate: float | None,
    packets: list[dict[str, Any]],
    *,
    kind: str = "final",
) -> str | None:
    if not CAPTURE_ENABLED:
        return None
    try:
        os.makedirs(CAPTURE_DIR, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        path = os.path.join(CAPTURE_DIR, f"ecg-{kind}-{stamp}.json")
        payload = {
            "savedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "kind": kind,
            "address": TARGET_ADDRESS,
            "wavePoints": total,
            "sampleRateHz": SAMPLE_RATE_HZ,
            "measuredRateHz": measured_rate,
            "waveFormat": WAVE_FORMAT,
            "deviceHr": _device_hr_median(),
            "checksumErrors": _assembler.checksum_errors,
            "orphanPackets": _assembler.orphans,
            "stats": _wave_stats(wave),
            "wave": wave,
            "packets": packets if CAPTURE_HEX else [],
            "packetCount": len(packets),
        }
        with open(path, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        latest = os.path.join(CAPTURE_DIR, "latest.json")
        with open(latest, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        print(f"[ecg-bridge] captura {kind} -> {path}", flush=True)
        return path
    except Exception as err:  # noqa: BLE001
        print(f"[ecg-bridge] no se pudo guardar captura: {err}", flush=True)
        return None


async def measure_once() -> dict[str, Any]:
    global _patient_done, _wave_total, _hex_logged, _wave_t0
    global _wave_t_first, _wave_t_last, _packet_log

    with _lock:
        _wave_samples.clear()
        _wave_total = 0
        _wave_t0 = None
        _wave_t_first = None
        _wave_t_last = None
        _packet_log = []
        _device_hr.clear()
        _assembler.reset()
        _patient_done = False
        _hex_logged = 0

    set_progress("connect", f"Conectando al MD100C_P ({TARGET_ADDRESS})…")
    deadline = time.monotonic() + (READ_TIMEOUT_MS / 1000.0)

    try:
        async with BleakClient(TARGET_ADDRESS, timeout=25.0) as client:
            if not client.is_connected:
                raise RuntimeError("No se pudo conectar al MD100C_P por Bluetooth.")

            set_progress(
                "measure",
                "Conectado. Dedos firmes sin apretar, brazos relajados ~1.5 min.",
            )
            await _subscribe_all(client)
            await asyncio.sleep(0.8)
            await _write_activate(client)

            # Reloj de duración de sesión (cierre a 1.5 min).
            started = time.monotonic()
            last_tick = -1
            last_snap = -1
            while time.monotonic() < deadline:
                done = False
                with _lock:
                    if _cancel_requested:
                        raise MeasureCancelled("Lectura de ECG cancelada.")
                    done = _patient_done
                    n = _wave_total
                    useful_n = _useful_sample_count(list(_wave_samples))
                now = time.monotonic()
                elapsed = now - started
                useful_sec = useful_n / SAMPLE_RATE_HZ

                if done:
                    with _lock:
                        _patient_done = False
                    # No cerrar si aún no hay ~30 s de contacto útil (manual MD100C).
                    if useful_sec >= MIN_USEFUL_SEC and n >= MIN_WAVE_POINTS:
                        break
                    set_progress(
                        "measure",
                        f"Aún faltan datos útiles ({int(useful_sec)}/{int(MIN_USEFUL_SEC)} s "
                        "con contacto). Mantenga dedos firmes sin apretar.",
                    )

                # Auto-cierre a 1.5 min (la validación final exige ≥30 s útiles).
                if elapsed >= MIN_MEASURE_SEC and n >= MIN_WAVE_POINTS:
                    set_progress(
                        "measure",
                        f"Trazado listo ({n} puntos, {int(useful_sec)} s útiles). Cerrando…",
                    )
                    break

                sec = int(elapsed)
                if sec != last_tick and (sec % 5 == 0 or sec < 3):
                    last_tick = sec
                    tip = (
                        "Contacto firme sin apretar; brazos relajados."
                        if n >= 8
                        else "Ponga los dedos en las placas (sin apretar)."
                    )
                    set_progress(
                        "measure",
                        f"Capturando… {sec}/{int(MIN_MEASURE_SEC)} s "
                        f"(útiles ~{int(useful_sec)} s). {tip}",
                    )

                # Snapshot cada 15 s para ver cómo va saliendo la onda.
                snap_bucket = int(elapsed // 15)
                if snap_bucket > 0 and snap_bucket != last_snap and n >= 30:
                    last_snap = snap_bucket
                    with _lock:
                        snap_wave = list(_wave_samples)
                        snap_total = _wave_total
                        snap_rate = _measured_rate_hz(snap_total)
                        snap_packets = list(_packet_log[-200:])
                    _save_capture(
                        snap_wave,
                        snap_total,
                        snap_rate,
                        snap_packets,
                        kind=f"snap{snap_bucket * 15}s",
                    )

                await asyncio.sleep(0.25)
            else:
                raise RuntimeError(
                    "El MD100C_P tardó demasiado. Enciéndalo, dedos en las placas y toque Ya terminó."
                )

            with _lock:
                wave = list(_wave_samples)
                total = _wave_total
                measured_rate = _measured_rate_hz(total)
                packets = list(_packet_log)

            useful = _useful_sample_count(wave)
            useful_sec = useful / SAMPLE_RATE_HZ
            if total < MIN_WAVE_POINTS or useful_sec < MIN_USEFUL_SEC:
                raise RuntimeError(
                    "Trazado insuficiente del MD100C_P. "
                    "Dedos firmes sin apretar, brazos relajados ≥30 s con contacto "
                    "(ideal ~1.5 min) y toque Ya terminó. Si la piel está muy seca, humedezca."
                )

            capture_path = _save_capture(wave, total, measured_rate, packets)
            rhythm = "Trazado ECG registrado (MD100C_P)"
            set_progress("idle", f"{rhythm} · {total} puntos")
            device_hr = _device_hr_median()
            out: dict[str, Any] = {
                "ok": True,
                "rhythm": rhythm,
                "wavePoints": total,
                # Onda completa y cruda (cuentas ADC); el kiosko la limpia.
                "wave": wave,
                "sampleRateHz": SAMPLE_RATE_HZ,
                "waveFormat": WAVE_FORMAT,
                "source": "md100c_p",
                "address": TARGET_ADDRESS,
            }
            # FC del byte de estado: solo referencia; el kiosko la cruza si SQI bueno.
            if device_hr is not None:
                out["deviceHr"] = device_hr
            if measured_rate is not None:
                out["measuredRateHz"] = measured_rate
            if capture_path:
                out["capturePath"] = capture_path
            return out
    except MeasureCancelled:
        set_progress("idle", "Lectura cancelada. Listo para una nueva.")
        raise
    except Exception as err:
        msg = str(err) or err.__class__.__name__
        if "not found" in msg.lower() or "could not" in msg.lower() or "failed to connect" in msg.lower():
            msg = (
                f"No se encontró el MD100C_P ({TARGET_ADDRESS}). "
                "Enciéndalo cerca de la PC, con Bluetooth activo, e intente de nuevo."
            )
        set_progress("idle", msg)
        raise RuntimeError(msg) from err


def request_cancel_reading() -> bool:
    """Pide abortar la medición en curso. True si había una activa."""
    global _cancel_requested
    with _lock:
        if not _reading:
            _cancel_requested = False
            return False
        _cancel_requested = True
        return True


def wait_until_not_reading(timeout_sec: float = 12.0) -> bool:
    """Espera a que termine/cancele la /read anterior. True si quedó libre."""
    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        with _lock:
            if not _reading:
                return True
        time.sleep(0.05)
    with _lock:
        return not _reading


def run_measure_sync() -> dict[str, Any]:
    if _loop is None:
        raise RuntimeError("El bucle BLE no está listo.")
    fut = asyncio.run_coroutine_threadsafe(measure_once(), _loop)
    return fut.result(timeout=(READ_TIMEOUT_MS / 1000.0) + 30)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        print(f"[ecg-bridge] {self.address_string()} - {fmt % args}")

    def _send(self, status: int, body: dict[str, Any]) -> None:
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()
        self.wfile.write(raw)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode("utf-8") or "{}")
        except Exception:
            return {}

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._send(204, {})

    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path == "/health":
            self._send(
                200,
                {
                    "ok": True,
                    "device": "md100c_p",
                    "address": TARGET_ADDRESS,
                    **get_progress(),
                },
            )
            return
        if path == "/progress":
            self._send(200, {"ok": True, **get_progress()})
            return
        self._send(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:  # noqa: N802
        global _patient_done, _reading, _cancel_requested

        path = urlparse(self.path).path
        self._read_json()  # consume el cuerpo; no lleva parámetros

        if path == "/continue":
            with _lock:
                _patient_done = True
            set_progress("measure", "Cerrando medición…")
            self._send(200, {"ok": True})
            return

        if path == "/cancel":
            was = request_cancel_reading()
            if was:
                wait_until_not_reading(12.0)
            set_progress("idle", "Listo")
            self._send(200, {"ok": True, "cancelled": was})
            return

        if path == "/read":
            # Si ya hay una lectura, cancelarla y arrancar esta (no 409).
            if request_cancel_reading():
                set_progress("connect", "Cancelando lectura anterior…")
                if not wait_until_not_reading(12.0):
                    self._send(
                        503,
                        {
                            "ok": False,
                            "error": "No se pudo cancelar la lectura anterior del ECG. Reintente.",
                        },
                    )
                    return

            with _lock:
                if _reading:
                    self._send(
                        503,
                        {
                            "ok": False,
                            "error": "El bridge ECG sigue ocupado tras cancelar. Reintente.",
                        },
                    )
                    return
                _reading = True
                _cancel_requested = False

            try:
                result = run_measure_sync()
                self._send(200, result)
            except MeasureCancelled:
                self._send(
                    200,
                    {
                        "ok": False,
                        "cancelled": True,
                        "error": "Lectura de ECG cancelada.",
                    },
                )
            except Exception as err:
                self._send(503, {"ok": False, "error": str(err)})
            finally:
                with _lock:
                    _reading = False
                    _cancel_requested = False
            return

        self._send(404, {"ok": False, "error": "Not found"})


def start_asyncio_loop() -> None:
    global _loop
    _loop = asyncio.new_event_loop()
    asyncio.set_event_loop(_loop)
    _loop.run_forever()


def main() -> None:
    t = threading.Thread(target=start_asyncio_loop, name="ble-loop", daemon=True)
    t.start()
    for _ in range(50):
        if _loop is not None:
            break
        time.sleep(0.05)

    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(
        f"[ecg-bridge] MD100C_P onda BLE http://{HOST}:{PORT} address={TARGET_ADDRESS} (FC = oxímetro)",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        if _loop is not None:
            _loop.call_soon_threadsafe(_loop.stop)


if __name__ == "__main__":
    main()
