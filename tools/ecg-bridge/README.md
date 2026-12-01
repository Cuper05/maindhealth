# Puente ECG → MaindHealth (estación)

Servicio local en `http://127.0.0.1:3928`.

## Equipo

**MD100C_P** por Bluetooth LE.

- MAC fija de esta estación: `FB:1E:E4:A4:03:00`
- Comandos de activación (del script de prueba / `ecg.py`):
  - `01 00`
  - `55 AA 20 00 00 00 20`
- Entrega la **onda en vivo** (`wave` en `GET /progress`) para el trazado del kiosko.
- **No** entrega frecuencia cardiaca: los **lpm** los toma el oxímetro CMS50D+.

### Decodificación de onda (ChoiceMMed / capturas reales)

1. Pares BLE ~11 Hz: `55 AA 22 22 00` + 5×`[LO,HI,FLAG]`, luego paquete 20 B con 6×`[LO,HI,FLAG]`.
2. Amplitud útil = **LO** → ~125 Hz de trazo (no tomar solo `data[3]`).
3. Legacy: trama `0x01` + 5×`[LO,HI,FLAG]` uint16 y strip del constante ~34.
4. Vista paciente: morfología PQRST educativa a la FC del trazado; cribado sobre señal real.

## Una sola vez

```bat
1-instalar-python-bleak.bat
```

Requiere Python 3 y el paquete `bleak`. Bluetooth de la PC encendido.

## Uso en kiosko

1. Encender el MD100C_P cerca de la estación
2. Tocar **Leer electrocardiograma**
3. Dedos en las placas ~30 s (ver onda en pantalla)
4. Tocar **Ya terminó**

## Arranque

Va en `tools\station-bridges`. Manual:

```bat
cd tools\ecg-bridge
node server.mjs
```

Variable opcional: `ECG_MD100C_ADDRESS` (por defecto la MAC fija de arriba).

## Captura automática (siempre on)

Cada medición guarda JSON en `captures/` (`ecg-final-*.json`, snapshots cada 15 s, y `latest.json`).

```bat
node analizar-captura.mjs
node capturar-sesion.mjs --seconds 100
capturar-con-hex.bat
```

`ECG_CAPTURE=0` apaga el guardado. `ECG_CAPTURE_HEX=0` guarda onda sin hex BLE.
