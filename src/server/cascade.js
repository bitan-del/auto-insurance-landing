/* ═══════════════════════════════════════════════════════════════════════════════════════════════
   CASCADE BRAIN — the cheap voice agent: ears, brain and mouth bought separately.

   WHY THIS EXISTS. Gemini Live is one model doing speech-to-speech, and it is priced like it:
   ₹4.55 per minute of audio, ₹2.74 per answered call (measured against the September invoice, not
   estimated). Roughly a third of that is the system prompt, which Live re-counts on EVERY turn and
   cannot cache; another third is the agent's own voice, billed at $12/1M on the way out and then
   again at $3/1M as context on every turn after. Nothing at the model level fixes either — Flash-Lite
   has no Live API, `cachedContent` is not a field the Live setup accepts, and `maxOutputTokens` cuts
   her off mid-sentence. All four were tested against the live API before this file was written.

   A cascade pays commodity rates for each leg instead: streaming speech-to-text, a small LLM whose
   system prompt CAN be cached (75-90% off the part that dominates our bill), and a text-to-speech
   vendor charging a tenth of Gemini's audio-output rate.

   WHAT IT COSTS IN EXCHANGE. Latency. Gemini Live answers in 314ms measured over 342 answered calls;
   a cascade is three network hops; this file gets it to ~1.3-1.8s from the customer's last word to
   her first sound, measured (see stats.firstAudioMs), and a filler in her own voice covers the gap. On the 46% of answered calls that end
   inside two turns (1.2% conversion) nobody will notice. On the 6-20 turn calls that convert at
   35-44% it might cost a sale, which is exactly why this is a per-lead-type choice and not a
   replacement — see voiceBrainFor() in server.js.

   ⚠️ IT IS A BRAIN, NOT A CALL. Everything that makes a call sound like a person already lives in
   VoiceSession: the pacer, the anti-alias downsample, the AGC, the room-tone bed, the greeting hold,
   the interrupt guard, the fillers, the no-human timers, the recording and the cost metering. This
   class implements exactly the interface VoiceSession expects of GeminiLive — same methods, same
   events — so it inherits all of it and this file only has to answer "what does she say next".

   THE INTERFACE (must match GeminiLive):
     methods  connect() · sendAudio(pcm16@16k) · kickoff(text) · sendToolResponse(id,name,resp) · close()
     property ready · langPin
     events   ready · audio(buf,rate) · transcript({role,text}) · toolCall({id,name,args})
              interrupted · usage(u) · close(info) · error(e)
   ═══════════════════════════════════════════════════════════════════════════════════════════════ */

import { EventEmitter } from "node:events";
import http2 from "node:http2";
import { bufferToInt16, rmsOf } from "./voice.js";

const GL = "https://generativelanguage.googleapis.com/v1beta/";

/* ---------------------------------------------------------------------------------------------
   TURN DETECTION — the job Gemini Live was doing for us, and the piece a cascade cannot buy.

   Live has `automaticActivityDetection` on its side of the socket; here the audio arrives as raw
   frames and nothing decides where a sentence ends until this does. The thresholds mirror the ones
   already tuned on the Live side (owner, 11 Sep 2026: "while the customer is saying something it
   stops in between") rather than inventing new ones: a real drop in energy, not a breath.

   ⚠️ SILENCE IS MEASURED IN AUDIO TIME, NOT WALL TIME. Plivo delivers ~20ms of audio every ~20ms,
   but a stalled socket or a GC pause makes wall-clock silence look longer than the customer was
   actually quiet, and the turn closes while they are mid-word. Counting the samples we were handed
   is immune to that.
--------------------------------------------------------------------------------------------- */
class Vad {
  constructor({ rate = 16000, silenceMs = 420, prefixMs = 80, startRms = 900, keepRms = 500 } = {}) {
    this.rate = rate;
    this.silenceSamples = Math.round((silenceMs / 1000) * rate);
    this.prefixSamples = Math.round((prefixMs / 1000) * rate);
    this.startRms = startRms;      // energy that OPENS a turn — deliberately higher than the one that keeps it open
    this.keepRms = keepRms;        // ...so a trailing quiet syllable does not end the sentence
    this.speaking = false;
    this.quiet = 0;                // samples of silence since the last speech
    this.pre = [];                 // rolling pre-roll so a turn keeps the consonant that opened it
    this.preLen = 0;
  }
  /** @returns {"idle"|"start"|"speech"|"end"} what this frame did to the turn */
  push(pcm) {
    const loud = rmsOf(pcm);
    if (!this.speaking) {
      // hold a short pre-roll: speech recognition on a phone line loses the first phoneme otherwise
      this.pre.push(pcm); this.preLen += pcm.length;
      while (this.preLen > this.prefixSamples && this.pre.length > 1) this.preLen -= this.pre.shift().length;
      if (loud >= this.startRms) { this.speaking = true; this.quiet = 0; return "start"; }
      return "idle";
    }
    if (loud >= this.keepRms) { this.quiet = 0; return "speech"; }
    this.quiet += pcm.length;
    if (this.quiet >= this.silenceSamples) { this.speaking = false; return "end"; }
    return "speech";
  }
  /** the pre-roll to prepend to an utterance, then forget */
  takePre() { const out = this.pre.slice(); this.pre = []; this.preLen = 0; return out; }
  reset() { this.speaking = false; this.quiet = 0; this.pre = []; this.preLen = 0; }
}

/* PCM16 mono -> a WAV container. Both the Gemini and Fish speech endpoints want a self-describing
   file rather than headerless samples, and an utterance is small enough that building it per turn
   costs nothing worth measuring. */
function wavOf(pcm16, rate) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm16.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm16.length, 40);
  return Buffer.concat([h, pcm16]);
}
/* Strip a RIFF header if one is there. Fish returns WAV; Gemini returns bare PCM with the rate in
   the mime type. Guarding on the magic rather than on the provider keeps the callers honest. */
function pcmOf(buf) {
  return (buf.length > 44 && buf.toString("ascii", 0, 4) === "RIFF") ? buf.subarray(44) : buf;
}

/* ═════════════════════════ THE THREE LEGS ═════════════════════════
   Each is a plain async function so a vendor can be swapped without touching the turn loop, and so
   the pilot can start on the keys we already have (Gemini for all three) and move leg by leg to the
   cheap providers as their keys arrive. The economics only work once the mouth is somebody else's:
   Gemini's audio OUT is the single most expensive rate in the stack.
   ═════════════════════════════════════════════════════════════════ */

/** EARS. Utterance in (PCM16 16k), text out. */
async function sttGemini({ apiKey, model, pcm, signal, languageHint }) {
  const r = await fetch(GL + "models/" + encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(apiKey), {
    method: "POST", headers: { "Content-Type": "application/json" }, signal,
    body: JSON.stringify({
      // A transcription prompt, not a conversation: the only acceptable output is what was said.
      systemInstruction: { parts: [{ text: "Transcribe the caller's speech verbatim in " + (languageHint || "Hindi written in Roman script (Hinglish)") + ". Output ONLY the words spoken, nothing else. If there is no speech, output nothing." }] },
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: "audio/wav", data: wavOf(pcm, 16000).toString("base64") } }] }],
      generationConfig: { thinkingConfig: { thinkingBudget: 0 }, temperature: 0, maxOutputTokens: 120 },
    }),
  });
  const j = await r.json();
  if (j.error) throw new Error("stt: " + j.error.message);
  const text = ((((j.candidates || [])[0] || {}).content || {}).parts || []).map((p) => p.text || "").join("").trim();
  return { text, usage: j.usageMetadata || null };
}

