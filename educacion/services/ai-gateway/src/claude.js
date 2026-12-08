// ══════════════════════════════════════════════════
//  Claude (Anthropic) para el TEXTO y la LECTURA de PDF (dic-2026: se usa el saldo de Claude
//  en lugar de pagar Gemini). Lo usan eduPlan, eduMentora, eduTareas, eduMapa y eduTutor.
//
//  Queda en Gemini, sin tocar: la voz en vivo (kay.js, Live API) y la clase grabada (clase.js:
//  entra AUDIO, que Claude no escucha).
//
//  Respaldo: si Claude falla (sin saldo, 429, 5xx, red, tiempo, rechazo, respuesta vacía o JSON roto),
//  quien llama sigue con su llamada a Gemini de siempre. Así la app no se corta.
//  Clave: secreto ANTHROPIC_API_KEY en Secret Manager (como GEMINI_API_KEY).
// ══════════════════════════════════════════════════
const { defineSecret } = require('firebase-functions/params');
const Anthropic = require('@anthropic-ai/sdk');

const ANTHROPIC_API_KEY = defineSecret('ANTHROPIC_API_KEY');

// Haiku 5.5 por defecto (extraer, resumir, sugerir: barato). El tutor del alumno usa Sonnet 5.5 (ver tutor.js).
const MODELO = process.env.EDU_MODELO_CLAUDE || 'claude-haiku-5-5';
const MODELO_TUTOR = process.env.EDU_MODELO_CLAUDE_TUTOR || 'claude-sonnet-5-5';
const IMAGENES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

/** Error de "Claude no pudo": quien llama cae a Gemini. */
class ClaudeNoDisponible extends Error {
  constructor(m) {
    super(m);
    this.name = 'ClaudeNoDisponible';
  }
}

/** ¿Este error amerita caer a Gemini? (errores de la API de Claude y los nuestros de arriba). */
const caerAGemini = (err) => err instanceof Anthropic.APIError || err instanceof ClaudeNoDisponible;

let cliente = null;
let claveCliente = null;
function obtenerCliente() {
  let clave = '';
  try {
    clave = ANTHROPIC_API_KEY.value() || '';
  } catch {
    clave = '';
  }
  if (!clave) throw new ClaudeNoDisponible('Falta el secreto ANTHROPIC_API_KEY');
  // Un solo cliente por instancia. Reintentos: 1 del SDK (los tiempos de cada Function son cortos).
  if (!cliente || claveCliente !== clave) {
    cliente = new Anthropic({ apiKey: clave, maxRetries: 1 });
    claveCliente = clave;
  }
  return cliente;
}

/** Partes de Gemini ({text} / {inlineData}) → bloques de Claude (text / image / document). */
function aBloques(partes) {
  return (partes || []).map((p) => {
    if (typeof p?.text === 'string') return { type: 'text', text: p.text };
    const d = p?.inlineData;
    if (d && d.mimeType === 'application/pdf') return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: d.data } };
    if (d && IMAGENES.has(d.mimeType)) return { type: 'image', source: { type: 'base64', media_type: d.mimeType, data: d.data } };
    throw new ClaudeNoDisponible(`Claude no lee ${d?.mimeType || 'esta parte'}`);
  });
}

/** contents de Gemini ([{role:'user'|'model', parts}]) → messages de Claude. */
function aMensajes(contenidos) {
  const mensajes = (contenidos || []).map((c) => ({ role: c.role === 'model' ? 'assistant' : 'user', content: aBloques(c.parts) }));
  while (mensajes.length && mensajes[0].role !== 'user') mensajes.shift();
  return mensajes;
}

/** System: lista de textos; cada bloque estable lleva su marca de caché (prompt caching). */
function aSistema(sistema) {
  const lista = (Array.isArray(sistema) ? sistema : [sistema]).filter((s) => typeof s === 'string' && s.trim());
  return lista.map((text) => ({ type: 'text', text, cache_control: { type: 'ephemeral' } }));
}

