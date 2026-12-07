// ══════════════════════════════════════════════════
//  Costo estimado de la voz en vivo, a partir del usageMetadata que manda la
//  Live API de Gemini en cada turno.
//
//  Precios en USD por millón de tokens (Gemini 3.1 Flash Live preview, nov-2026,
//  según agregadores de precios: confirmar en ai.google.dev/pricing y ajustar acá
//  o con variables EDU_PRECIO_*). Audio ≈ 25 tokens por segundo.
// ══════════════════════════════════════════════════

function precio(nombre, porDefecto) {
  const v = Number(process.env[nombre]);
  return Number.isFinite(v) && v >= 0 ? v : porDefecto;
}

const PRECIOS_USD_POR_MILLON = {
  entradaTexto: precio('EDU_PRECIO_ENTRADA_TEXTO', 0.75),
  entradaAudio: precio('EDU_PRECIO_ENTRADA_AUDIO', 3.0),
  salidaTexto: precio('EDU_PRECIO_SALIDA_TEXTO', 4.5),
  salidaAudio: precio('EDU_PRECIO_SALIDA_AUDIO', 12.0),
};

const VACIO = () => ({ entradaTexto: 0, entradaAudio: 0, salidaTexto: 0, salidaAudio: 0 });

function entero(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 50_000_000) : 0;
}

// Reparte una lista de {modality, tokenCount} en texto / audio.
function repartir(detalles, total, clave, acc) {
  let asignado = 0;
  for (const d of Array.isArray(detalles) ? detalles : []) {
    const n = entero(d?.tokenCount);
    asignado += n;
    if (String(d?.modality).toUpperCase() === 'AUDIO') acc[`${clave}Audio`] += n;
    else acc[`${clave}Texto`] += n;
  }
  // Si el total es mayor que el detalle (o no hay detalle), el resto se cuenta como
  // audio: es lo más caro, así la estimación nunca queda corta.
  const resto = entero(total) - asignado;
  if (resto > 0) acc[`${clave}Audio`] += resto;
}

/** Convierte un usageMetadata de la Live API en tokens por tipo. */
function normalizarUso(meta) {
  const acc = VACIO();
  if (!meta || typeof meta !== 'object') return acc;
  repartir(meta.promptTokensDetails, meta.promptTokenCount, 'entrada', acc);
  repartir(meta.responseTokensDetails, meta.responseTokenCount, 'salida', acc);
  acc.entradaTexto += entero(meta.toolUsePromptTokenCount);
  acc.salidaTexto += entero(meta.thoughtsTokenCount);
  return acc;
}

function sumar(a, b) {
  const r = VACIO();
  for (const k of Object.keys(r)) r[k] = (a[k] || 0) + (b[k] || 0);
  return r;
}

function totalTokens(t) {
  return t.entradaTexto + t.entradaAudio + t.salidaTexto + t.salidaAudio;
}