/* ---------------------------------------------------------------------------------------------
   EARS, THE REAL ONES — Sarvam's realtime socket (saaras:v3-realtime).

   This is the leg that turns a demo into a phone call. It takes linear16 mono 16k, which is exactly
   what VoiceSession already hands a brain, so nothing has to be converted; it returns partial
   transcripts WHILE the customer is still talking; and it can run the voice-activity detection
   server-side. Measured against the key on 14 Sep 2026, streaming Hindi in 100ms frames:

       first partial                        ~1,000ms in, still mid-sentence, 20+ partials a turn
       server VAD, silence 500 (default)    final 774ms after the last word
       server VAD, silence 300              final 558ms — and it CUT TWO OF FIVE TEST SENTENCES IN
                                            HALF at a natural mid-sentence pause ("haan ji boliye, |
                                            kaun bol raha hai?" came back as two turns)
       MANUAL endpointing                   final 136-291ms after we send speech_end

   ⚠️ SO THE TURN IS OURS TO CALL, NOT THE SERVER'S. `endpointing=manual` hands the boundary to the
   client: we send speech_start / speech_end and Sarvam finalises whatever it has ~150-250ms later.
   The local Vad in CascadeBrain decides when — with the SAME silence threshold the owner tuned for
   Gemini Live after the "it stops in between" complaint (11 Sep 2026), so the cascade cuts nobody
   off that Live would not. Server VAD stays available (endpointing="vad") and is what the pilot
   falls back to if the local detector misbehaves on real lines.

   ⚠️ SARVAM BILLS PER SECOND OF AUDIO STREAMED, SILENCE INCLUDED (₹30/hour) — so under manual
   endpointing the brain streams ONLY the customer's speech (from our detector's start, with a
   pre-roll, to its end) and nothing while she talks or the line is quiet. Measured 15 Sep 2026: the
   final still lands 186-205ms after speech_end with no trailing audio, and a 39-second session
   billed 5.56s. Under server VAD every frame must flow, or the server never hears the customer
   stop. `bytesSent` is the meter; `session.end` carries their authoritative number but arrives
   after the call row is written, so ours is the one that gets priced.

   The transcript comes back in DEVANAGARI, not the Roman Hinglish Gemini Live returns. That is fine
   and was already provided for: nameSaidEvidence carries a DEVA_LATIN map for precisely this, and
   isForeignScript treats Devanagari as native. It is worth knowing when reading transcripts.
--------------------------------------------------------------------------------------------- */
export class SarvamEars extends EventEmitter {
  constructor({ apiKey, language = "hi-IN", model = "saaras:v3-realtime", endpointing = "manual", streamType = "fast", silenceMs = 500, log = () => {} }) {
    super();
    this.apiKey = apiKey; this.language = language; this.model = model;
    this.endpointing = endpointing === "vad" ? "vad" : "manual";
    this.streamType = streamType; this.silenceMs = silenceMs;
    this.log = log; this.ws = null; this.ready = false; this.closed = false;
    this.partial = "";                 // the best guess so far, used if we fire before the final lands
    this.bytesSent = 0;                // what we streamed — the meter Sarvam's bill is priced on
    this.billedSec = null;             // their number, from session.end, when it arrives in time
    this.pre = [];                     // frames that arrived before the socket opened: the customer's first words
    this.lastSentAt = 0; this.pinger = null;
  }
  connect() {
    const q = { model: this.model, language_code: this.language, stream_type: this.streamType, endpointing: this.endpointing };
    if (this.endpointing === "vad") { q.silence_duration_ms = String(this.silenceMs); q.min_speech_duration_ms = "250"; }
    const ws = new WebSocket("wss://api.sarvam.ai/speech-to-text-realtime/ws?" + new URLSearchParams(q), { headers: { "api-subscription-key": this.apiKey } });
    this.ws = ws;
    ws.onopen = () => {
      this.ready = true;
      // the socket takes ~300ms to open and the line does not wait: replay what arrived meanwhile
      for (const f of this.pre.splice(0)) this.send(f);
      /* Under speech-only streaming nothing crosses the wire while she talks or the line is quiet,
         and Sarvam closes an idle socket (code 1008) — a ping every 8s keeps it open for free.
         Measured 15 Sep 2026: a 25s gap on pings, then a new turn finalised in 205ms. */
      this.pinger = setInterval(() => { if (!this.closed && Date.now() - this.lastSentAt > 7000) this._send({ event: "ping" }); }, 8000);
      this.emit("ready");
    };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8")); } catch { return; }
      switch (m.event) {
        case "vad.speech_start": this.partial = ""; this.emit("speechStart"); break;
        case "transcript.partial": if (m.text) { this.partial = m.text; this.emit("partial", m.text); } break;
        case "vad.speech_end": this.emit("speechEnd", this.partial); break;
        case "transcript.final": this.partial = ""; this.emit("final", String(m.text || "")); break;   // an empty final still closes a turn we opened
        case "session.end": if (m.audio_duration_s != null) this.billedSec = Number(m.audio_duration_s); break;
        case "error": this.log("sarvam ears error: " + JSON.stringify(m).slice(0, 180)); this.emit("error", new Error(m.message || "sarvam error")); break;
        default: break;
      }
    };
    ws.onclose = (e) => { this.closed = true; this.emit("close", { code: e && e.code, reason: e && e.reason }); };
    ws.onerror = () => {};
  }
  _send(obj) {
    if (this.closed || !this.ws || this.ws.readyState !== 1) return false;
    try { this.ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }
  /** PCM16 mono 16k, straight through — silence included, or the turn never ends. */
  send(pcm16) {
    if (this.closed) return;
    if (!this.ready) { if (this.pre.length < 100) this.pre.push(pcm16); return; }   // ≤2s held; older frames were room tone anyway
    if (this._send({ event: "audio_input", audio: pcm16.toString("base64") })) { this.bytesSent += pcm16.length; this.lastSentAt = Date.now(); }
  }
  /** Manual endpointing: the local detector says the customer started / stopped. No-ops under server VAD. */
  speechStart() { if (this.endpointing === "manual") this._send({ event: "speech_start" }); }
  speechEnd() { if (this.endpointing === "manual") this._send({ event: "speech_end" }); }
  /** seconds of audio streamed so far — what the ears leg costs, at ₹30/hour */
  get secondsSent() { return this.bytesSent / 32000; }
  close() { this.closed = true; if (this.pinger) { clearInterval(this.pinger); this.pinger = null; } try { this.ws && this.ws.close(); } catch {} }
}

/** EARS, the cheap version. Deepgram streams for a fraction of a model's audio rate; one shot here
    keeps the turn loop identical. Unverified until a key exists — see CASCADE_KEYS in server.js. */
async function sttDeepgram({ apiKey, pcm, signal, model = "nova-2" }) {
  const r = await fetch("https://api.deepgram.com/v1/listen?model=" + encodeURIComponent(model) + "&language=hi&punctuate=true&encoding=linear16&sample_rate=16000", {
    method: "POST", headers: { Authorization: "Token " + apiKey, "Content-Type": "audio/raw" }, body: pcm, signal,
  });
  const j = await r.json();
  if (!r.ok) throw new Error("stt(deepgram): " + (j.err_msg || j.error || r.status));
  const alt = (((j.results || {}).channels || [])[0] || {}).alternatives || [];
  return { text: String((alt[0] || {}).transcript || "").trim(), usage: null };
}

/* MOUTH. Text in, PCM16 out at whatever rate the vendor speaks; VoiceSession resamples.

   ⚠️ STREAMED, ONE CHUNK AT A TIME, AND IT IS NOT AN OPTIMISATION — it is the difference between
   dialable and not. Asking for the whole clip and waiting measured 8.0 SECONDS of dead air for 7.9s
   of speech on the first end-to-end run of this file; the streaming endpoint hands back the first
   chunk in 1.15-1.6s and the rest arrives while the pacer is already playing it. VoiceSession
   queues chunks and paces them into 40ms frames, so partial audio is exactly what it wants.
   `onChunk` is called as each arrives; the return value is only for callers that want the whole
   clip (and for the token count, which comes last). */
async function ttsGemini({ apiKey, model, voice, text, signal, onChunk }) {
  const r = await fetch(GL + "models/" + encodeURIComponent(model) + ":streamGenerateContent?alt=sse&key=" + encodeURIComponent(apiKey), {
    method: "POST", headers: { "Content-Type": "application/json" }, signal,
    body: JSON.stringify({
      contents: [{ parts: [{ text: "Say this naturally, like a friendly young Indian woman on a phone call, nothing else: " + text }] }],
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
    }),
  });
  if (!r.ok || !r.body) throw new Error("tts: HTTP " + r.status + " " + (await r.text().catch(() => "")).slice(0, 160));
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "", rate = 24000, usage = null;
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    /* SSE frames are "data: {...}" ended by a blank line — and Google sends CRLF, not LF, so
       splitting on "\n\n" finds nothing and the whole stream reads as silence. Accept either.
       Anything partial stays in buf for the next read. */
    for (;;) {
      const m = /\r?\n\r?\n/.exec(buf);
      if (!m) break;
      const line = buf.slice(0, m.index).trim(); buf = buf.slice(m.index + m[0].length);
      if (!line.startsWith("data:")) continue;
      let j; try { j = JSON.parse(line.slice(5).trim()); } catch { continue; }
      if (j.error) throw new Error("tts: " + j.error.message);
      if (j.usageMetadata) usage = j.usageMetadata;
      for (const p of ((((j.candidates || [])[0] || {}).content || {}).parts) || []) {
        if (!p.inlineData || !p.inlineData.data) continue;
        const m = /rate=(\d+)/.exec(p.inlineData.mimeType || ""); if (m) rate = Number(m[1]);
        const pcm = Buffer.from(p.inlineData.data, "base64");
        chunks.push(pcm);
        if (onChunk) onChunk(pcm, rate);
      }
    }
  }
  if (!chunks.length) throw new Error("tts: no audio in response");
  return { pcm: Buffer.concat(chunks), rate, usage, streamed: !!onChunk };
}

/* ---------------------------------------------------------------------------------------------
   MOUTH, THE REAL ONE — Sarvam's bulbul:v3, which has a speaker actually called "priya".

   ⚠️ SAY THE FIRST CLAUSE FIRST. Bulbul is a REST endpoint with no streaming, so the whole clip
   arrives at once and time-to-audio is a function of how much you asked it to say. Measured on the
   key, 14 Sep 2026:

       "Ji haan."                                                     458ms
       "Ji haan, confirm kar diya."                                   737ms
       "Ji haan, aapka order confirm kar diya hai, kal dispatch..."  1,334ms

   So the naive call — hand it the whole reply — is a second and a third of dead air, over Bolna's
   500ms bar. Splitting the reply at the first clause and synthesising THAT first puts audio on the
   line in ~450ms; the rest is fetched while the pacer is already playing, and lands seamlessly
   because VoiceSession queues chunks. This is the same trick that makes the Gemini leg bearable,
   done at the sentence level instead of the byte level because this vendor gives us no stream. */
