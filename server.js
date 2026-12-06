const express = require('express');
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');
require('dotenv').config();

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/vobiz-stream' });

const PORT = Number(process.env.PORT || 8080);
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const rawModel = process.env.GEMINI_LIVE_MODEL || 'models/gemini-2.5-flash-native-audio-latest';
const GEMINI_LIVE_MODEL = rawModel.startsWith('models/') ? rawModel : `models/${rawModel}`;
const GEMINI_VOICE_NAME = process.env.GEMINI_VOICE_NAME || 'Aoede';
const RELAY_OWNER_NAME = process.env.RELAY_OWNER_NAME || 'Alex';
const GEMINI_API_VERSION = process.env.GEMINI_API_VERSION || 'v1beta';

const GEMINI_WS_HOST = 'generativelanguage.googleapis.com';
const GEMINI_WS_URL = `wss://${GEMINI_WS_HOST}/ws/google.ai.generativelanguage.${GEMINI_API_VERSION}.GenerativeService.BidiGenerateContent?key=${GEMINI_API_KEY}`;

// Cache pre-flight call context sent by the Relay Android app before forwarding
const preflightContexts = new Map();
const PREFLIGHT_TTL_MS = 3 * 60 * 1000;

function normalizePhoneKey(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const digits = raw.replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function pruneExpiredPreflights() {
  const now = Date.now();
  for (const [key, entry] of preflightContexts.entries()) {
    if (now - entry.createdAt > PREFLIGHT_TTL_MS) {
      preflightContexts.delete(key);
    }
  }
}

// Convert Base64 audio chunk to Int16Array
function base64ToInt16Array(base64) {
  const buffer = Buffer.from(base64, 'base64');
  return new Int16Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 2));
}

// Int16Array to Base64
function int16ArrayToBase64(int16Array) {
  return Buffer.from(int16Array.buffer, int16Array.byteOffset, int16Array.byteLength).toString('base64');
}

// Resample 8kHz PCM to 16kHz PCM (Linear interpolation)
function upsample8kTo16k(pcm8k) {
  const output = new Int16Array(pcm8k.length * 2);
  for (let i = 0; i < pcm8k.length; i++) {
    const curr = pcm8k[i];
    const next = i + 1 < pcm8k.length ? pcm8k[i + 1] : curr;
    output[i * 2] = curr;
    output[i * 2 + 1] = Math.round((curr + next) / 2);
  }
  return output;
}

// Resample 24kHz PCM to 8kHz PCM (3-tap averaging)
function downsample24kTo8k(pcm24k) {
  const outLen = Math.floor(pcm24k.length / 3);
  const output = new Int16Array(outLen);
  for (let i = 0, j = 0; i < outLen; i++, j += 3) {
    output[i] = Math.round((pcm24k[j] + pcm24k[j + 1] + pcm24k[j + 2]) / 3);
  }
  return output;
}

function buildSystemInstruction(preflight, callerNumber) {
  const topics = Array.isArray(preflight?.priorityTopics) && preflight.priorityTopics.length > 0
    ? preflight.priorityTopics.join(', ')
    : 'Job Recruiter, Medical / Clinic, Package Delivery';

  const customNote = preflight?.customMessage
    ? `Saved note for caller ${callerNumber}: "${preflight.customMessage}". Deliver this note clearly right at the start.`
    : '';

  return [
    `You are Relay, ${RELAY_OWNER_NAME}'s polite AI call-screening assistant answering an Indian (+91) forwarded call.`,
    `Speak naturally and concisely (1-2 sentences per turn).`,
    `Greet the caller, state that you are screening for ${RELAY_OWNER_NAME}, and ask for their name and purpose.`,
    customNote,
    `Priority topics: ${topics}. If the caller mentions an urgent topic, reassure them you will notify ${RELAY_OWNER_NAME} immediately.`,
    `Never claim to be a human; be transparent that you are ${RELAY_OWNER_NAME}'s AI assistant.`
  ].filter(Boolean).join(' ');
}

function escapeXml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'relay-vobiz-bridge',
    geminiConfigured: Boolean(GEMINI_API_KEY),
    model: GEMINI_LIVE_MODEL
  });
});

