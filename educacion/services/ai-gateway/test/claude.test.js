// Dic-2026 — Claude para texto y PDF: conversión de formatos y costos (sin red).
const test = require('node:test');
const assert = require('node:assert/strict');
const { aBloques, aMensajes, aSistema, extraerJson, ClaudeNoDisponible, caerAGemini } = require('../src/claude');
const { costoClaude, costoIA } = require('../src/costos');

test('partes de Gemini → bloques de Claude (texto, PDF, imagen)', () => {
  const b = aBloques([{ text: 'hola' }, { inlineData: { mimeType: 'application/pdf', data: 'QUJD' } }, { inlineData: { mimeType: 'image/png', data: 'QUJD' } }]);
  assert.deepEqual(b[0], { type: 'text', text: 'hola' });
  assert.equal(b[1].type, 'document');
  assert.equal(b[1].source.media_type, 'application/pdf');
  assert.equal(b[2].type, 'image');
});

test('audio no lo lee Claude → ClaudeNoDisponible (cae a Gemini)', () => {
  assert.throws(() => aBloques([{ inlineData: { mimeType: 'audio/webm', data: 'x' } }]), (e) => e instanceof ClaudeNoDisponible && caerAGemini(e));
});

test('historial: model → assistant y empieza con el usuario', () => {
  const m = aMensajes([{ role: 'model', parts: [{ text: 'a' }] }, { role: 'user', parts: [{ text: 'b' }] }, { role: 'model', parts: [{ text: 'c' }] }, { role: 'user', parts: [{ text: 'd' }] }]);
  assert.deepEqual(m.map((x) => x.role), ['user', 'assistant', 'user']);
});

test('system con caché en cada bloque, sin vacíos', () => {
  const s = aSistema(['uno', '', 'dos']);
  assert.equal(s.length, 2);
  assert.deepEqual(s[0].cache_control, { type: 'ephemeral' });
});

test('extraerJson tolera markdown y texto alrededor', () => {
  assert.deepEqual(extraerJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extraerJson('Acá va: {"a":{"b":2}} listo'), { a: { b: 2 } });
  assert.equal(extraerJson('nada'), null);
});

test('costo de Claude: Haiku 5.5 con caché', () => {
  // 1M entrada × 0,10 + 1M escritura × 0,125 + 1M lectura × 0,01 + 1M salida × 0,50 = 0,735
  const c = costoClaude({ input_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6, output_tokens: 1e6 }, 'claude-haiku-5-5');
  assert.equal(c.costoUsd, 0.735);
  assert.equal(c.tokens.entradaTexto, 3e6);
  assert.equal(c.totalTokens, 4e6);
});

test('costoIA elige la tabla según el modelo', () => {
  assert.equal(costoIA({ input_tokens: 1e6, output_tokens: 0 }, 'claude-sonnet-5-5').costoUsd, 2);
  assert.equal(costoIA({ promptTokenCount: 1e6, promptTokensDetails: [{ modality: 'TEXT', tokenCount: 1e6 }] }, 'gemini-2.5-flash-lite').costoUsd, 0.1);
});