/* Bulbul time-to-audio is linear in the text you hand it. Measured on the key: 8 chars -> 458ms,
   26 -> 737ms, 65 -> 1,334ms, which fits ~15ms per character on a ~335ms floor. That floor is the
   round trip and cannot be argued with; everything above it is length. So the opening chunk is kept
   SHORT — a punctuation break inside the first 34 characters if there is one, otherwise a word
   boundary near 26 — and the rest follows while the pacer is already playing.
   ⚠️ A word-boundary split is the compromise: the two halves are synthesised independently, so
   their prosody is not guaranteed to meet perfectly in the middle. Punctuation is tried first for
   exactly that reason, and the fallback only fires when the tail is long enough to be worth it. */
function firstClause(text) {
  const s = String(text || "").trim();
  if (s.length <= 34) return [s, ""];
  /* From 6, not 10 — "Ji haan," is eight characters and a perfect opening chunk, and starting the
     search later walked straight past its comma into a word-boundary split that read "Ji haan,
     aapka order confirm" / "kar diya hai". An em dash counts: she uses it where she would pause. */
  const punct = /[,;।?!.—]\s?/.exec(s.slice(6, 40));
  if (punct) { const cut = 6 + punct.index + 1; if (cut >= 6 && cut < s.length - 8) return [s.slice(0, cut).trim(), s.slice(cut).trim()]; }
  const sp = s.lastIndexOf(" ", 30);
  if (sp >= 14 && s.length - sp >= 12) return [s.slice(0, sp).trim(), s.slice(sp).trim()];
  return [s, ""];
}
export async function ttsSarvam({ apiKey, text, signal, speaker = "priya", model = "bulbul:v3", language = "hi-IN", rate = 16000, temperature, pace }) {
  const r = await fetch("https://api.sarvam.ai/text-to-speech", {
    method: "POST", signal,
    headers: { "api-subscription-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ inputs: [text], target_language_code: language, speaker, model, speech_sample_rate: rate,
      ...(temperature != null ? { temperature } : {}), ...(pace != null ? { pace } : {}) }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error("tts(sarvam): " + ((j.error && j.error.message) || "HTTP " + r.status));
  const b64 = (j.audios || [])[0];
  if (!b64) throw new Error("tts(sarvam): no audio in response");
  return { pcm: pcmOf(Buffer.from(b64, "base64")), rate };
}

/* ---------------------------------------------------------------------------------------------
   MOUTH, STREAMED — Sarvam's /text-to-speech/stream, the same bulbul:v3 voice over a chunked HTTP
   response instead of one JSON blob.

   The one-shot endpoint above returns the whole clip at once, so its time-to-audio is a function of
   how much you asked it to say (458ms for 8 characters, 2,366ms for a full sentence — measured).
   The stream returns the first ~400ms of audio in 341-475ms REGARDLESS OF LENGTH and the rest while
   the pacer is already playing, so a whole sentence can be requested as a unit: no more splitting a
   reply into clauses synthesised separately, which is where a cascade gets its seams. Measured on
   the key, 14 Sep 2026, first byte: 475 / 415 / 341 / 358ms for 16 to 150 characters; an idle
   connection does not go cold between turns (367-522ms after 0, 6, 12 and 30s idle).

   ⚠️ CHUNKS ARE NOT SAMPLE-ALIGNED. linear16 is two bytes a sample and the vendor cuts the stream
   wherever it likes (two odd-length chunks in five requests on the test key); an odd byte handed to
   the pacer shifts every later sample by one byte and the rest of the sentence is white noise.
   The trailing byte is carried into the next chunk.
--------------------------------------------------------------------------------------------- */
async function ttsSarvamStream({ apiKey, text, signal, speaker = "priya", model = "bulbul:v3", language = "hi-IN", rate = 16000, temperature, pace, onChunk }) {
  const r = await fetch("https://api.sarvam.ai/text-to-speech/stream", {
    method: "POST", signal,
    headers: { "api-subscription-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ text, language_code: language, speaker, model, output_audio_codec: "linear16", speech_sample_rate: rate,
      ...(temperature != null ? { temperature } : {}), ...(pace != null ? { pace } : {}) }),
  });
  if (!r.ok || !r.body) throw new Error("tts(sarvam stream): HTTP " + r.status + " " + (await r.text().catch(() => "")).slice(0, 120));
  const reader = r.body.getReader();
  const chunks = []; let carry = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    let buf = Buffer.from(value);                                   // a copy: the reader may reuse its memory
    if (carry) { buf = Buffer.concat([carry, buf]); carry = null; }
    if (buf.length & 1) { carry = buf.subarray(buf.length - 1); buf = buf.subarray(0, buf.length - 1); }
    if (!buf.length) continue;
    chunks.push(buf);
    if (onChunk) onChunk(buf, rate);
  }
  if (!chunks.length) throw new Error("tts(sarvam stream): no audio in response");
  return { pcm: Buffer.concat(chunks), rate };
}

/* ---------------------------------------------------------------------------------------------
   THE PHRASE CACHE — the single biggest saving in this file, and it is not a model trick.

   139 answered calls, 8-14 Sep 2026: she speaks 280 characters a call on average, and 149 of them
   — 53% — are the greeting, which is the same sentence on every call in a mode except for the
   customer's first name. At ₹30 per 10K characters that greeting is ₹0.45 of a call whose whole
   budget is ₹1. Synthesised once and replayed, it costs nothing and plays in 0ms; the name is the
   only clause that still goes to the vendor (~16 characters, ₹0.05, one round trip that overlaps the
   greeting hold anyway). Sentences she repeats across calls — "Cash on Delivery hai.", the closing
   lines, "Ji haan." — hit the same way.

   Keyed on speaker + language + exact text, LRU by bytes. In-process only: a Cloud Run restart
   starts cold and the first call of each phrase pays the vendor once. Never caches a clip whose
   stream was cut short — that would replay half a sentence for the rest of the process's life.
--------------------------------------------------------------------------------------------- */
export class PhraseCache {
  constructor(maxBytes = 8 * 1024 * 1024) { this.max = maxBytes; this.bytes = 0; this.m = new Map(); this.hits = 0; this.misses = 0; }
  get(key) {
    const v = this.m.get(key);
    if (!v) { this.misses++; return null; }
    this.m.delete(key); this.m.set(key, v);            // most recently used goes to the back
    this.hits++; return v;
  }
  set(key, v) {
    if (!v || !v.pcm || !v.pcm.length || v.pcm.length > this.max / 4) return;
    const old = this.m.get(key); if (old) { this.bytes -= old.pcm.length; this.m.delete(key); }
    this.m.set(key, v); this.bytes += v.pcm.length;
    for (const [k, o] of this.m) { if (this.bytes <= this.max) break; this.m.delete(k); this.bytes -= o.pcm.length; }
  }
  get size() { return this.m.size; }
}
export const phraseCache = new PhraseCache();

/* Cut the complete sentences off the front of a growing text and hand back the rest. Terminators
   are . ! ? and the danda, followed by whitespace or the end of what we have — so "2.5 gram" and
   "1.299" never split. While the model is still streaming (`final` false) a "." at the very end that
   follows a digit is held back: it may be "2." with the "5" still on the wire. */
