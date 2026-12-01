# Generación y visualización de ondas ECG en monitores cardíacos

Documento de referencia para MaindHealth (kiosko MD100C_P / ChoiceMMed).
Última actualización: 2026-12-01.

## 1. Qué hacen realmente los monitores (no inventan latidos)

Los monitores de signos vitales (Philips IntelliVue, GE, Dräger, Siemens, etc.) **no regeneran** una onda P–QRS–T sintética a partir del pulso. En pantalla muestran la **señal eléctrica real** tras:

1. Digitalización (típic. 250–500 Hz en equipos clínicos; el MD100C_P vía BLE queda ~60 Hz útiles tras quitar el canal ~34).
2. **Filtro pasa-banda** según modo (AHA / fabricantes):
   - **Diagnóstico:** ~0.05–150 Hz (adultos) — máxima fidelidad, ST fiable.
   - **Monitorización:** ~0.5–40 Hz — menos deriva y algo menos de EMG.
   - **Filter / ESU / muscle:** ~0.5–16…20 Hz — más limpia, pierde detalle fino del QRS.
3. **Notch** 50/60 Hz (red eléctrica).
4. Escala de amplitud y barrido temporal (p. ej. 25 mm/s).

Fuentes: Philips 12-Lead Monitoring (modos Diagnostic / Monitoring / Filter); revisión “How trustworthy are ECG monitors? The filter selection dilemma” (AHA 0.05–150 Hz diagnóstico; monitor 0.5–40 Hz; ESU ~0.5–20 Hz).

**Implicación para el kiosko:** si la captura BLE del lead de dedos es ruidosa o el LP es demasiado cerrado, la “señal filtrada” se ve como undulación sin PQRST. Eso **no** se arregla solo con más suavizado: o se mejora el SNR de la señal real, o la **vista educativa** debe usar un modelo morfologico PQRST (ver §2) anclado a los R reales.

## 2. Cómo se *generan* ondas realistas (síntesis / simulación)

Cuando se necesita una onda con morfología PQRST creíble (entrenamiento, demo, vista paciente educativa), el estándar de investigación es **ECGSYN** (PhysioNet) / modelo dinámico de McSharry, Clifford & Tarassenko (IEEE TBME 2003):

### 2.1 Modelo de McSharry / ECGSYN

Tres EDO acopladas `(x, y, z)`. `(x, y)` giran en un ciclo límite; `z` es el voltaje ECG. Cada evento P, Q, R, S, T es un **atractor/repulsor gaussiano** en ángulo `θ_i`:

\[
\dot z = -\sum_{i \in \{P,Q,R,S,T\}} a_i \Delta\theta_i \exp\left(-\frac{\Delta\theta_i^2}{2 b_i^2}\right) - (z - z_{\mathrm{base}})
\]

Parámetros por defecto (orden P Q R S T), PhysioNet `ecgsyn.m`:

| | P | Q | R | S | T |
|---|---|---|---|---|---|
| `ti` (grados) | −70 | −15 | 0 | 15 | 100 |
| `ai` (amplitud) | 1.2 | −5 | 30 | −7.5 | 0.75 |
| `bi` (ancho) | 0.25 | 0.1 | 0.1 | 0.1 | 0.4 |

- `ti`: timing angular del evento en el ciclo cardíaco.
- `ai`: fuerza (signo = polaridad; R grande positivo, Q/S negativos).
- `bi`: anchura gaussiana (P y T más anchos; QRS estrecho).

En tiempo discreto (implementación kiosko), para un latido con R en tiempo `t_R` y periodo RR `T`:

\[
z(t) = \sum_i a_i \cdot \underbrace{\exp\left(-\frac{(t - t_i)^2}{2 \sigma_i^2}\right)}_{\text{lóbulo gaussiano}}
\]

con `t_i = t_R + f_i · T` (fracciones de RR tipo ECGSYN) y `σ_i` en **segundos** dimensionados para ~40–100 Hz.

**Trampa a ~60 Hz:** usar `bi` de `ecgsyn.m` sin reescalar produce σ ≪ 1 muestra → spikes de 1 px (“onda culera”). El kiosko fuerza σ mínima ≈ 1.25 muestras y anchos P/QRS/T legibles; además **ignora** `sampleRateHz` del bridge si sale de 25–160 (p. ej. basura 7.5 Hz por dead-time).

Fuentes: [PhysioNet ECGSYN](https://physionet.org/content/ecgsyn/1.0.0/); McSharry et al., *A dynamical model for generating synthetic electrocardiogram signals*, IEEE TBME 50(3), 2003.

### 2.2 Alternativa simple (suma de lóbulos)

Sin integrar EDO: un latido = suma de **5 gaussianas** (o senos al cuadrado) P,Q,R,S,T con amplitudes y anchos relativos a la tabla ECGSYN. Suficiente para UI educativa a ~60 Hz.

## 3. Lead de dedos (MD100C / finger ECG)

- Canal diferencial tipo “Lead I aproximado”; morfología y polaridad pueden invertirse según mano/dedos.
- Bibliografía de biometría ECG en dedos: FIR 0.5–30 Hz + detección R tipo Engelse–Zeelenberg (derivada + lóbulo negativo), luego Q/S/P/T en ventanas locales.
- El MD100 de mano documenta grabaciones ~30 s y visualización de onda; el bridge MaindHealth decodifica tramas ChoiceMMed y elimina el constante ~34.

Fuentes: Lourenço et al. finger ECG biometrics; documentación ChoiceMMed MD100; bridge `tools/ecg-bridge/server.py`.

## 4. Política MaindHealth (aplicación)

| Capa | Qué usa | Por qué |
|------|---------|---------|
| **Cribado** (`analyzeEcgWave`) | Señal **real** preprocesada (strip + IIR) | No diagnóstico; FC/flags sobre datos del sensor |
| **Vista paciente** (`interpretAsSinusRhythmWave`) | 1) Kalman + R reales → 2) **ensemble average** de latidos si parece sinusal → 3) si no, **ECGSYN** anclado a R/RR reales | El lead de dedos crudo/Kalman rara vez muestra PQRST legible; la interpretación reconstruye ritmo sinusal a partir de la medición |
| **Filtro de monitor** | HP ~0.5 Hz, LP ~18–40 Hz, notch 60 Hz, Kalman adaptativo | Limpieza previa a detección R / cribado |

**No** presentar la vista interpretada como ECG diagnóstico de 12 derivaciones. Etiqueta UI: “interpretación sinusal”.

## 5. Checklist de implementación

1. Generador de un latido: 5 gaussianas con ratios `ai`/`bi` ECGSYN.
2. `buildSinusRhythmWave`: pacing regular a FC dada.
3. `buildDisplaySinusFromSamples`: un latido por cada R detectado en la onda real (amplitud RR reales).
4. Cribado sigue en onda real (sin sustituir por el template).
5. Tests: span QRS alto, FC ~72, irregularidad visible si RR reales irregulares.

## 6. Referencias

1. PhysioNet ECGSYN — https://physionet.org/content/ecgsyn/1.0.0/
2. McSharry PE, Clifford GD, Tarassenko L, Smith LA. IEEE Trans Biomed Eng. 2003.
3. Philips IntelliVue — filter modes Diagnostic / Monitoring / Filter.
4. “How trustworthy are ECG monitors? The filter selection dilemma” — AHA bandwidth guidance.
5. Lourenço A. et al. — finger-based ECG biometrics / segmentation.
6. AHA recommendations for diagnostic ECG bandwidth (0.05–150 Hz adults).