/** Saca el JSON de la respuesta (tolera ```json … ``` o texto alrededor). */
function extraerJson(texto) {
  const s = String(texto || '').replace(/```(?:json)?/gi, '').trim();
  const i = s.indexOf('{');
  const f = s.lastIndexOf('}');
  if (i < 0 || f <= i) return null;
  try {
    return JSON.parse(s.slice(i, f + 1));
  } catch {
    return null;
  }
}

const instruccionJson = (esquema) =>
  'Formato de salida: respondé SOLO con un objeto JSON válido (sin markdown ni texto antes o después) que cumpla este JSON Schema:\n' +
  JSON.stringify(esquema);

function textoDe(res) {
  if (res.stop_reason === 'refusal') throw new ClaudeNoDisponible(`Claude rechazó el pedido (${res.stop_details?.category || 'sin categoría'})`);
  return (res.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

function parametros({ modelo, sistema, mensajes, maxTokens, effort }) {
  const p = { model: modelo, max_tokens: maxTokens, system: aSistema(sistema), messages: mensajes, output_config: { effort: effort || 'low' } };
  // Sonnet 5.5: si declina, el servidor reintenta con el modelo de respaldo recomendado (beta).
  if (/sonnet-5-5/.test(modelo)) Object.assign(p, { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
  return p;
}
const api = (c, p) => (p.betas ? c.beta.messages : c.messages);

/**
 * Pedido de JSON (plan, mentora, tareas, mapa). `partes` en formato Gemini.
 * @returns {Promise<{modelo:string, json:object, uso:object}>}  `uso` = usage de Claude (ver costos.costoIA).
 */
async function claudeJson({ partes, sistema, esquema, maxTokens = 8000, modelo = MODELO, limiteMs = 60_000, valido = (j) => !!j }) {
  const c = obtenerCliente();
  const p = parametros({ modelo, sistema: [sistema, instruccionJson(esquema)], mensajes: [{ role: 'user', content: aBloques(partes) }], maxTokens });
  const res = await api(c, p).create(p, { signal: AbortSignal.timeout(limiteMs) });
  const json = extraerJson(textoDe(res));
  if (!valido(json)) {
    const e = new ClaudeNoDisponible(res.stop_reason === 'max_tokens' ? 'Claude se cortó (max_tokens)' : 'Claude devolvió un JSON sin contenido útil');
    e.uso = res.usage;
    e.modelo = modelo;
    throw e;
  }
  return { modelo: modelo, json, uso: res.usage };
}

/**
 * Texto de conversación (tutor). `contenidos` en formato Gemini; con `alPedazo` va en streaming.
 * @returns {Promise<{modelo:string, texto:string, uso:object}>}
 */
async function claudeTexto({ sistema, contenidos, maxTokens = 2000, modelo = MODELO, limiteMs = 25_000, alPedazo = null }) {
  const c = obtenerCliente();
  const p = parametros({ modelo, sistema, mensajes: aMensajes(contenidos), maxTokens });
  const op = { signal: AbortSignal.timeout(limiteMs) };
  let res;
  if (alPedazo) {
    const flujo = api(c, p).stream(p, op);
    for await (const ev of flujo) {
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) await alPedazo(ev.delta.text);
    }
    res = await flujo.finalMessage();
  } else {
    res = await api(c, p).create(p, op);
  }
  const texto = textoDe(res);
  if (!texto.trim()) throw new ClaudeNoDisponible('Claude devolvió una respuesta vacía');
  return { modelo: modelo, texto, uso: res.usage };
}

/** Aviso claro en los logs cuando se cae a Gemini. */
function avisarRespaldo(donde, err) {
  console.warn(JSON.stringify({ evento: 'claude_respaldo_gemini', donde, status: err?.status || null, error: String(err?.message || err).slice(0, 300) }));
}

module.exports = { ANTHROPIC_API_KEY, MODELO, MODELO_TUTOR, ClaudeNoDisponible, caerAGemini, claudeJson, claudeTexto, avisarRespaldo, aBloques, aMensajes, aSistema, extraerJson };