export function takeSentences(text, final) {
  const out = []; let rest = String(text || "");
  for (;;) {
    const m = /[.!?।]+["'”’)]?(?=\s|$)/.exec(rest);
    if (!m) break;
    const end = m.index + m[0].length;
    if (!final && end >= rest.length && m[0][0] === "." && /\d/.test(rest[m.index - 1] || "")) break;
    const s = rest.slice(0, end).trim();
    rest = rest.slice(end).replace(/^\s+/, "");
    if (/[\p{L}\p{N}]/u.test(s)) out.push(s); else if (out.length) out[out.length - 1] += s;   // a stray "..." joins the sentence before it
  }
  return [out, rest];
}

/* ---------------------------------------------------------------------------------------------
   THE ORDERED MOUTH. Sentences leave the brain faster than the voice can say them, and each is its
   own request to the vendor, so two things have to hold at once: every request STARTS the moment
   its text exists — the ~400ms round trip overlaps the previous sentence's playback instead of
   following it — and the audio still comes out in the order it was written. A queue of pieces,
   each fetching on its own, drained strictly in sequence.

   `firstAt` is the moment the first byte of the turn reached the line and `requestedAt` the moment
   the first request left: their difference is the "synthesiser to first audio" number Bolna gate
   at 500ms. Anything already superseded by a barge-in is dropped at the drain, not at the vendor.
--------------------------------------------------------------------------------------------- */
class Speaker {
  constructor(brain, signal) { this.brain = brain; this.signal = signal; this.drain = Promise.resolve(); this.firstAt = 0; this.requestedAt = 0; this.pieces = 0; }
  dead() { return this.brain.closed || (this.signal && this.signal.aborted); }
  say(text) {
    const s = String(text || "").trim();
    if (!s || this.dead()) return this.drain;
    this.pieces++;
    if (!this.requestedAt) this.requestedAt = Date.now();
    const piece = { chunks: [], rate: 16000, done: false, wake: null, err: null };
    const wake = () => { const w = piece.wake; piece.wake = null; if (w) w(); };
    this.brain._synth(s, this.signal, (pcm, rate) => { piece.chunks.push(pcm); piece.rate = rate; wake(); })
      .catch((e) => { piece.err = e; })
      .finally(() => { piece.done = true; wake(); });
    this.drain = this.drain.then(async () => {
      for (;;) {
        if (this.dead()) return;
        while (piece.chunks.length) {
          const c = piece.chunks.shift();
          if (this.dead()) return;
          if (!this.firstAt) this.firstAt = Date.now();
          this.brain.speaking = true;
          this.brain.emit("audio", c, piece.rate);
        }
        if (piece.done) { if (piece.err) this.brain.log("cascade mouth: " + String(piece.err && piece.err.message).slice(0, 160)); return; }
        await new Promise((r) => { piece.wake = r; });
      }
    });
    return this.drain;
  }
  done() { return this.drain; }
}

/** MOUTH, the other cheap version. Fish speaks Hindi and can hold one cloned "Priya" voice.
    ⚠️ UNVERIFIED — written from Fish Audio's documented /v1/tts contract and never run, because no
    key exists yet. Sarvam above IS verified and is the default once its key is set. */
async function ttsFish({ apiKey, endpoint, voiceId, text, signal, rate = 24000 }) {
  const r = await fetch(endpoint || "https://api.fish.audio/v1/tts", {
    method: "POST", signal,
    headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ text, reference_id: voiceId || undefined, format: "wav", sample_rate: rate, latency: "balanced" }),
  });
  if (!r.ok) throw new Error("tts(fish): HTTP " + r.status + " " + (await r.text()).slice(0, 160));
  const buf = Buffer.from(await r.arrayBuffer());
  return { pcm: pcmOf(buf), rate, usage: null };
}

/* ---------------------------------------------------------------------------------------------
   MOUTH, THE CHEAP ONE — Google Cloud Text-to-Speech, on the same paid project as the brain.

   Measured 15 Sep 2026 on the same 173-character reply: hi-IN-Neural2-A returns the WHOLE clip in
   634ms (a 118-character sentence in 497ms) with a pitch spread of 46Hz — twice Sarvam's priya —
   and it costs $16 per 1M characters after 1M free a month. hi-IN-Standard-A / Wavenet-A (the two
   are byte-identical) cost $4 per 1M after 4M free a month, which at ~112K characters a day is the
   whole month inside the free tier. Sarvam's ₹30/10K is $36/1M — dearer than every Google tier.
   Chirp3-HD is the best of the lot to listen to but takes ~2s a sentence over REST; its streaming
   path is gRPC-only and not built here.

   No streaming on this endpoint: a sentence arrives whole, ~500-700ms after the request. The
   Speaker queue already requests sentence N+1 while N plays, so only the first sentence of a turn
   pays that; against Sarvam's ~400ms first byte it is 100-300ms later to start and finishes the
   sentence sooner. The key is a Cloud API key restricted to texttospeech.googleapis.com — the AI
   Studio key is restricted to Gemini and is refused here ("blocked"). */
export async function ttsGoogle({ apiKey, text, signal, voice = "hi-IN-Neural2-A", language = "hi-IN", rate = 16000, speakingRate }) {
  const r = await fetch("https://texttospeech.googleapis.com/v1/text:synthesize?key=" + encodeURIComponent(apiKey), {
    method: "POST", signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ input: { text }, voice: { languageCode: language, name: voice },
      audioConfig: { audioEncoding: "LINEAR16", sampleRateHertz: rate, ...(speakingRate ? { speakingRate } : {}) } }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error("tts(google): " + ((j.error && j.error.message) || "HTTP " + r.status).slice(0, 160));
  if (!j.audioContent) throw new Error("tts(google): no audio in response");
  return { pcm: pcmOf(Buffer.from(j.audioContent, "base64")), rate };
}

/* ---------------------------------------------------------------------------------------------
   MOUTH, THE CHEAP ONE, STREAMED — Chirp3-HD over gRPC, spoken by node:http2 with the protobuf
   written by hand.

   Chirp3-HD is the voice the owner picked blind from eleven clips (15 Sep 2026: "g07 sounds the
   best") — and it is the same "Leda" persona Gemini Live speaks with today, so a customer moved
   between the two agents hears one woman. Over REST it takes ~1.1s for an 80-character sentence
   and 2.1s for a long one, which is too slow for a call; Google streams it only over gRPC, and
   this codebase carries no dependencies. So this is gRPC in ~60 lines: HTTP/2 POST to the
   StreamingSynthesize method, `application/grpc`, each message a 1-byte flag + 4-byte big-endian
   length + protobuf; one request stream per sentence on a shared, warm HTTP/2 session. Measured
   from this Mac, cold session included: FIRST AUDIO 302ms AFTER THE TEXT WAS SENT, 36 chunks for
   three sentences, grpc-status 0. The REST call above stays as the fallback and records the
   fillers.

   The protobuf is the v1beta1 shape, field numbers checked against the spike:
     StreamingSynthesizeRequest { streaming_config = 1 | input = 2 }
     StreamingSynthesizeConfig  { voice = 1 (VoiceSelectionParams { language_code = 1, name = 2 }),
                                  streaming_audio_config = 4 (StreamingAudioConfig { audio_encoding = 1 (PCM = 7), sample_rate_hertz = 2 }) }
     StreamingSynthesisInput    { text = 1 }
     StreamingSynthesizeResponse{ audio_content = 1 }
--------------------------------------------------------------------------------------------- */
const pbVarint = (n) => { const out = []; while (n > 127) { out.push((n & 127) | 128); n >>>= 7; } out.push(n); return Buffer.from(out); };
const pbLD = (num, buf) => Buffer.concat([pbVarint((num << 3) | 2), pbVarint(buf.length), buf]);
const pbVar = (num, n) => Buffer.concat([pbVarint(num << 3), pbVarint(n)]);
const pbStr = (num, str) => pbLD(num, Buffer.from(str, "utf8"));
const grpcFrame = (msg) => { const h = Buffer.alloc(5); h[0] = 0; h.writeUInt32BE(msg.length, 1); return Buffer.concat([h, msg]); };
/** the bytes of `audio_content` (field 1) out of a StreamingSynthesizeResponse, or null */
export function pbAudioContent(buf) {
  let i = 0, audio = null;
  while (i < buf.length) {
    let key = 0, shift = 0;
    for (;;) { const b = buf[i++]; key |= (b & 127) << shift; if (b < 128) break; shift += 7; }
    const num = key >>> 3, wt = key & 7;
    if (wt === 2) { let len = 0; shift = 0; for (;;) { const b = buf[i++]; len |= (b & 127) << shift; if (b < 128) break; shift += 7; } const v = buf.subarray(i, i + len); i += len; if (num === 1) audio = v; }
    else if (wt === 0) { for (;;) { const b = buf[i++]; if (b < 128) break; } }
    else if (wt === 5) i += 4; else if (wt === 1) i += 8; else break;
  }
  return audio;
}
export function pbStreamingRequests({ voice, language, rate, text }) {
  const config = Buffer.concat([pbLD(1, Buffer.concat([pbStr(1, language), pbStr(2, voice)])), pbLD(4, Buffer.concat([pbVar(1, 7), pbVar(2, rate)]))]);
  return [pbLD(1, config), pbLD(2, pbStr(1, text))];
}
/* One HTTP/2 session for the process, reopened when Google closes it. A request stream per
   sentence multiplexes on it, so the TLS handshake is paid once, not per sentence. */
let _h2 = null;
function googleH2() {
  if (_h2 && !_h2.closed && !_h2.destroyed) return _h2;
  const s = http2.connect("https://texttospeech.googleapis.com");
  s.on("error", () => { if (_h2 === s) _h2 = null; });
  s.on("close", () => { if (_h2 === s) _h2 = null; });
  _h2 = s;
  return s;
}
export function ttsGoogleStream({ apiKey, text, signal, voice = "hi-IN-Chirp3-HD-Leda", language, rate = 16000, onChunk }) {
  return new Promise((resolve, reject) => {
    let req;
    try { req = googleH2().request({ ":method": "POST", ":path": "/google.cloud.texttospeech.v1beta1.TextToSpeech/StreamingSynthesize", "content-type": "application/grpc", te: "trailers", "x-goog-api-key": apiKey, "grpc-timeout": "30S" }); }
    catch (e) { return reject(new Error("tts(google stream): " + e.message)); }
    const chunks = []; let pending = Buffer.alloc(0), carry = null, done = false, status = null;
    const finish = (err) => { if (done) return; done = true; if (err) reject(err); else if (!chunks.length) reject(new Error("tts(google stream): no audio" + (status ? " (grpc " + status + ")" : ""))); else resolve({ pcm: Buffer.concat(chunks), rate }); };
    const onAbort = () => { try { req.close(); } catch {} finish(signal && signal.reason instanceof Error ? signal.reason : new Error("aborted")); };
    if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener("abort", onAbort, { once: true }); }
    req.on("response", (h) => { if (String(h[":status"]) !== "200" || (h["grpc-status"] && h["grpc-status"] !== "0")) status = (h["grpc-status"] || h[":status"]) + " " + (h["grpc-message"] || ""); });
    req.on("data", (d) => {
      pending = Buffer.concat([pending, d]);
      while (pending.length >= 5) {
        const len = pending.readUInt32BE(1);
        if (pending.length < 5 + len) break;
        const audio = pbAudioContent(pending.subarray(5, 5 + len)); pending = pending.subarray(5 + len);
        if (!audio || !audio.length) continue;
        let buf = Buffer.from(audio);                                              // PCM = raw little-endian 16-bit; carry a stray byte like the Sarvam stream does
        if (carry) { buf = Buffer.concat([carry, buf]); carry = null; }
        if (buf.length & 1) { carry = buf.subarray(buf.length - 1); buf = buf.subarray(0, buf.length - 1); }
        if (!buf.length) continue;
        chunks.push(buf); if (onChunk) onChunk(buf, rate);
      }
    });
    req.on("trailers", (t) => { if (t["grpc-status"] && t["grpc-status"] !== "0") status = t["grpc-status"] + " " + (t["grpc-message"] || ""); });
    req.on("end", () => { if (signal) signal.removeEventListener("abort", onAbort); finish(status && !chunks.length ? new Error("tts(google stream): grpc " + status.slice(0, 160)) : null); });
    req.on("error", (e) => { if (signal) signal.removeEventListener("abort", onAbort); finish(new Error("tts(google stream): " + e.message)); });
    const lang = language || voice.slice(0, 5);
    for (const m of pbStreamingRequests({ voice, language: lang, rate, text })) req.write(grpcFrame(m));
    req.end();
  });
}

