// 清書：セッションのあとで、録音をもう一度、ていねいに文字にする
//   openai  … OpenAI の文字起こし（自分のAPIキー）。音声を OpenAI に送る
//   gemini  … Google の Gemini（自分のAPIキー・有料の枠で）。音声を Google に送る
// できた行は { at, text, audioId } の形で返す。at は講義の時刻（ミリ秒）
import { parseTranscript } from './transcript.js';

export const OPENAI_MODELS = ['whisper-1', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe'];
export const GEMINI_DEFAULT = 'gemini-2.5-flash';
export const OPENAI_SUM_DEFAULT = 'gpt-4o-mini';
export const CLAUDE_DEFAULT = 'claude-haiku-5-5';

// 同じ言葉が何回も続いたら、2回までに縮める（「なんか、なんか、なんか、…」）。ほとんどがくり返しなら、その行は捨てる
function squash(t) {
  const out = t.replace(/(.{1,15}?)\1{2,}/gu, '$1$1');
  return out.length < t.length * 0.4 && t.length > 40 ? '' : out;
}

/* ---------- OpenAI ---------- */
export const OPENAI_DIARIZE = 'gpt-4o-transcribe-diarize';
async function openaiChunk(blob, { key, model, diarize }) {
  if (diarize) model = OPENAI_DIARIZE;   // 話者を分けるときは、話者分け用のモデルを使う
  const fd = new FormData();
  const ext = /ogg/.test(blob.type) ? 'ogg' : /mp4/.test(blob.type) ? 'm4a' : 'webm';
  fd.append('file', new File([blob], `audio.${ext}`, { type: blob.type || 'audio/webm' }));
  fd.append('model', model);
  fd.append('language', 'ja');
  if (diarize) { fd.append('response_format', 'diarized_json'); fd.append('chunking_strategy', 'auto'); }
  else fd.append('response_format', model === 'whisper-1' ? 'verbose_json' : 'json');
  const res = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: fd });
  if (!res.ok) throw new Error(`OpenAI：${res.status} ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  if (diarize && Array.isArray(j.segments) && j.segments.length) {
    // 話者の記号（A・B…）を、出てきた順に「話者1・話者2…」にする
    const names = {};
    return j.segments.map((s) => {
      const k = String(s.speaker ?? ''); if (k && !names[k]) names[k] = `話者${Object.keys(names).length + 1}`;
      return { t: s.start || 0, text: (names[k] ? `${names[k]}：` : '') + String(s.text || '').trim() };
    });
  }
  if (Array.isArray(j.segments) && j.segments.length) return j.segments.map((s) => ({ t: s.start || 0, text: String(s.text || '').trim() }));
  return { text: j.text || '' };
}

/* ---------- Gemini ---------- */
const b64 = (buf) => { let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
async function geminiChunk(blob, { key, model, diarize }) {
  const prompt = 'この日本語の音声を、聞こえたとおりに文字起こししてください。要約や言い換えはしないでください。'
    + '話の区切りごとに改行し、各行の先頭に、音声の始まりからの時刻を [mm:ss] の形で付けてください。'
    + (diarize ? '声のちがいで話している人を見分け、時刻のあとに「話者1：」「話者2：」のように話者を付けてください。同じ人には同じ番号を付け、話す人が変わったら行を変えてください。' : '')
    + '文字起こし以外は何も書かないでください。';
  const body = { contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: (blob.type || 'audio/webm').split(';')[0], data: b64(await blob.arrayBuffer()) } }] }] };
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Gemini：${res.status} ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  const text = ((j.candidates || [])[0]?.content?.parts || []).map((p) => p.text || '').join('\n');
  const { items, timed } = parseTranscript(text);
  return timed ? items.map((it) => ({ t: it.sec, text: it.text })) : { text };
}

// 時刻のない文章は、文の切れ目で分けて、区切りの長さに等しく並べる
function spread(text, sec) {
  const parts = String(text).split(/(?<=[。！？!?])/).map((x) => x.trim()).filter(Boolean);
  const total = parts.reduce((n, p) => n + p.length, 0) || 1; let pos = 0;
  return parts.map((p) => { const t = (pos / total) * sec; pos += p.length; return { t, text: p }; });
}

/**
 * chunks：[{ id, startAt, endAt, blob() }] 録音の区切り（古い順）
 * opts：{ engine, model, key, diarize（話者を分ける）, onState(text), signal }
 */
export async function seisho(chunks, opts) {
  const { engine, onState, signal } = opts;
  const rows = [];
  const add = (a, list) => { for (const c of list) { const t = squash(String(c.text || '').trim()); if (t) rows.push({ at: Math.round(a.startAt + c.t * 1000), text: t, audioId: a.id }); } };
  const stop = () => { if (signal && signal.aborted) throw new DOMException('やめました', 'AbortError'); };

  // OpenAI・Gemini：録音の区切り（約10分）ごとに送る
  if (!opts.key) throw new Error('APIキーが入っていません。⚙ 設定で入れてください');
  let i = 0;
  for (const a of chunks) {
    stop();
    onState(`${engine === 'openai' ? 'OpenAI' : 'Gemini'}で清書しています… ${++i} / ${chunks.length}`);
    const blob = await a.blob();
    const sec = Math.max(1, ((a.endAt || a.startAt) - a.startAt) / 1000);
    const r = engine === 'openai' ? await openaiChunk(blob, opts) : await geminiChunk(blob, opts);
    add(a, Array.isArray(r) ? r : spread(r.text, sec));
  }
  return rows;
}

/* ---------- 要約：清書と同じ APIキーで、文章を要約させる ---------- */
export async function summarize(prompt, { engine, key, model }) {
  if (!key) throw new Error('APIキーが入っていません。⚙ 設定で入れてください');
  if (engine === 'openai') {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }] }),
    });
    if (!res.ok) throw new Error(`OpenAI：${res.status} ${(await res.text()).slice(0, 200)}`);
    const j = await res.json();
    return String(j.choices?.[0]?.message?.content || '').trim();
  }
  if (engine === 'claude') {
    // Claude（Anthropic）の Messages API。ブラウザから直接呼ぶので、そのための見出しを付ける
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 8000, messages: [{ role: 'user', content: prompt }] }),
    });
    if (!res.ok) throw new Error(`Claude：${res.status} ${(await res.text()).slice(0, 200)}`);
    const j = await res.json();
    if (j.stop_reason === 'refusal') throw new Error('Claude が要約を断りました');
    return (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
  }
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
  });
  if (!res.ok) throw new Error(`Gemini：${res.status} ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  return ((j.candidates || [])[0]?.content?.parts || []).map((p) => p.text || '').join('\n').trim();
}
