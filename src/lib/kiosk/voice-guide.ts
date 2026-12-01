import type { KioskStep } from "@/lib/db/schema/station-kiosk";

const MUTE_KEY = "maindhealth:kiosk-voice-muted";

/** Cómo debe sonar la marca en voz (TTS). */
export const BRAND_VOICE = "Mainjeealt";

/** Bienvenida hablada al iniciar consulta. */
export const KIOSK_WELCOME_VOICE = `Bienvenido a la estación de telemedicina de ${BRAND_VOICE}. Estamos aquí para cuidarle.`;

function joinVoiceSteps(steps: readonly string[]) {
  return steps.join(" ");
}

/** Instrucciones en pantalla = mismas frases que habla la bocina (una por botón). */
export const WEIGHT_HEIGHT_VOICE_STEPS = [
  "Paso uno: peso y altura.",
  "Toque Leer báscula ahora.",
  "Súbase, párese erguido al frente y espere.",
  "Al terminar, baje y toque Continuar.",
] as const;

export const BLOOD_PRESSURE_VOICE_STEPS = [
  "Paso dos: presión arterial.",
  "Pulse el botón de encendido del baumanómetro.",
  "Toque el botón verde «Leer presión ahora».",
  "Brazo en el túnel, a la altura del corazón; pulse encendido otra vez para medir.",
  "Espere. Retire el brazo y pulse encendido otra vez para apagar.",
] as const;

export const OXYGEN_VOICE_STEPS = [
  "Paso tres: oxigenación y pulso.",
  "Toque el botón verde «Leer oxímetro ahora».",
  "Pulse el botón blanco del oxímetro.",
  "Coloque el dedo en el oxímetro.",
  "Espere a que la máquina muestre el resultado.",
  "Solo entonces retire el dedo y déjelo en su lugar.",
  "Si tiene uñas largas o artificiales, coloque el dedo de lado para obtener una buena lectura.",
] as const;

/** @deprecated Preferir el paso incluido en OXYGEN_VOICE_STEPS. */
export const OXYGEN_NAIL_TIP =
  "Si tiene uñas largas o artificiales, coloque el dedo de lado para obtener una buena lectura.";

/** Mismas frases, palabra por palabra, que las tarjetas del paso en pantalla. */
export const TEMPERATURE_VOICE_STEPS = [
  "Paso cuatro: temperatura.",
  "Ubique el termómetro de la estación.",
  "Toque el botón verde «Leer temperatura ahora».",
  "Acerque la frente al termómetro y espere el pitido.",
  "Deje el termómetro en su lugar.",
] as const;

export const ECG_VOICE_STEPS = [
  "Paso cinco: electrocardiograma.",
  "Encienda el MD100C_P. Si las placas están sucias, límpielas; si la piel está muy seca, humedezca un poco los dedos.",
  "Toque Leer electrocardiograma. Dedos firmes en las placas, sin apretar.",
  "Manos apoyadas, brazos relajados, sin hablar ni moverse.",
  "Mantenga el contacto un minuto y medio; luego toque Ya terminó.",
] as const;

/** Checklist táctil del manual ChoiceMMed (antes / durante la medición). */
export const ECG_CONTACT_CHECKLIST = [
  "No apriete las placas (manual: contacto firme sin presión).",
  "Piel muy seca → humedezca un poco; piel mojada o con sudor → seque antes.",
  "Quédese quieto: manos apoyadas, sin hablar ni tensar los brazos.",
  "Si el aviso dice contacto malo, no continúe: afloje, humedezca y repita ≥30 s seguidos.",
] as const;