/* ═════════════════════════ THE BRAIN ═════════════════════════ */
export class CascadeBrain extends EventEmitter {
  constructor({ apiKey, systemInstruction, tools, vad, voice, cfg, log }) {
    super();
    this.apiKey = apiKey;
    this.systemInstruction = systemInstruction || "";
    this.tools = tools || [];
    this.voice = voice || "Leda";
    this.log = log || (() => {});
    const C = cfg || {};
    this.cfg = {
      llmModel: C.llmModel || "gemini-3.1-flash-lite",
      sttProvider: C.sttProvider || "gemini",
      sttModel: C.sttModel || "gemini-3.1-flash-lite",
      sttKey: C.sttKey || "",
      ttsProvider: C.ttsProvider || "gemini",              // gemini | fish | sarvam | google
      ttsModel: C.ttsModel || "gemini-3.1-flash-tts-preview",
      ttsKey: C.ttsKey || "",
      ttsEndpoint: C.ttsEndpoint || "",
      ttsVoiceId: C.ttsVoiceId || "",
      sarvamKey: C.sarvamKey || "",                        // one key for BOTH ears and mouth
      sarvamSpeaker: C.sarvamSpeaker || "priya",           // bulbul:v3 ships a speaker of that name
      sarvamLang: C.sarvamLang || "hi-IN",
      /* HOW SHE SAYS IT. bulbul's `temperature` is expressiveness (0.01-1.0, vendor default 0.6) and
         `pace` speed (0.5-2.0). Measured on the same 173-character reply with a pitch tracker: priya
         at 0.6 moves 19Hz (std) — flat; at 0.9, 26Hz. The speaker matters more than either knob:
         ritu / simran / pooja move 43-46Hz on identical text. All three are Settings, not code. */
      sarvamTemperature: C.sarvamTemperature != null && Number.isFinite(Number(C.sarvamTemperature)) ? Number(C.sarvamTemperature) : 0.9,
      sarvamPace: C.sarvamPace != null && Number.isFinite(Number(C.sarvamPace)) ? Number(C.sarvamPace) : 1.0,
      earsMode: C.earsMode === "vad" ? "vad" : "manual",   // who decides the turn boundary: our detector (manual) or Sarvam's (vad)
      earsStream: C.earsStream === "all" ? "all" : "speech", // manual mode: stream only the customer's speech (billed seconds), or everything
      earsSilenceMs: Number(C.earsSilenceMs) || 0,         // 0 = the same silence the Live VAD uses (vad.silenceMs)
      ttsStream: C.ttsStream !== false,                    // /text-to-speech/stream; false = the one-shot endpoint, clause-split
      cacheName: C.cacheName || "",        // a cachedContents/... holding the STATIC prompt + tools, or a function returning it (it is still being created when the brain connects)
      callFacts: C.callFacts || "",        // the per-call half of the prompt, sent as the first user turn when the cache is in use
      maxHistory: Number(C.maxHistory) || 16,
      /* THE MOUTH IS THE BILL. On the real calls she spoke ~200 characters a turn whatever the prompt
         asked for, and at per-character pricing that was 79% of the cost. So the cap is mechanical:
         once a turn has spoken maxSpeakChars, the rest of the reply is dropped before it reaches the
         mouth — except a closing question, which is kept so she still hands the turn back. Her own
         history records what she actually said, so the next turn does not assume she said more.
         0 disables. */
      maxSpeakChars: C.maxSpeakChars == null ? 160 : Number(C.maxSpeakChars) || 0,
    };
    const silence = this.cfg.earsSilenceMs || (vad && vad.silenceMs) || 420;
    /* A longer pre-roll than Live's 80ms: under speech-only streaming the vendor hears NOTHING before
       our detector opens the turn, so the frames before the first loud one are the only place the
       opening consonant can come from. 240ms is still a rounding error on the bill. */
    this.vad = new Vad({ silenceMs: silence, prefixMs: (vad && vad.prefixMs) ? Math.max(vad.prefixMs, 240) : 240 });
    this.vadSilenceMs = silence;
    this.ears = null;                      // set in connect() when Sarvam is listening
    this.lastLoudAt = 0;                   // the customer's last loud frame — every customer-facing latency is measured from here
    this.endpointSentAt = 0;               // when we (or Sarvam) declared the turn over
    this.finalQueue = [];                  // manual endpointing: one entry per speech_end we sent, so a blip's final can be dropped
    this.utterSamples = 0;                 // length of the turn being spoken, for the blip rule
    this.ready = false;
    this.closed = false;
    this.langPin = "n/a";                  // the Live language pin has no equivalent here; the STT prompt carries it
    this.history = [];                     // [{role:"user"|"model", parts:[...]}] — the conversation as the LLM sees it
    this.utter = [];                       // frames of the turn being spoken right now (local-STT path)
    this.busy = false;                     // a turn is in flight (STT -> LLM -> TTS), or the greeting is playing
    this.abort = null;                     // aborts that turn when the customer talks over us
    this.speaking = false;                 // we have emitted audio that has not been superseded
    this.pendingTool = null;               // resolve() of the sendToolResponse we are waiting for
    this.usage = { turns: 0, promptText: 0, promptAudio: 0, promptTotal: 0, cachedText: 0, outAudio: 0, outText: 0, outTotal: 0, total: 0 };
    /* WHAT THE VENDORS WILL BILL, counted as it happens. Sarvam returns no usage in its responses,
       so the ears are metered in seconds streamed and the mouth in characters requested; the
       characters the phrase cache answered are counted apart because they cost nothing. The LLM's
       tokens land in `usage` above via _bill. server.js prices all of it in voiceCostAnnotate. */
    this.meter = { sttSec: 0, ttsChars: 0, ttsCachedChars: 0, ttsReqs: 0, llmCalls: 0, ttsProvider: this.cfg.ttsProvider, ttsVoice: this.cfg.ttsProvider === "google" ? (this.cfg.ttsVoiceId || "hi-IN-Chirp3-HD-Leda") : this.cfg.sarvamSpeaker };
    /* PER-LEG LATENCY, MEASURED THE WAY THE PEOPLE WHO DO THIS FOR A LIVING MEASURE IT.
       Bolna publish 500-800ms end to end and their docs name the thresholds that keep them there:
       transcriber over 100ms per sequence is "high", LLM time-to-first-token over 1000ms is "high",
       synthesiser over 500ms to first audio is "high". Those are the gates this pilot has to pass,
       so they are recorded per turn rather than guessed at afterwards. Two more that the vendors
       never quote but the customer hears: endpointMs, the silence we wait before calling the turn
       over, and firstAudioMs — last word to first sound, the whole gap, the only one that matters. */
    this.stats = { turns: 0, sttMs: [], endpointMs: [], llmMs: [], llmTotalMs: [], ttsFirstMs: [], firstAudioMs: [], meter: this.meter };
  }