function costoUsd(t) {
  let usd = 0;
  for (const [k, p] of Object.entries(PRECIOS_USD_POR_MILLON)) usd += ((t[k] || 0) * p) / 1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

/**
 * Resume la lista de usageMetadata de una charla. La Live API manda uno por turno
 * y cada turno vuelve a cobrar todo el contexto acumulado, así que lo facturado es
 * la SUMA de los turnos.
 */
function resumirUso(lista) {
  const turnos = (Array.isArray(lista) ? lista : []).slice(0, 500).map(normalizarUso);
  const tokens = turnos.reduce(sumar, VACIO());
  return { turnos: turnos.length, tokens, totalTokens: totalTokens(tokens), costoUsd: costoUsd(tokens) };
}

// ── Clase grabada (EDU.04a): una llamada normal (no Live) con audio adentro ──
// USD por millón de tokens según el modelo (precios de agregadores, nov-2026:
// confirmar en ai.google.dev/pricing). Audio ≈ 32 tokens por segundo.
const PRECIOS_CLASE = {
  'gemini-3.1-flash-lite': { entradaTexto: 0.25, entradaAudio: 0.5, salida: 1.5 },
  'gemini-2.5-flash-lite': { entradaTexto: 0.1, entradaAudio: 0.3, salida: 0.4 },
  'gemini-2.5-flash': { entradaTexto: 0.3, entradaAudio: 1.0, salida: 2.5 },
};
// Si el modelo no está en la tabla, se usa el más caro de la tabla (la estimación nunca queda corta).
const PRECIO_CLASE_DESCONOCIDO = { entradaTexto: 0.3, entradaAudio: 1.0, salida: 3.0 };

function precioClase(modelo) {
  const base = PRECIOS_CLASE[String(modelo || '').replace(/-preview.*$|-\d{2}-\d{4}$/, '')] || PRECIO_CLASE_DESCONOCIDO;
  return {
    entradaTexto: precio('EDU_PRECIO_CLASE_ENTRADA_TEXTO', base.entradaTexto),
    entradaAudio: precio('EDU_PRECIO_CLASE_ENTRADA_AUDIO', base.entradaAudio),
    salida: precio('EDU_PRECIO_CLASE_SALIDA', base.salida),
  };
}

/** Costo de una llamada generateContent a partir de su usageMetadata. */
function costoClase(meta, modelo) {
  const acc = VACIO();
  if (meta && typeof meta === 'object') {
    repartir(meta.promptTokensDetails, meta.promptTokenCount, 'entrada', acc);
    acc.salidaTexto += entero(meta.candidatesTokenCount) + entero(meta.thoughtsTokenCount);
  }
  const p = precioClase(modelo);
  const usd = (acc.entradaTexto * p.entradaTexto + acc.entradaAudio * p.entradaAudio + acc.salidaTexto * p.salida) / 1_000_000;
  return { tokens: acc, totalTokens: totalTokens(acc), costoUsd: Math.round(usd * 1_000_000) / 1_000_000, precios: p };
}

// ── Claude (dic-2026): texto y lectura de PDF ──
// USD por millón de tokens. Caché: escribir = 1,25 × entrada; leer = 0,1 × entrada.
const PRECIOS_CLAUDE = {
  'claude-haiku-5-5': { entrada: 0.1, salida: 0.5 },
  'claude-sonnet-5-5': { entrada: 2.0, salida: 10.0 },
};
// Modelo que no está en la tabla: el más caro de la tabla (la estimación nunca queda corta).
const PRECIO_CLAUDE_DESCONOCIDO = { entrada: 2.0, salida: 10.0 };

/** Costo de una llamada a Claude a partir de su `usage` (mismo formato que costoClase). */
function costoClaude(uso, modelo) {
  const acc = VACIO();
  const base = PRECIOS_CLAUDE[String(modelo || '')] || PRECIO_CLAUDE_DESCONOCIDO;
  const p = { entrada: precio('EDU_PRECIO_CLAUDE_ENTRADA', base.entrada), salida: precio('EDU_PRECIO_CLAUDE_SALIDA', base.salida) };
  const u = uso && typeof uso === 'object' ? uso : {};
  const entrada = entero(u.input_tokens);
  const escritura = entero(u.cache_creation_input_tokens);
  const lectura = entero(u.cache_read_input_tokens);
  acc.entradaTexto = entrada + escritura + lectura;
  acc.salidaTexto = entero(u.output_tokens);
  const usd = ((entrada + escritura * 1.25 + lectura * 0.1) * p.entrada + acc.salidaTexto * p.salida) / 1_000_000;
  return { tokens: acc, totalTokens: totalTokens(acc), costoUsd: Math.round(usd * 1_000_000) / 1_000_000, precios: p };
}

/** Costo de una llamada de texto/JSON, sea de Claude (`usage`) o de Gemini (`usageMetadata`). */
function costoIA(uso, modelo) {
  return /^claude-/.test(String(modelo || '')) ? costoClaude(uso, modelo) : costoClase(uso, modelo);
}

module.exports = { PRECIOS_USD_POR_MILLON, normalizarUso, resumirUso, costoUsd, totalTokens, costoClase, precioClase, PRECIOS_CLAUDE, costoClaude, costoIA };