/** Frases humanas por paso — guía hablada del kiosko táctil. */
export const KIOSK_VOICE_SCRIPTS: Partial<Record<KioskStep, string>> = {
  welcome: `${KIOSK_WELCOME_VOICE} Escuchará las instrucciones por la bocina de la estación. Toque Iniciar atención cuando esté listo. Si se siente muy mal, hay una opción de ayuda urgente.`,
  service: `Con calma, elija el servicio que necesita. Estamos con usted en cada paso.`,
  payment:
    "Escriba su correo electrónico con el teclado táctil. Luego toque Generar QR para pagar. Escanee el código con su celular, pague ahí con su tarjeta, y esta pantalla continuará sola cuando el pago quede aprobado.",
  identification: `Díganos si es su primera visita a ${BRAND_VOICE}, o si ya tiene su perfil. También puede entrar con su usuario y contraseña. Si los olvidó, elija Olvidé mi usuario o contraseña: búsquese por teléfono o correo y cree una clave nueva.`,
  registration:
    "Vamos a registrar sus datos con cuidado. Use el teclado en pantalla si lo necesita. El correo electrónico es obligatorio: ahí le enviaremos su receta. Al final puede crear un usuario sencillo para volver más rápido la próxima vez.",
  symptoms:
    "Cuéntenos qué siente. Toque las opciones que mejor describan cómo se encuentra. Las tarjetas en color ámbar son síntomas de alerta: si marca uno, priorizaremos teleconsulta con un médico si es necesario. Deslice hacia abajo si no ve todas las opciones. No hay prisa.",
  antecedents:
    "Su historial de salud. Responda sí o no: diabetes, presión alta, asma, corazón y alergias a medicamentos. Luego toque Continuar.",
  consent:
    "Le pedimos su consentimiento informado. Escuche o lea con calma, escriba su nombre y acepte para continuar. Estamos para cuidarle.",
  clinical:
    "Seleccione sus síntomas y complete el formulario. Debe aceptar el consentimiento antes de continuar.",
  preparation:
    "Muy bien. Ahora tomaremos sus signos vitales, uno por uno. En cada aparato le diremos cuándo iniciar y cuándo terminó. Toque Continuar para empezar con la báscula: peso y altura.",
  weight_height: joinVoiceSteps(WEIGHT_HEIGHT_VOICE_STEPS),
  blood_pressure: joinVoiceSteps(BLOOD_PRESSURE_VOICE_STEPS),
  oxygen: joinVoiceSteps(OXYGEN_VOICE_STEPS),
  temperature: joinVoiceSteps(TEMPERATURE_VOICE_STEPS),
  ecg: joinVoiceSteps(ECG_VOICE_STEPS),
  summary:
    "Revise sus signos vitales. Cada uno muestra el rango normal y si está dentro o fuera. Esta información también quedará en su receta, de forma clara, para que el médico y usted la tengan. Cuando esté listo, toque Revisar mi atención con el equipo médico.",
  analysis:
    "Un momento, por favor. El equipo médico de la estación está revisando su información con cuidado. Quédese aquí.",
  result:
    "La revisión ya terminó. Aquí está el resultado. Léalo con calma. Cuando esté listo, toque Continuar para ver su receta.",
  waiting: `Respire despacio. Mire la pantalla principal frente a usted, donde está la cámara. Hable hacia el micrófono de la estación. Un doctor se conectará pronto. Aquí en la pantalla táctil ya no necesita tocar nada.`,
  consultation:
    "La teleconsulta está en la pantalla principal. Mire a la cámara y hable con claridad hacia el micrófono. Está en buenas manos.",
};

/** Ayuda urgente: primero pagar (QR en celular), luego teleconsulta. */
export const CRISIS_PAY_FIRST_VOICE =
  "Entendido. Primero realizaremos el pago de la consulta general. Escriba su correo, genere el código QR y páguelo con su celular. Cuando el pago quede aprobado, avisaremos al médico de inmediato.";

/** Tras Continuar: receta, correo automático, Sí/No para imprimir. */
export const RESULT_PRESCRIPTION_VOICE =
  "Su receta se enviará a su correo electrónico. Indique si también desea una copia impresa: toque Sí o No. Cualquier opción termina la atención y vuelve al inicio.";
export const STRIPE_QR_WAITING_VOICE =
  "Escanee el código QR con su celular y complete el pago allí. Puede escribir el número de tarjeta en su teléfono. Esta pantalla detectará el pago sola; no hace falta acercar la tarjeta a ningún terminal.";

/** Teleconsulta terminó: liberar kiosco. */
export const TELECONSULTA_ENDED_VOICE =
  "Su teleconsulta terminó. Gracias. La estación queda lista para el siguiente paciente.";

/** Mensajes de calma en modo crisis (se rotan). */
export const CRISIS_CALM_SCRIPTS = [
  "Está a salvo. Quédese aquí con nosotros. Respire despacio: inspire por la nariz… y suelte el aire por la boca.",
  "Todo estará bien. Un médico de la estación se está conectando para atenderle. No está solo.",
  "Relaje los hombros. Respire otra vez con calma. Estamos cuidándole en este momento.",
  "Muy bien. Siga respirando lento. En un momento verá al doctor en la pantalla de enfrente.",
];

/** Segunda página del historial (medicamentos). */
export const ANTECEDENTS_PAGE2_VOICE =
  "¿Toma algún medicamento actualmente? Si sí, escríbalo. Si no toma ninguno, déjelo vacío y toque Continuar.";

/**
 * Frases legacy de inicio/fin de lectura.
 * En mediciones la bocina solo lee *_VOICE_STEPS (instrucciones en pantalla).
 */
export const SCALE_MOUNT_VOICE = joinVoiceSteps(WEIGHT_HEIGHT_VOICE_STEPS);
export const SCALE_SUCCESS_VOICE = joinVoiceSteps(WEIGHT_HEIGHT_VOICE_STEPS);
export const OXYGEN_START_VOICE = joinVoiceSteps(OXYGEN_VOICE_STEPS);
export const OXYGEN_SUCCESS_VOICE = joinVoiceSteps(OXYGEN_VOICE_STEPS);
export const BP_START_VOICE = joinVoiceSteps(BLOOD_PRESSURE_VOICE_STEPS);
export const TEMP_START_VOICE = joinVoiceSteps(TEMPERATURE_VOICE_STEPS);
export const BP_SUCCESS_VOICE = joinVoiceSteps(BLOOD_PRESSURE_VOICE_STEPS);
export const TEMP_SUCCESS_VOICE = joinVoiceSteps(TEMPERATURE_VOICE_STEPS);
export const ECG_START_VOICE = joinVoiceSteps(ECG_VOICE_STEPS);
export const ECG_SUCCESS_VOICE = joinVoiceSteps(ECG_VOICE_STEPS);