  connect() {
    /* Open the ears BEFORE announcing ready: the socket takes a moment and the first frames of a
       call would otherwise be dropped on the floor (SarvamEars holds them until it opens). */
    if (this.cfg.sttProvider === "sarvam" && this.cfg.sarvamKey) {
      const ears = new SarvamEars({ apiKey: this.cfg.sarvamKey, language: this.cfg.sarvamLang, endpointing: this.cfg.earsMode,
        silenceMs: this.vadSilenceMs, log: this.log });
      this.ears = ears;
      if (this.cfg.earsMode === "vad") {
        /* SERVER VAD: Sarvam decides, so barge-in and the end of the turn both come from its events —
           one opinion about who is talking instead of two that can disagree. */
        ears.on("speechStart", () => { if (this.speaking || this.busy) { this.emit("interrupted"); this._abortTurn("customer spoke"); } });
        ears.on("speechEnd", () => { this.endpointSentAt = Date.now(); });
      }
      ears.on("final", (text) => this._onFinal(String(text || "").trim()));
      ears.on("error", (e) => this.log("cascade ears: " + e.message));
      ears.on("close", (i) => this.log("cascade ears closed " + JSON.stringify(i || {})));
      try { ears.connect(); } catch (e) { this.log("cascade: ears failed to connect (" + e.message + ") — falling back to local STT"); this.ears = null; }
    }
    setImmediate(() => { if (this.closed) return; this.ready = true; this.emit("ready"); });
  }

  /* THE OPENING LINE. Live is given a turn and improvises; here the line is already written, so it
     goes straight to the mouth and skips the brain entirely — one hop instead of three. The text is
     the instruction we hand Live, so the literal sentence is lifted out of it.
     WHOLE SENTENCES, NEVER CLAUSES. The first version cut the opening at its comma — "Namaste Ravi
     ji," | "main Priya, Nutriherbs se." — so that only the name went to the vendor and the rest came
     from the phrase cache. On the first real test call (15 Sep 2026) that seam was the first thing
     the customer heard, and the customer asked twice whether she was a robot. A sentence is the unit
     of prosody the vendor can shape, so it is the unit here; the streaming mouth puts the first
     audio on the line ~400ms after the request whatever its length, and sentences 2..n (identical on
     every call in a mode) still replay from the cache. The name sentence costs ~45 characters,
     ₹0.13, and hits the cache whenever a first name repeats. */
  async kickoff(text) {
    const say = CascadeBrain.lineFrom(text);
    this.history.push({ role: "model", parts: [{ text: say }] });
    const ac = new AbortController(); this.abort = ac; this.busy = true;
    const sp = new Speaker(this, ac.signal);
    try {
      const [sentences, rest] = takeSentences(say, true);
      const all = rest ? [...sentences, rest] : sentences;
      for (const s of all) sp.say(s);
      await sp.done();
    } finally { if (this.abort === ac) { this.abort = null; this.busy = false; } }
  }
  /** voiceKickoff() writes an instruction wrapped around the sentence: pull the quoted line out. */
  static lineFrom(text) {
    const s = String(text || "");
    const q = s.match(/['"“”‘’]([^'"“”‘’]{12,400})['"“”‘’]/);
    return (q ? q[1] : s).trim();
  }

  /* Audio from the line, already PCM16 mono 16k (VoiceSession resamples before it gets here). */
  sendAudio(pcm16) {
    if (!this.ready || this.closed) return;
    const now = Date.now();
    if (this.ears) {
      /* Under server VAD Sarvam hears every frame — it needs the silence to know the customer stopped.
         Under manual endpointing the local detector decides, and only the customer's speech is sent
         (earsStream "speech"): the pre-roll, the turn, the trailing silence up to the threshold, then
         speech_end — nothing while she talks or the line is quiet. That is what Sarvam bills for. */
      if (this.cfg.earsMode !== "manual") { this.ears.send(pcm16); this.meter.sttSec = this.ears.secondsSent; return; }
      const all = this.cfg.earsStream === "all";
      const pcm = bufferToInt16(pcm16);
      const state = this.vad.push(pcm);
      if (state === "start" || (state === "speech" && this.vad.quiet === 0)) this.lastLoudAt = now;
      if (state === "start") {
        /* BARGE-IN. VoiceSession owns the interrupt guard (a cough in the first 400ms of her sentence
           does not kill it), so all this has to do is say the customer started — and drop whatever
           turn is in flight, because its answer is now about to be out of date. */
        if (this.speaking || this.busy) { this.emit("interrupted"); this._abortTurn("customer spoke"); }
        this.utterSamples = pcm.length;
        this.ears.speechStart();
        if (!all) for (const f of this.vad.takePre()) this.ears.send(Buffer.from(f.buffer, f.byteOffset, f.byteLength));   // the consonant that opened the turn
        this.ears.send(pcm16);
      } else if (state === "speech") {
        if (this.vad.quiet === 0) this.utterSamples += pcm.length;      // loud frames only — the trailing silence is not speech
        this.ears.send(pcm16);
      } else if (state === "end") {
        /* The turn is over: tell Sarvam, and remember whether this was a real sentence. Under ~250ms
           is a cough, a door, a "hmm" — Sarvam still has to be told the segment closed, so its final
           is awaited and then dropped rather than answered. */
        this.ears.send(pcm16);
        this.endpointSentAt = now;
        this.finalQueue.push({ drop: this.utterSamples < 16000 * 0.25, lastLoud: this.lastLoudAt, endpointSent: now });
        this.ears.speechEnd();
      } else if (all) {
        this.ears.send(pcm16);
      }
      this.meter.sttSec = this.ears.secondsSent;
      return;
    }
    const pcm = bufferToInt16(pcm16);
    const state = this.vad.push(pcm);
    if (state === "start" || (state === "speech" && this.vad.quiet === 0)) this.lastLoudAt = now;
    if (state === "start") {
      if (this.speaking || this.busy) { this.emit("interrupted"); this._abortTurn("customer spoke"); }
      this.utter = this.vad.takePre();
      this.utter.push(pcm);
      return;
    }
    if (state === "speech") { this.utter.push(pcm); return; }
    if (state === "end") {
      this.utter.push(pcm);
      const frames = this.utter; this.utter = [];
      const total = frames.reduce((n, f) => n + f.length, 0);
      // under ~250ms is a cough, a door, a "hmm" that the line noise rules would throw away anyway
      if (total < 16000 * 0.25) { this.log("cascade: ignored a " + Math.round(total / 16) + "ms blip"); return; }
      /* One copy into one typed array. The obvious spelling — frames.flatMap(f => Array.from(f)) —
         builds a JS array of boxed numbers first, which on a 20-second utterance is 320,000 of them
         before a single sample reaches the wire. */
      const joined = new Int16Array(total);
      let at = 0;
      for (const f of frames) { joined.set(f, at); at += f.length; }
      this._turn(Buffer.from(joined.buffer, joined.byteOffset, joined.byteLength), { lastLoud: this.lastLoudAt, endpointSent: now }).catch((e) => this.emit("error", e));
    }
  }

  /* A final from Sarvam. Under manual endpointing it answers a speech_end we sent, in order, so the
     queue says whether that segment was worth answering; under server VAD every final is a turn. */
  _onFinal(text) {
    let at = { lastLoud: this.lastLoudAt, endpointSent: this.endpointSentAt };
    if (this.cfg.earsMode === "manual") {
      const q = this.finalQueue.shift();
      if (q) { at = q; if (q.drop) { if (text) this.log("cascade: dropped a blip's transcript: " + text.slice(0, 40)); return; } }
    }
    if (!text) return;
    this._respond(text, at).catch((e) => this.emit("error", e));
  }

  _abortTurn(why) {
    if (this.abort) { try { this.abort.abort(new Error(why)); } catch {} }
    this.abort = null; this.busy = false; this.speaking = false;
    if (this.pendingTool) { const p = this.pendingTool; this.pendingTool = null; try { p({ ok: false, aborted: true }); } catch {} }
  }

  /* The local-STT path: we hold the audio, so we transcribe it ourselves first, then answer. */
  async _turn(pcm, at) {
    if (this.busy) return;
    this.busy = true;
    const ac = new AbortController(); this.abort = ac;
    const t0 = Date.now();
    let heard = "";
    try { heard = await this._hear(pcm, ac.signal); }
    catch (e) { if (!ac.signal.aborted && !/abort/i.test(String(e && e.message))) this.emit("error", e); return; }
    finally { if (this.abort === ac) { this.abort = null; this.busy = false; } }
    if (this.closed || ac.signal.aborted) return;
    if (!heard) { this.log("cascade: nothing transcribable in that turn"); return; }
    at = { ...(at || {}), endpointSent: t0, sttMs: Date.now() - t0 };
    await this._respond(heard, at);
  }

