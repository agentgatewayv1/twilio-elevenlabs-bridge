const express = require('express');
const WebSocket = require('ws');
const http = require('http');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
const ELEVENLABS_AGENT_ID = process.env.ELEVENLABS_AGENT_ID || 'agent_6701krv0sw0wfvqavesnea31rrw9';

app.get('/', (req, res) => res.send('Twilio ↔ ElevenLabs Bridge is running.'));

// mulaw to linear16 conversion table
const MULAW_DECODE_TABLE = new Int16Array(256);
(function buildMulawTable() {
  for (let i = 0; i < 256; i++) {
    let ulaw = ~i & 0xFF;
    const sign = ulaw & 0x80;
    const exponent = (ulaw >> 4) & 0x07;
    const mantissa = ulaw & 0x0F;
    let sample = ((mantissa << 1) + 33) << exponent;
    sample -= 33;
    MULAW_DECODE_TABLE[i] = sign ? -sample : sample;
  }
})();

function mulawToLinear16(mulawBuffer) {
  const pcm = Buffer.alloc(mulawBuffer.length * 2);
  for (let i = 0; i < mulawBuffer.length; i++) {
    const sample = MULAW_DECODE_TABLE[mulawBuffer[i]];
    pcm.writeInt16LE(sample, i * 2);
  }
  return pcm;
}

// linear16 to mulaw conversion
function linear16ToMulaw(pcmBuffer) {
  const mulaw = Buffer.alloc(pcmBuffer.length / 2);
  for (let i = 0; i < mulaw.length; i++) {
    let sample = pcmBuffer.readInt16LE(i * 2);
    const sign = sample < 0 ? 0x80 : 0x00;
    if (sample < 0) sample = -sample;
    sample = Math.min(sample, 32767);
    sample += 33;
    let exponent = 7;
    for (let exp = 7; exp >= 0; exp--) {
      if (sample & (1 << (exp + 3))) { exponent = exp; break; }
    }
    const mantissa = (sample >> (exponent + 3)) & 0x0F;
    mulaw[i] = ~(sign | (exponent << 4) | mantissa) & 0xFF;
  }
  return mulaw;
}

wss.on('connection', async (twilioWs) => {
  console.log('[Bridge] Twilio connected');

  let elevenWs;
  let streamSid = null;
  let elevenReady = false;
  const audioQueue = [];

  try {
    const res = await fetch(
      `https://api.elevenlabs.io/v1/convai/conversation/get_signed_url?agent_id=${ELEVENLABS_AGENT_ID}`,
      { headers: { 'xi-api-key': ELEVENLABS_API_KEY } }
    );
    const json = await res.json();
    console.log('[Bridge] ElevenLabs signed URL:', json.signed_url ? 'obtained' : JSON.stringify(json));

    elevenWs = new WebSocket(json.signed_url);
  } catch (err) {
    console.error('[Bridge] Failed to get ElevenLabs signed URL:', err);
    twilioWs.close();
    return;
  }

  elevenWs.on('open', () => {
    console.log('[Bridge] ElevenLabs WS connected');
    elevenReady = true;

    // Send initial config to ElevenLabs
    elevenWs.send(JSON.stringify({
      type: 'conversation_initiation_client_data',
      conversation_config_override: {
        agent: {
          first_message: "Hi, my name is Ava and I'm calling on behalf of Ryan Hoke. I was hoping to help reschedule something. Is now a good time?",
        },
        tts: {
          voice_id: 'EST9Ui6982FZPSi7gCHi',
        }
      }
    }));

    // Flush any queued audio
    while (audioQueue.length > 0) {
      elevenWs.send(audioQueue.shift());
    }
  });

  // ElevenLabs → Twilio
  elevenWs.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());
      console.log('[Bridge] ElevenLabs msg type:', msg.type);

      if (msg.type === 'audio' && streamSid) {
        // ElevenLabs sends base64 PCM — convert to mulaw for Twilio
        const pcmBuffer = Buffer.from(msg.audio?.chunk || msg.audio, 'base64');
        const mulawBuffer = linear16ToMulaw(pcmBuffer);
        const payload = mulawBuffer.toString('base64');

        if (twilioWs.readyState === WebSocket.OPEN) {
          twilioWs.send(JSON.stringify({
            event: 'media',
            streamSid,
            media: { payload },
          }));
        }
      }

      if (msg.type === 'interruption' && streamSid) {
        if (twilioWs.readyState === WebSocket.OPEN) {
          twilioWs.send(JSON.stringify({ event: 'clear', streamSid }));
        }
      }

      if (msg.type === 'ping') {
        elevenWs.send(JSON.stringify({ type: 'pong', event_id: msg.ping_event?.event_id }));
      }

    } catch (e) {
      console.error('[Bridge] ElevenLabs message error:', e);
    }
  });

  elevenWs.on('close', (code, reason) => {
    console.log('[Bridge] ElevenLabs WS closed', code, reason?.toString());
    if (twilioWs.readyState === WebSocket.OPEN) twilioWs.close();
  });

  elevenWs.on('error', (err) => console.error('[Bridge] ElevenLabs WS error:', err));

  // Twilio → ElevenLabs
  twilioWs.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());

      if (msg.event === 'start') {
        streamSid = msg.start.streamSid;
        console.log('[Bridge] Stream started:', streamSid);
      }

      if (msg.event === 'media') {
        // Convert Twilio mulaw to PCM for ElevenLabs
        const mulawBuffer = Buffer.from(msg.media.payload, 'base64');
        const pcmBuffer = mulawToLinear16(mulawBuffer);
        const pcmBase64 = pcmBuffer.toString('base64');

        const audioMsg = JSON.stringify({ user_audio_chunk: pcmBase64 });

        if (elevenReady && elevenWs.readyState === WebSocket.OPEN) {
          elevenWs.send(audioMsg);
        } else {
          audioQueue.push(audioMsg);
        }
      }

      if (msg.event === 'stop') {
        console.log('[Bridge] Stream stopped');
        if (elevenWs && elevenWs.readyState === WebSocket.OPEN) elevenWs.close();
      }
    } catch (e) {
      console.error('[Bridge] Twilio message error:', e);
    }
  });

  twilioWs.on('close', () => {
    console.log('[Bridge] Twilio WS closed');
    if (elevenWs && elevenWs.readyState === WebSocket.OPEN) elevenWs.close();
  });

  twilioWs.on('error', (err) => console.error('[Bridge] Twilio WS error:', err));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`[Bridge] Running on port ${PORT}`));