// Endpoint to list all models and specifically models that support bidiGenerateContent
app.get('/models', async (_req, res) => {
  if (!GEMINI_API_KEY) {
    return res.status(500).json({ error: 'GEMINI_API_KEY is not set in environment variables' });
  }
  try {
    let allModels = [];
    let pageToken = '';
    let pageCount = 0;

    do {
      pageCount++;
      const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${GEMINI_API_KEY}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const response = await fetch(url);
      const data = await response.json();
      if (data.error) {
        return res.status(400).json({ error: data.error });
      }
      if (Array.isArray(data.models)) {
        allModels = allModels.concat(data.models);
      }
      pageToken = data.nextPageToken || '';
    } while (pageToken && pageCount < 10);

    const bidiModels = allModels.filter(m =>
      Array.isArray(m.supportedGenerationMethods) &&
      m.supportedGenerationMethods.includes('bidiGenerateContent')
    );

    res.json({
      configuredActiveModel: GEMINI_LIVE_MODEL,
      bidiSupportedModelNames: bidiModels.map(m => m.name),
      bidiSupportedDetails: bidiModels.map(m => ({
        name: m.name,
        displayName: m.displayName,
        description: m.description,
        methods: m.supportedGenerationMethods
      })),
      totalModelsFound: allModels.length
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Test WebSocket handshake and setupComplete with Gemini Live API directly
app.get('/test-gemini', (req, res) => {
  if (!GEMINI_API_KEY) {
    return res.status(500).json({ ok: false, error: 'GEMINI_API_KEY is not set' });
  }

  const testModel = req.query.model || GEMINI_LIVE_MODEL;
  const testApiVersion = req.query.version || GEMINI_API_VERSION;
  const wsUrl = `wss://${GEMINI_WS_HOST}/ws/google.ai.generativelanguage.${testApiVersion}.GenerativeService.BidiGenerateContent?key=${GEMINI_API_KEY}`;

  console.log(`[Test-Gemini] Testing live WebSocket with model=${testModel}, version=${testApiVersion}`);

  let resolved = false;
  const testWs = new WebSocket(wsUrl);

  const timer = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      try { testWs.close(); } catch {}
      res.status(504).json({ ok: false, error: 'Timeout waiting for Gemini setupComplete (10s)' });
    }
  }, 10000);

  testWs.on('open', () => {
    const setup = {
      setup: {
        model: testModel,
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: GEMINI_VOICE_NAME }
            }
          }
        }
      }
    };
    testWs.send(JSON.stringify(setup));
  });

  testWs.on('message', (raw) => {
    try {
      const parsed = JSON.parse(raw.toString());
      if (parsed.setupComplete && !resolved) {
        resolved = true;
        clearTimeout(timer);
        testWs.close();
        return res.json({
          ok: true,
          status: 'SUCCESS',
          message: 'Gemini Live WebSocket connected and setupComplete acknowledged!',
          testedModel: testModel,
          apiVersion: testApiVersion
        });
      }
      if (parsed.error && !resolved) {
        resolved = true;
        clearTimeout(timer);
        testWs.close();
        return res.status(400).json({
          ok: false,
          status: 'SETUP_ERROR',
          error: parsed.error,
          testedModel: testModel
        });
      }
    } catch {}
  });

  testWs.on('close', (code, reason) => {
    if (!resolved) {
      resolved = true;
      clearTimeout(timer);
      res.status(400).json({
        ok: false,
        status: 'DISCONNECTED',
        code,
        reason: reason.toString(),
        testedModel: testModel,
        apiVersion: testApiVersion
      });
    }
  });

  testWs.on('error', (err) => {
    if (!resolved) {
      resolved = true;
      clearTimeout(timer);
      res.status(500).json({
        ok: false,
        status: 'WS_ERROR',
        error: err.message,
        testedModel: testModel
      });
    }
  });
});

app.post('/relay/preflight', (req, res) => {
  pruneExpiredPreflights();
  const { callerNumber, customMessage, activeModel, priorityTopics, test } = req.body || {};
  if (test) {
    return res.json({ ok: true, status: 'vobiz_bridge_ready', geminiConfigured: Boolean(GEMINI_API_KEY) });
  }
  const key = normalizePhoneKey(callerNumber);
  if (key) {
    preflightContexts.set(key, {
      callerNumber,
      customMessage: customMessage || '',
      activeModel: activeModel || '',
      priorityTopics: Array.isArray(priorityTopics) ? priorityTopics : [],
      createdAt: Date.now()
    });
  }
  console.log(`[Vobiz Preflight] Cached context for ${callerNumber || 'unknown'}`);
  res.json({ ok: true });
});