  /* ONE CUSTOMER UTTERANCE, ANSWERED. Think and speak, with every hop checking the abort token: a
     customer who talks over us must not be answered two seconds later by a reply to what they said
     before. `at` carries when they stopped and when the turn was declared over, so the numbers in
     stats are the customer's, not ours. */
  async _respond(heard, at) {
    if (this.busy || !heard) return;
    this.busy = true;
    const ac = new AbortController(); this.abort = ac;
    const live = () => !this.closed && this.abort === ac;
    const tHeard = Date.now();
    const sp = new Speaker(this, ac.signal);
    const t = { ttft: 0 };
    try {
      this.emit("transcript", { role: "customer", text: heard });
      this.history.push({ role: "user", parts: [{ text: heard }] });
      const said = await this._think(ac.signal, sp, t);
      const tThought = Date.now();
      await sp.done();
      if (!live() || said == null) return;
      const S = this.stats; S.turns += 1;
      const sttMs = at && at.sttMs != null ? at.sttMs : (at && at.endpointSent ? tHeard - at.endpointSent : 0);
      S.sttMs.push(sttMs);
      if (at && at.lastLoud && at.endpointSent && at.endpointSent >= at.lastLoud) S.endpointMs.push(at.endpointSent - at.lastLoud);
      S.llmMs.push(t.ttft || (tThought - tHeard));
      S.llmTotalMs.push(tThought - tHeard);
      if (sp.firstAt) {
        S.ttsFirstMs.push(sp.firstAt - sp.requestedAt);
        if (at && at.lastLoud) S.firstAudioMs.push(sp.firstAt - at.lastLoud);
      }
      this.log("cascade turn: stt " + sttMs + "ms" + (S.endpointMs.length ? " (+" + S.endpointMs[S.endpointMs.length - 1] + "ms silence)" : "")
        + ", llm first token " + (t.ttft || "—") + "ms, tts-to-first-audio " + (sp.firstAt ? sp.firstAt - sp.requestedAt : "—") + "ms"
        + (S.firstAudioMs.length && at && at.lastLoud ? " — last word to her voice " + (sp.firstAt - at.lastLoud) + "ms" : "")
        + "  (targets 100 / 1000 / 500)");
    } catch (e) {
      if (!ac.signal.aborted && !/abort/i.test(String(e && e.message))) this.emit("error", e);   // a barge-in aborts with our own reason, not an AbortError
    } finally {
      if (this.abort === ac) { this.abort = null; this.busy = false; }
    }
  }

  async _hear(pcm, signal) {
    const P = this.cfg;
    if (P.sttProvider === "deepgram" && P.sttKey) {
      const r = await sttDeepgram({ apiKey: P.sttKey, pcm, signal });
      return r.text;
    }
    const r = await sttGemini({ apiKey: this.apiKey, model: P.sttModel, pcm, signal });
    this._bill(r.usage);
    return r.text;
  }

  /* THE BRAIN, STREAMED. One streamGenerateContent per hop, carrying the conversation so far and the
     same tool declarations Live is given, so record_order_decision / save_address / find_address /
     end_call behave identically and every downstream guard (nameSaidEvidence, the said-no rules)
     still works.

     ⚠️ SENTENCES GO TO THE MOUTH AS THEY COMPLETE, NOT WHEN THE REPLY DOES. Waiting for the whole
     reply cost the difference between first token and last token on every turn (measured 200-400ms
     on flash-lite) and then the mouth's round trip on top; here the first sentence is already being
     synthesised while the second is still being written, and the Speaker keeps them in order.
     Prompt length does NOT move first-token time (3,649 tokens: 985-1,147ms; 1,254 tokens:
     1,237-1,459ms — noise), so the prompt is trimmed for rupees, never for milliseconds.

     `cachedContent` holds the STATIC half of the prompt plus the tools so they are not re-billed every
     turn (78% of the turn's tokens, measured); it needs a paid tier and costs a median +780ms to the
     first token — the owner chose the rupees. server.js decides (cascadeCache) and hands in a getter
     because the cache is still being created when the brain connects. */
  /* The conversation as the model sees it. With the cache in use the static prompt and the tools live
     server-side and the per-call facts open the conversation as a user turn — pinned, so a long call
     that slides past maxHistory never forgets whose order this is. */
  _contents(cacheName) {
    const h = this.history.slice(-this.cfg.maxHistory);
    if (!cacheName || !this.cfg.callFacts) return h;
    return [{ role: "user", parts: [{ text: "CALL CONTEXT — the facts of this call; where anything general in your instructions conflicts, these win:\n\n" + this.cfg.callFacts }] }, ...h];
  }
  async _think(signal, sp, t) {
    const P = this.cfg;
    const cacheName = typeof P.cacheName === "function" ? P.cacheName() : P.cacheName;
    const body = {
      contents: this._contents(cacheName),
      generationConfig: { thinkingConfig: { thinkingBudget: 0 }, temperature: 0.7, maxOutputTokens: 120 },   // ~400 Hinglish characters: room for two sentences and a question, not a speech
    };
    /* A cached request may not redeclare what the cache holds — the system instruction AND the tools
       are both inside it (see ensurePromptCache), so neither is sent here when the cache is in use. */
    if (cacheName) body.cachedContent = cacheName;
    else {
      body.systemInstruction = { parts: [{ text: this.systemInstruction }] };
      if (this.tools.length) body.tools = [{ functionDeclarations: this.tools.map((x) => ({ name: x.name, description: x.description, parameters: x.parameters })) }];
    }

    for (let hop = 0; hop < 4; hop++) {                  // a tool call costs one extra round trip
      const t0 = Date.now();
      this.meter.llmCalls += 1;
      /* what this hop actually says vs what the model wrote — see maxSpeakChars */
      const spoken = [], held = []; let spokenChars = 0, sentencesDone = 0, eagerOpen = false;
      /* two complete sentences, or the character cap, whichever comes first; the remainder of a
         sentence that was cut early at a clause is always spoken (force), so nothing ends mid-word */
      const speak = (s, opt = {}) => {
        if (!s) return;
        const allow = !P.maxSpeakChars || opt.force || (sentencesDone < 2 && spokenChars < P.maxSpeakChars);
        if (allow) { spoken.push(s); spokenChars += s.length; sp.say(s); if (!opt.clause) sentencesDone++; }
        else held.push(s);
      };
      const r = await fetch(GL + "models/" + encodeURIComponent(P.llmModel) + ":streamGenerateContent?alt=sse&key=" + encodeURIComponent(this.apiKey), {
        method: "POST", headers: { "Content-Type": "application/json" }, signal, body: JSON.stringify(body),
      });
      if (!r.ok || !r.body) throw new Error("llm: HTTP " + r.status + " " + (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 160));
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = "", text = "", pending = "", usage = null, first = 0;
      const calls = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (;;) {                                        // SSE frames end in a blank line — CRLF from Google, so accept either
          const m = /\r?\n\r?\n/.exec(buf);
          if (!m) break;
          const line = buf.slice(0, m.index).trim(); buf = buf.slice(m.index + m[0].length);
          if (!line.startsWith("data:")) continue;
          let j; try { j = JSON.parse(line.slice(5).trim()); } catch { continue; }
          if (j.error) throw new Error("llm: " + j.error.message);
          if (j.usageMetadata) usage = j.usageMetadata;    // cumulative; the last frame has the whole turn
          for (const p of ((((j.candidates || [])[0] || {}).content || {}).parts) || []) {
            if (p.functionCall) { if (!first) first = Date.now(); calls.push(p.functionCall); }
            if (p.text) {
              if (!first) first = Date.now();
              text += p.text; pending += p.text;
              const [ready, rest] = takeSentences(pending, false);
              for (const s of ready) { speak(s, { force: eagerOpen }); eagerOpen = false; }
              pending = rest;
              /* A LONG FIRST SENTENCE MUST NOT HOLD THE LINE. Measured: her first sentence ran 150+
                 characters and the mouth waited for the full stop — the whole gap between first token
                 and last token (245ms) added to the customer's wait. Once the turn has said nothing yet
                 and 90+ characters have no end in sight, the first piece is cut at a clause instead
                 (a clause seam is audible — the threshold is set where waiting costs more than it);
                 later sentences are never split, because the pacer is already playing by then. */
              if (!sp.pieces && pending.length >= 90) {
                const cut = Math.max(pending.lastIndexOf(", "), pending.lastIndexOf("; "), pending.lastIndexOf(" — "), pending.lastIndexOf(", "));
                if (cut >= 24) { speak(pending.slice(0, cut + 1), { clause: true }); eagerOpen = true; pending = pending.slice(cut + 1).replace(/^\s+/, ""); }
              }
            }
          }
        }
      }
      if (usage) this._bill(usage);
      if (t && !t.ttft && first) t.ttft = first - t0;
      const [tail, rest] = takeSentences(pending, true);
      for (const s of tail) { speak(s, { force: eagerOpen }); eagerOpen = false; }
      if (rest.trim()) { speak(rest.trim(), { force: eagerOpen }); eagerOpen = false; }
      /* the cap kept her from a speech; if what it dropped ended in her question, the question is
         asked — short, and only if the part she did say did not already ask one */
      if (held.length) {
        const last = held[held.length - 1];
        if (/\?$/.test(last) && last.length <= 80 && !/\?$/.test(spoken[spoken.length - 1] || "")) { spoken.push(last); sp.say(last); held.pop(); }
        this.meter.trimmedChars = (this.meter.trimmedChars || 0) + held.join(" ").length;
        this.log("cascade: spoke " + spokenChars + " chars, dropped " + held.join(" ").length + " (" + held.length + " sentence" + (held.length > 1 ? "s" : "") + "): " + held.join(" ").slice(0, 90));
      }
      const said = spoken.join(" ").trim();
      if (said) this.emit("transcript", { role: "agent", text: said });
      if (!calls.length) { if (said) this.history.push({ role: "model", parts: [{ text: said }] }); return said; }

      // hand each call to VoiceSession's onTool and feed the answer back in, exactly as Live does
      this.history.push({ role: "model", parts: [...(said ? [{ text: said }] : []), ...calls.map((c) => ({ functionCall: c }))] });
      const responses = [];
      for (const c of calls) {
        const id = "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const resp = await new Promise((resolve) => { this.pendingTool = resolve; this.emit("toolCall", { id, name: c.name, args: c.args || {} }); });
        responses.push({ functionResponse: { name: c.name, response: resp || { ok: true } } });
        if (this.closed || (signal && signal.aborted)) return null;
      }
      this.history.push({ role: "user", parts: responses });
      body.contents = this._contents(cacheName);
    }
    return "";
  }

  /* VoiceSession resolves the promise we parked in _think by calling this — same contract as
     GeminiLive.sendToolResponse, so the session code does not know which brain it is talking to. */
  sendToolResponse(id, name, response) {
    const p = this.pendingTool; this.pendingTool = null;
    if (p) p(response || { ok: true });
  }

  /* ONE PIECE OF TEXT TO AUDIO, chunk by chunk into `onChunk` the moment each exists. The phrase
     cache is consulted first and filled last — only with a clip that streamed to the end. If the
     stream fails before a single byte was heard the one-shot endpoint is tried; if it fails after,
     the error stands, because replaying the sentence from the start would say half of it twice. */
  async _synth(text, signal, onChunk) {
    const P = this.cfg;
    const dead = () => this.closed || (signal && signal.aborted);
    if (!text || dead()) return;
    if (P.ttsProvider === "sarvam" && P.sarvamKey) {
      const key = P.sarvamSpeaker + "|" + P.sarvamLang + "|" + P.sarvamTemperature + "|" + P.sarvamPace + "|" + text;   // a knob change must not replay the old rendition
      const hit = phraseCache.get(key);
      if (hit) { this.meter.ttsCachedChars += text.length; onChunk(hit.pcm, hit.rate); return; }
      this.meter.ttsChars += text.length; this.meter.ttsReqs += 1;
      if (P.ttsStream) {
        const parts = []; let rate = 16000;
        try {
          await ttsSarvamStream({ apiKey: P.sarvamKey, text, signal, speaker: P.sarvamSpeaker, language: P.sarvamLang, temperature: P.sarvamTemperature, pace: P.sarvamPace,
            onChunk: (pcm, rt) => { rate = rt; parts.push(pcm); if (!dead()) onChunk(pcm, rt); } });
          if (!dead()) phraseCache.set(key, { pcm: Buffer.concat(parts), rate });
          return;
        } catch (e) {
          if (dead() || parts.length) throw e;
          this.log("cascade mouth: stream failed (" + String(e.message).slice(0, 100) + ") — one-shot instead");
        }
      }
      const out = await ttsSarvam({ apiKey: P.sarvamKey, text, signal, speaker: P.sarvamSpeaker, language: P.sarvamLang, temperature: P.sarvamTemperature, pace: P.sarvamPace });
      if (dead()) return;
      phraseCache.set(key, out);
      onChunk(out.pcm, out.rate);
      return;
    }
    if (P.ttsProvider === "google" && P.ttsKey) {
      const voice = P.ttsVoiceId || "hi-IN-Chirp3-HD-Leda";
      const key = "google|" + voice + "|" + text;
      const hit = phraseCache.get(key);
      if (hit) { this.meter.ttsCachedChars += text.length; onChunk(hit.pcm, hit.rate); return; }
      this.meter.ttsChars += text.length; this.meter.ttsReqs += 1;
      /* Google streams Chirp3-HD voices only ("grpc 3: Currently, only Chirp 3: HD voices are supported
         for streaming synthesis", 15 Sep 2026); a Standard / WaveNet / Neural2 voice goes straight to the
         one-shot endpoint (~370-600ms a sentence, warm) instead of paying a refused stream first. */
      if (P.ttsStream && /Chirp3-HD/i.test(voice)) {
        const parts = []; let rate = 16000;
        try {
          await ttsGoogleStream({ apiKey: P.ttsKey, text, signal, voice, onChunk: (pcm, rt) => { rate = rt; parts.push(pcm); if (!dead()) onChunk(pcm, rt); } });
          if (!dead()) phraseCache.set(key, { pcm: Buffer.concat(parts), rate });
          return;
        } catch (e) {
          if (dead() || parts.length) throw e;
          this.log("cascade mouth: google stream failed (" + String(e.message).slice(0, 100) + ") — one-shot instead");
        }
      }
      const out = await ttsGoogle({ apiKey: P.ttsKey, text, signal, voice, language: voice.slice(0, 5) });
      if (dead()) return;
      phraseCache.set(key, out);
      onChunk(out.pcm, out.rate);
      return;
    }
    if (P.ttsProvider === "fish" && P.ttsKey) {
      const out = await ttsFish({ apiKey: P.ttsKey, endpoint: P.ttsEndpoint, voiceId: P.ttsVoiceId, text, signal });
      if (!dead()) onChunk(out.pcm, out.rate);
      return;
    }
    const out = await ttsGemini({ apiKey: this.apiKey, model: P.ttsModel, voice: this.voice, text, signal,
      onChunk: (pcm, rate) => { if (!dead()) onChunk(pcm, rate); } });
    this._bill(out.usage);
  }

  /* Same shape VoiceSession sums for the Live brain, so one cost path covers both and the calls
     table can be read without knowing which agent took the call. */
  _bill(u) {
    if (!u) return;
    const mod = (arr, m) => (arr || []).reduce((n, x) => n + (String(x.modality) === m ? Number(x.tokenCount) || 0 : 0), 0);
    const U = this.usage;
    U.turns += 1;
    U.promptText += mod(u.promptTokensDetails, "TEXT");
    U.promptAudio += mod(u.promptTokensDetails, "AUDIO");
    U.promptTotal += Number(u.promptTokenCount) || 0;
    U.cachedText += Number(u.cachedContentTokenCount) || 0;      // the part of promptText the cache served — billed at a tenth
    U.outAudio += mod(u.responseTokensDetails, "AUDIO");
    // a streamed text reply reports candidatesTokenCount with no per-modality breakdown: it is all text
    U.outText += u.responseTokensDetails ? mod(u.responseTokensDetails, "TEXT") : (Number(u.candidatesTokenCount) || 0);
    U.outTotal += Number(u.responseTokenCount) || 0;
    U.total += Number(u.totalTokenCount) || 0;
    this.emit("usage", u);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this._abortTurn("call ended");
    if (this.ears) { try { this.ears.close(); } catch {} this.ears = null; }
    this.emit("close", { code: 1000, reason: "cascade closed" });
  }
}