/** @deprecated Mediciones ya no hablan al terminar; se conservan por compatibilidad. */
export const VITAL_DONE_VOICE: Partial<Record<KioskStep, string>> = {
  weight_height: SCALE_SUCCESS_VOICE,
  blood_pressure: BP_SUCCESS_VOICE,
  oxygen: OXYGEN_SUCCESS_VOICE,
  temperature: TEMP_SUCCESS_VOICE,
  ecg: ECG_SUCCESS_VOICE,
};


/** Limpia texto para TTS: sin símbolos que se lean en voz alta, con pausas naturales. */
export function sanitizeForSpeech(text: string): string {
  return text
    .replace(/MaindHealth/gi, BRAND_VOICE)
    .replace(/Maind Health/gi, BRAND_VOICE)
    .replace(/Maindjealt/gi, BRAND_VOICE)
    .replace(/Maindgeeealt/gi, BRAND_VOICE)
    .replace(/Mainjeealt/gi, BRAND_VOICE)
    .replace(/\s*[·•|/\\]\s*/g, ". ")
    .replace(/\s*[–—]\s*/g, ", ")
    .replace(/[/\\]/g, " ")
    .replace(/[«»""„]/g, "")
    .replace(/[{}[\]()<>]/g, " ")
    .replace(/[*_#=`~^]/g, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/\s*\.\s*\./g, ".")
    .trim();
}

function forSpeech(text: string): string {
  return sanitizeForSpeech(text);
}

export function isKioskVoiceMuted(): boolean {
  try {
    return localStorage.getItem(MUTE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setKioskVoiceMuted(muted: boolean) {
  try {
    localStorage.setItem(MUTE_KEY, muted ? "1" : "0");
  } catch {
    /* ignore */
  }
}

function pickSpanishVoice(): SpeechSynthesisVoice | null {
  if (typeof window === "undefined" || !window.speechSynthesis) return null;
  const voices = window.speechSynthesis.getVoices();
  const preferred =
    voices.find((v) => /es-MX/i.test(v.lang)) ||
    voices.find((v) => /es-US/i.test(v.lang)) ||
    voices.find((v) => /^es\b/i.test(v.lang)) ||
    voices.find((v) => /spanish|español/i.test(v.name));
  return preferred ?? null;
}

export function stopKioskVoice() {
  if (typeof window === "undefined" || !window.speechSynthesis) return;
  window.speechSynthesis.cancel();
}

export function speakKiosk(
  text: string,
  opts?: { force?: boolean; onEnd?: () => void },
) {
  if (typeof window === "undefined" || !window.speechSynthesis) {
    opts?.onEnd?.();
    return;
  }
  if (!opts?.force && isKioskVoiceMuted()) {
    opts?.onEnd?.();
    return;
  }
  const trimmed = text.trim();
  if (!trimmed) {
    opts?.onEnd?.();
    return;
  }

  window.speechSynthesis.cancel();

  const utter = new SpeechSynthesisUtterance(forSpeech(trimmed));
  utter.lang = "es-MX";
  utter.rate = 0.9;
  utter.pitch = 1;
  utter.volume = 1;
  const voice = pickSpanishVoice();
  if (voice) utter.voice = voice;

  let ended = false;
  let started = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    opts?.onEnd?.();
  };
  utter.onend = finish;
  utter.onerror = finish;

  const speakNow = () => {
    if (started || ended) return;
    started = true;
    try {
      window.speechSynthesis.resume();
    } catch {
      /* ignore */
    }
    window.speechSynthesis.speak(utter);
  };

  // Edge: cancel() a veces bloquea el siguiente speak si es inmediato.
  const startDelayMs = opts?.force ? 80 : 120;
  if (window.speechSynthesis.getVoices().length === 0) {
    window.speechSynthesis.addEventListener("voiceschanged", () => {
      window.setTimeout(speakNow, startDelayMs);
    }, { once: true });
    window.setTimeout(speakNow, 350);
  } else {
    window.setTimeout(speakNow, startDelayMs);
  }
}

export function speakKioskStep(step: KioskStep, opts?: { force?: boolean }) {
  const script = KIOSK_VOICE_SCRIPTS[step];
  if (script) speakKiosk(script, opts);
}

/**
 * Habla un error de validación de forma humana:
 * sin símbolos, y con pausa entre cada punto pendiente.
 */
export function speakKioskError(message: string) {
  const raw = message.trim();
  if (!raw) return;
  const parts = raw
    .split(/\s*[·|;]\s*|\.\s+/)
    .map((p) => sanitizeForSpeech(p.replace(/^\d+\.\s*/, "")))
    .filter((p) => p.length > 2);
  const body =
    parts.length <= 1
      ? sanitizeForSpeech(raw)
      : parts.map((p, i) => `${i + 1}. ${p}`).join(". ");
  speakKiosk(`Un momento. ${body}. Cuando lo complete, toque Continuar.`, {
    force: true,
  });
}
