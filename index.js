const express = require('express');
const WebSocket = require('ws');
const http = require('http');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
const ELEVENLABS_AGENT_ID = process.env.ELEVENLABS_AGENT_ID || 'agent_6701krv0sw0wfvqavesnea31rrw9';

app.get('/', (req, res) => res.send('Twilio ↔ ElevenLabs Bridge is running.'));

// mulaw → PCM 16kHz (Twilio sends mulaw 8kHz → upsample to 16kHz for ElevenLabs)
function mulawToPcm16k(mulawBuffer) {
  // Decode mulaw to linear16 at 8kHz
  const pcm8k = Buffer.alloc(mulawBuffer.length * 2);
  for (let i = 0; i < mulawBuffer.length; i++) {
    let ulaw = ~mulawBuffer[i] & 0xFF;
    const sign = ulaw & 0x80;
    const exponent = (ulaw >> 4) & 0x07;
    const mantissa = ulaw & 0x0F;
    let sample = ((mantissa << 1) + 33) << exponent;
    sample -= 33;
    if (sign) sample = -sample;
    sample = Math.max(-32768, Math.min(32767, sample));
    pcm8k.writeInt16LE(sample, i * 2);
  }
  // Upsample 8kHz → 16kHz by duplicating each sample
  const pcm16k = Buffer.alloc(pcm8k.length * 2);
  for (let i = 0; i < pcm8k.length / 2; i++) {
    const sample = pcm8k.readInt16LE(i * 2);
    pcm16k.writeInt16LE(sample, i * 4);
    pcm16k.writeInt16LE(sample, i * 4 + 2);
  }
  return pcm16k;
}

// PCM 16kHz → mulaw 8kHz (ElevenLabs responds in PCM 16kHz → downsample for Twilio)
function pcm16kToMulaw(pcmBuffer) {
  const sampleCount = pcmBuffer.length / 2;
  const downsampled = Math.floor(sampleCount / 2);
  const mulaw = Buffer.alloc(downsampled);

  for (let i = 0; i < downsampled; i++) {
    // Downsample: take every other sample
    let sample = pcmBuffer.readInt16LE(i * 4);
    sample = Math.max(-32768, Math.min(32767, sample));

    // Encode to mulaw
    const sign = sample < 0 ? 0x80 : 0x00;
    if (sample < 0) sample = -sample;
    sample = Math.min(sample + 33, 32767);
    let exponent = 7;
    for (let exp = 7; exp >= 0; exp--) {
      if (sample & (1 << (exp + 3))) { exponent = exp; break; }
    }
    const mantissa = (sample >> (exponent + 3)) & 0x0F;
    mulaw[i] = (~(sign | (exponent << 4) | mantissa)) & 0xFF;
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
    console.log('[Bridge] Signed URL:', json.signed_url ? 'OK' : JSON.stringify(json));
    elevenWs = new WebSocket(json.signed_url);
  } catch (err) {
    console.error('[Bridge] Failed to connect ElevenLabs:', err.message);
    twilioWs.close();
    return;
  }

  elevenWs.on('open', () => {
    console.log('[Bridge] ElevenLabs connected — sending init');
    elevenReady = true;

    // Only send voice override (first_message must be set in ElevenLabs dashboard)
    elevenWs.send(JSON.stringify({
      type: 'conversation_initiation_client_data',
      conversation_config_override: {
        tts: { voice_id: 'EST9Ui6982FZPSi7gCHi' }
      }
    }));

    while (audioQueue.length > 0) {
      elevenWs.send(audioQueue.shift());
    }
  });

  // ElevenLabs → Twilio
  elevenWs.on('message', (rawData) => {
    try {
      const msg = JSON.parse(rawData.toString());
      console.log('[Bridge] EL type:', msg.type);

      if (msg.type === 'ping') {
        elevenWs.send(JSON.stringify({ type: 'pong', event_id: msg.ping_event?.event_id }));
        return;
      }

      if (msg.type === 'audio') {
        // ElevenLabs sends PCM 16kHz base64 in audio_event.audio_base_64
        const chunk = msg.audio_event?.audio_base_64;
        if (!chunk) {
          console.log('[Bridge] No audio chunk, keys:', Object.keys(msg).join(', '));
          return;
        }

        if (streamSid && twilioWs.readyState === WebSocket.OPEN) {
          // Convert PCM 16kHz → mulaw 8kHz for Twilio
          const pcmBuffer = Buffer.from(chunk, 'base64');
          const mulawBuffer = pcm16kToMulaw(pcmBuffer);
          const payload = mulawBuffer.toString('base64');

          twilioWs.send(JSON.stringify({
            event: 'media',
            streamSid,
            media: { payload }
          }));
          console.log('[Bridge] Sent audio to Twilio');
        }
      }

      if (msg.type === 'interruption' && streamSid) {
        if (twilioWs.readyState === WebSocket.OPEN) {
          twilioWs.send(JSON.stringify({ event: 'clear', streamSid }));
        }
      }

    } catch (e) {
      console.error('[Bridge] EL message error:', e.message);
    }
  });

  elevenWs.on('close', (code, reason) => {
    console.log('[Bridge] ElevenLabs closed:', code, reason?.toString());
    if (twilioWs.readyState === WebSocket.OPEN) twilioWs.close();
  });

  elevenWs.on('error', (err) => console.error('[Bridge] EL error:', err.message));

  // Twilio → ElevenLabs
  twilioWs.on('message', (rawData) => {
    try {
      const msg = JSON.parse(rawData.toString());

      if (msg.event === 'start') {
        streamSid = msg.start.streamSid;
        console.log('[Bridge] Stream started:', streamSid, '| format:', JSON.stringify(msg.start.mediaFormat));
      }

      if (msg.event === 'media') {
        // Convert Twilio mulaw 8kHz → PCM 16kHz for ElevenLabs
        const mulawBuffer = Buffer.from(msg.media.payload, 'base64');
        const pcm16k = mulawToPcm16k(mulawBuffer);
        const audioMsg = JSON.stringify({ user_audio_chunk: pcm16k.toString('base64') });

        if (elevenReady && elevenWs.readyState === WebSocket.OPEN) {
          elevenWs.send(audioMsg);
        } else {
          audioQueue.push(audioMsg);
        }
      }

      if (msg.event === 'stop') {
        console.log('[Bridge] Stream stopped');
        if (elevenWs?.readyState === WebSocket.OPEN) elevenWs.close();
      }

    } catch (e) {
      console.error('[Bridge] Twilio parse error:', e.message);
    }
  });

  twilioWs.on('close', () => {
    console.log('[Bridge] Twilio disconnected');
    if (elevenWs?.readyState === WebSocket.OPEN) elevenWs.close();
  });

  twilioWs.on('error', (err) => console.error('[Bridge] Twilio error:', err.message));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`[Bridge] Running on port ${PORT}`));
