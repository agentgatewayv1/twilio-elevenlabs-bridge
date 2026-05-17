const express = require('express');
const WebSocket = require('ws');
const http = require('http');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
const ELEVENLABS_AGENT_ID = process.env.ELEVENLABS_AGENT_ID || 'agent_6701krv0sw0wfvqavesnea31rrw9';

app.get('/', (req, res) => res.send('Twilio ↔ ElevenLabs Bridge is running.'));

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
    console.error('[Bridge] Failed to connect ElevenLabs:', err);
    twilioWs.close();
    return;
  }

  elevenWs.on('open', () => {
    console.log('[Bridge] ElevenLabs connected');
    elevenReady = true;

    // Tell ElevenLabs we're sending mulaw 8kHz (Twilio's native format)
    // and ask it to respond in mulaw 8kHz too so no conversion needed
    elevenWs.send(JSON.stringify({
      type: 'conversation_initiation_client_data',
      conversation_config_override: {
        agent: {
          first_message: "Hi, this is Ava calling on behalf of Ryan Hoke. Is now a good time to talk?"
        },
        tts: {
          voice_id: 'EST9Ui6982FZPSi7gCHi'
        }
      },
      custom_llm_extra_body: {},
    }));

    console.log('[Bridge] Sent initiation config to ElevenLabs');

    while (audioQueue.length > 0) {
      elevenWs.send(audioQueue.shift());
    }
  });

  // ElevenLabs → Twilio
  elevenWs.on('message', (rawData) => {
    try {
      const msg = JSON.parse(rawData.toString());
      console.log('[Bridge] ElevenLabs type:', msg.type);

      if (msg.type === 'conversation_initiation_metadata') {
        console.log('[Bridge] Conversation ID:', msg.conversation_initiation_metadata_event?.conversation_id);
      }

      if (msg.type === 'ping') {
        elevenWs.send(JSON.stringify({
          type: 'pong',
          event_id: msg.ping_event?.event_id
        }));
        return;
      }

      if (msg.type === 'audio') {
        const chunk = msg.audio_event?.audio_base_64 || msg.audio?.chunk || msg.audio;
        if (!chunk) {
          console.log('[Bridge] No audio chunk found in:', JSON.stringify(msg).slice(0, 200));
          return;
        }

        if (streamSid && twilioWs.readyState === WebSocket.OPEN) {
          twilioWs.send(JSON.stringify({
            event: 'media',
            streamSid,
            media: { payload: chunk }
          }));
          console.log('[Bridge] Sent audio to Twilio, chunk length:', chunk.length);
        }
      }

      if (msg.type === 'interruption' && streamSid) {
        if (twilioWs.readyState === WebSocket.OPEN) {
          twilioWs.send(JSON.stringify({ event: 'clear', streamSid }));
        }
      }

    } catch (e) {
      console.error('[Bridge] ElevenLabs parse error:', e);
    }
  });

  elevenWs.on('close', (code, reason) => {
    console.log('[Bridge] ElevenLabs closed:', code, reason?.toString());
    if (twilioWs.readyState === WebSocket.OPEN) twilioWs.close();
  });

  elevenWs.on('error', (err) => console.error('[Bridge] ElevenLabs error:', err.message));

  // Twilio → ElevenLabs
  twilioWs.on('message', (rawData) => {
    try {
      const msg = JSON.parse(rawData.toString());

      if (msg.event === 'start') {
        streamSid = msg.start.streamSid;
        console.log('[Bridge] Stream SID:', streamSid);
        console.log('[Bridge] Media format:', JSON.stringify(msg.start.mediaFormat));
      }

      if (msg.event === 'media') {
        // Forward raw mulaw audio directly — ElevenLabs handles mulaw 8kHz natively
        const audioMsg = JSON.stringify({ user_audio_chunk: msg.media.payload });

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
      console.error('[Bridge] Twilio parse error:', e);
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