/* ---------------------------------------------------------------------------------------------
   THE SYSTEM PROMPT, HELD ONCE FOR EVERYONE.

   Every call in a mode uses the same instruction, so caching it per call would be the expensive
   way to do a cheap thing: one cache serves every call that starts while it lives. Keyed on the
   text itself, so an edited script makes a new cache instead of serving the old words.

   Returns "" on any failure — a missing cache is a dearer call, never a failed one, which is why
   nothing here throws. The free tier refuses outright (limit=0) and that is a normal answer.
--------------------------------------------------------------------------------------------- */
const _cacheByHash = new Map();   // hash -> { name, until }
const _cacheStats = { created: 0, hits: 0 };
export function promptCacheStats() { return { ..._cacheStats, live: _cacheByHash.size }; }
export async function ensurePromptCache({ apiKey, model, prompt, tools = [], ttlSec = 3600, log = () => {} }) {
  if (!apiKey || !prompt) return "";
  const decls = tools.map((x) => ({ name: x.name, description: x.description, parameters: x.parameters }));
  const text = prompt + "\u0000" + JSON.stringify(decls);
  let hash = 0;
  for (let i = 0; i < text.length; i++) { hash = (hash * 31 + text.charCodeAt(i)) | 0; }
  const key = model + ":" + hash;
  const hit = _cacheByHash.get(key);
  if (hit && hit.until > Date.now() + 60000) { _cacheStats.hits++; return hit.name; }
  try {
    /* ⚠️ ONE CACHE MUST SERVE MANY CALLS OR IT COSTS MORE THAN IT SAVES: storage is $1 per 1M tokens
       per hour, so a 3,000-token cache made for a single 3-turn call (₹0.30 an hour) outspends the
       ₹0.18 it saves. That is why the caller hands in the STATIC half of the prompt only — the same
       text for every call in a mode — and why a creation count that climbs with the call count is
       the alarm to watch in the logs. */
    const body = { model: "models/" + model, systemInstruction: { parts: [{ text: prompt }] }, ttl: ttlSec + "s", displayName: "nutri-voice-" + Math.abs(hash) };
    if (decls.length) body.tools = [{ functionDeclarations: decls }];
    const r = await fetch(GL + "cachedContents?key=" + encodeURIComponent(apiKey), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json();
    if (j.error || !j.name) { log("cascade: prompt cache unavailable (" + ((j.error && j.error.message) || "no name").slice(0, 120) + ") — sending it inline"); return ""; }
    _cacheByHash.set(key, { name: j.name, until: Date.now() + ttlSec * 1000 });
    _cacheStats.created++;
    log("cascade: prompt cached as " + j.name + " for " + ttlSec + "s (" + ((j.usageMetadata && j.usageMetadata.totalTokenCount) || "?") + " tokens; " + _cacheStats.created + " created, " + _cacheStats.hits + " reused this process)");
    return j.name;
  } catch (e) { log("cascade: prompt cache failed (" + e.message + ") — sending it inline"); return ""; }
}