// Vobiz Voice Answer URL -> returns VobizXML connecting to WebSocket stream
app.post('/vobiz/inbound', (req, res) => {
  const callerNumber = req.body?.From || req.body?.Caller || req.body?.callerNumber || 'Unknown';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const wsUrl = `wss://${host}/vobiz-stream?caller=${encodeURIComponent(callerNumber)}`;

  console.log(`[Vobiz] Inbound call From=${callerNumber} -> Stream ${wsUrl}`);

  const vobizXml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Speak>Connecting to Relay AI assistant.</Speak>
    <Stream bidirectional="true" keepCallAlive="true">
        ${escapeXml(wsUrl)}
    </Stream>
</Response>`;

  res.type('text/xml');
  res.send(vobizXml);
});

wss.on('connection', (vobizWs, req) => {
  console.log('[Vobiz] Audio Stream WebSocket connected');

  if (!GEMINI_API_KEY) {
    console.error('[Gemini] Missing GEMINI_API_KEY environment variable');
    vobizWs.close(1011, 'Missing GEMINI_API_KEY');
    return;
  }

  let streamId = null;
  let callerNumber = 'Unknown';
  try {
    const parsedUrl = new URL(req.url || '/vobiz-stream', 'http://localhost');
    const callerParam = parsedUrl.searchParams.get('caller');
    if (callerParam) callerNumber = callerParam;
  } catch {
    // Fallback to start event metadata
  }
  let geminiReady = false;
  let setupSent = false;
  const pendingChunks = [];

  const geminiWs = new WebSocket(GEMINI_WS_URL);

  function sendSetupIfReady() {
    if (setupSent || geminiWs.readyState !== WebSocket.OPEN) return;
    setupSent = true;

    pruneExpiredPreflights();
    const key = normalizePhoneKey(callerNumber);
    const preflight = key ? preflightContexts.get(key) : null;
    if (key) preflightContexts.delete(key);

    const systemInstruction = buildSystemInstruction(preflight, callerNumber);
    const setupMessage = {
      setup: {
        model: GEMINI_LIVE_MODEL,
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: GEMINI_VOICE_NAME }
            }
          }
        },
        systemInstruction: {
          parts: [{ text: systemInstruction }]
        }
      }
    };
    geminiWs.send(JSON.stringify(setupMessage));
  }

  geminiWs.on('open', () => {
    console.log('[Gemini] Connected to Live API WebSocket for Vobiz');
  });

  geminiWs.on('message', (raw) => {
    try {
      const response = JSON.parse(raw.toString());

      if (response.error) {
        console.error('[Gemini] Error received from Live API:', JSON.stringify(response.error));
        return;
      }

      if (response.setupComplete) {
        geminiReady = true;
        console.log('[Gemini] Setup complete — triggering opening greeting');

        geminiWs.send(JSON.stringify({
          clientContent: {
            turns: [{
              role: 'user',
              parts: [{ text: 'The forwarded caller connected via Vobiz. Speak your opening greeting now.' }]
            }],
            turnComplete: true
          }
        }));

        while (pendingChunks.length > 0) {
          geminiWs.send(pendingChunks.shift());
        }
        return;
      }

      if (response.serverContent?.interrupted) {
        if (streamId && vobizWs.readyState === WebSocket.OPEN) {
          vobizWs.send(JSON.stringify({ event: 'clearAudio', streamId }));
        }
        return;
      }

      const parts = response.serverContent?.modelTurn?.parts;
      if (Array.isArray(parts)) {
        for (const part of parts) {
          if (part.inlineData?.data && String(part.inlineData?.mimeType || '').startsWith('audio/pcm')) {
            const pcm24k = base64ToInt16Array(part.inlineData.data);
            const pcm8k = downsample24kTo8k(pcm24k);
            const base64Out = int16ArrayToBase64(pcm8k);

            if (streamId && vobizWs.readyState === WebSocket.OPEN) {
              const playMessage = {
                event: 'playAudio',
                streamId,
                media: {
                  contentType: 'audio/x-l16',
                  sampleRate: 8000,
                  payload: base64Out
                }
              };
              vobizWs.send(JSON.stringify(playMessage));
            }
          }
        }
      }
    } catch (err) {
      console.error('[Gemini] Error parsing message:', err);
    }
  });

  geminiWs.on('close', (code, reason) => {
    console.log(`[Gemini] Disconnected (${code}): ${reason.toString()}`);
    if (vobizWs.readyState === WebSocket.OPEN) vobizWs.close();
  });

  geminiWs.on('error', (err) => {
    console.error('[Gemini] WebSocket error:', err);
  });

  vobizWs.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      switch (msg.event) {
        case 'start':
          streamId = msg.start?.streamId || null;
          callerNumber = msg.start?.from || msg.start?.callerNumber || callerNumber;
          console.log(`[Vobiz] Stream started: streamId=${streamId}, caller=${callerNumber}`);
          sendSetupIfReady();
          break;

        case 'media': {
          const payloadBase64 = msg.media?.payload;
          if (!payloadBase64) break;

          const pcmIn = base64ToInt16Array(payloadBase64);
          const sampleRate = msg.media?.sampleRate || 8000;
          let pcm16k = pcmIn;

          if (sampleRate === 8000) {
            pcm16k = upsample8kTo16k(pcmIn);
          }

          const geminiMsg = JSON.stringify({
            realtimeInput: {
              mediaChunks: [{
                mimeType: 'audio/pcm;rate=16000',
                data: int16ArrayToBase64(pcm16k)
              }]
            }
          });

          if (geminiReady && geminiWs.readyState === WebSocket.OPEN) {
            geminiWs.send(geminiMsg);
          } else if (pendingChunks.length < 50) {
            pendingChunks.push(geminiMsg);
          }
          break;
        }

        case 'stop':
          console.log('[Vobiz] Stream stopped');
          if (geminiWs.readyState === WebSocket.OPEN) geminiWs.close();
          break;
      }
    } catch (err) {
      console.error('[Vobiz] Error handling message:', err);
    }
  });

  vobizWs.on('close', () => {
    console.log('[Vobiz] WebSocket disconnected');
    if (geminiWs.readyState === WebSocket.OPEN) geminiWs.close();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Relay Vobiz + Gemini Live Voice Bridge listening on port ${PORT}`);
});
