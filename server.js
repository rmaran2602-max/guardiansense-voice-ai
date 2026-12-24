require('dotenv').config();
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const WebSocket = require('ws');
const twilio = require('twilio');
const { GoogleGenAI } = require('@google/genai');

const PORT = process.env.PORT || 8080;
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// In-memory incident log for the active demo session
const incidents = new Map();
const sessions = new Map();

const SYSTEM_PROMPT = `You are GuardianSense Voice AI, a calm, concise emergency safety dispatcher.
Your job:
1. Acknowledge emergencies immediately and ask the caller for their exact location if missing.
2. Provide short, clear, calming step-by-step safety instructions (2 sentences max per turn).
3. Summarize threat type, location, non-PII appearance notes (hair, clothing, eyewear), and SHA-256 case ID when asked.
4. Keep responses natural for live phone speech — no markdown, no bullet symbols, no emojis.
5. For non-criminal welfare events (lost child, elderly fall, consensual hug), stay calm and note that no loud local alarm is sounded.`;

// Health check
app.get('/', (_req, res) => {
  res.json({
    service: 'GuardianSense Voice AI Dispatcher',
    status: 'online',
    activeIncidents: incidents.size
  });
});

// Trigger an outbound emergency voice call from any GuardianSense client
app.post('/api/dispatch', async (req, res) => {
  const {
    toNumber,
    incidentType = 'Emergency Alert',
    location = 'Unknown location',
    summary = 'Automated threat alert triggered.',
    profileNotes = 'No appearance notes provided.'
  } = req.body || {};

  const timestamp = new Date().toISOString();
  const rawPayload = `${timestamp}|${incidentType}|${location}|${summary}|${profileNotes}`;
  const sha256Hash = crypto.createHash('sha256').update(rawPayload).digest('hex');
  const caseId = `GS-${sha256Hash.slice(0, 8).toUpperCase()}`;

  const record = { caseId, timestamp, incidentType, location, summary, profileNotes, sha256Hash };
  incidents.set(caseId, record);

  if (!toNumber || !process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) {
    return res.json({
      mode: 'dry-run',
      message: 'Incident sealed with SHA-256. Configure Twilio credentials to place live phone calls.',
      record
    });
  }

  try {
    const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
    const baseUrl = process.env.PUBLIC_URL || `https://${req.headers.host}`;
    const call = await client.calls.create({
      to: toNumber,
      from: process.env.TWILIO_PHONE_NUMBER,
      url: `${baseUrl}/voice?caseId=${encodeURIComponent(caseId)}`
    });
    res.json({ mode: 'live', callSid: call.sid, record });
  } catch (err) {
    res.status(500).json({ error: err.message, record });
  }
});

// Read sealed incident record
app.get('/api/incidents/:caseId', (req, res) => {
  const rec = incidents.get(req.params.caseId);
  if (!rec) return res.status(404).json({ error: 'Incident not found' });
  res.json(rec);
});

// Twilio Voice webhook -> connects call to ConversationRelay WebSocket
app.post('/voice', (req, res) => {
  const caseId = req.query.caseId || req.body.caseId || '';
  const record = incidents.get(caseId);
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const wsUrl = `wss://${host}/ws${caseId ? `?caseId=${encodeURIComponent(caseId)}` : ''}`;

  const welcome = record
    ? `GuardianSense emergency alert, case ${record.caseId}. ${record.incidentType} reported at ${record.location}. How can I assist you?`
    : 'GuardianSense Voice AI emergency dispatcher online. Are you safe, and what is your location?';

  const twiml = new twilio.twiml.VoiceResponse();
  const connect = twiml.connect();
  connect.conversationRelay({
    url: wsUrl,
    welcomeGreeting: welcome,
    interruptible: 'any',
    language: 'en-US'
  });

  res.type('text/xml').send(twiml.toString());
});

// WebSocket server for Twilio ConversationRelay
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const caseId = url.searchParams.get('caseId') || '';
  const record = incidents.get(caseId);

  let callSid = null;
  let history = [];

  if (record) {
    history.push({
      role: 'user',
      parts: [{
        text: `Active incident context: Case ${record.caseId}, Type: ${record.incidentType}, Location: ${record.location}, Summary: ${record.summary}, Notes: ${record.profileNotes}, SHA-256: ${record.sha256Hash.slice(0, 16)}...`
      }]
    });
  }

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'setup') {
      callSid = msg.callSid;
      sessions.set(callSid, history);
      return;
    }

    if (msg.type === 'interrupt') {
      // Caller spoke over the AI; ConversationRelay automatically stops playback
      return;
    }

    if (msg.type === 'prompt' && msg.voicePrompt) {
      history.push({ role: 'user', parts: [{ text: msg.voicePrompt }] });

      try {
        const result = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: history,
          config: { systemInstruction: SYSTEM_PROMPT }
        });

        const reply = (result.text || 'I hear you. Please move to a safe area and confirm your location.').trim();
        history.push({ role: 'model', parts: [{ text: reply }] });

        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'text', token: reply, last: true }));
        }
      } catch (err) {
        console.error('Gemini error:', err.message);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'text',
            token: 'Connection issue detected. Please stay on the line or dial local emergency services immediately.',
            last: true
          }));
        }
      }
    }
  });

  ws.on('close', () => {
    if (callSid) sessions.delete(callSid);
  });
});

server.listen(PORT, () => {
  console.log(`GuardianSense Voice AI running on port ${PORT}`);
});
