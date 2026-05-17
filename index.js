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
  console.log('Twilio connected');

  // Get a signed URL from ElevenLabs
  let elevenWs;
  try {
    const res = await fetch(
      `https://api.elevenlabs.io/v1/convai/conversation/get_signed_url?agent_id=${ELEVENLABS_AGENT_ID}`,
      { headers: { 'xi-api-key': ELEVENLABS_API_KEY } }
    );
    const { signed_url } = await res.json();
    console.log('ElevenLabs signed URL obtained');

    elevenWs = new WebSocket(signed_url);
  } catch (err) {
    console.error('Failed to get ElevenLabs signed URL:', err);
    twilioWs.close();
    return;
  }

  let streamSid = null;

  elevenWs.on('open', () => {
    console.log('ElevenLabs WS connected');
  });

  // ElevenLabs → Twilio
  elevenWs.on('message', (data) => {
    try {
      const msg = JSON.parse(data);

      if (msg.type === 'audio' && streamSid) {
        // ElevenLabs sends audio as base64 — forward to Twilio
        const twilioMsg = JSON.stringify({
          event: 'media',
          streamSid,
          media: { payload: msg.audio?.chunk || msg.audio },
        });
        if (twilioWs.readyState === WebSocket.OPEN) {
          twilioWs.send(twilioMsg);
        }
      }

      if (msg.type === 'interruption' && streamSid) {
        // Tell Twilio to clear buffered audio
        const clearMsg = JSON.stringify({ event: 'clear', streamSid });
        if (twilioWs.readyState === WebSocket.OPEN) {
          twilioWs.send(clearMsg);
        }
      }
    } catch (e) {
      console.error('ElevenLabs message error:', e);
    }
  });

  elevenWs.on('close', () => {
    console.log('ElevenLabs WS closed');
    if (twilioWs.readyState === WebSocket.OPEN) twilioWs.close();
  });

  elevenWs.on('error', (err) => console.error('ElevenLabs WS error:', err));

  // Twilio → ElevenLabs
  twilioWs.on('message', (data) => {
    try {
      const msg = JSON.parse(data);

      if (msg.event === 'start') {
        streamSid = msg.start.streamSid;
        console.log('Stream started:', streamSid);
      }

      if (msg.event === 'media' && elevenWs.readyState === WebSocket.OPEN) {
        // Forward Twilio audio to ElevenLabs
        elevenWs.send(JSON.stringify({
          user_audio_chunk: msg.media.payload,
        }));
      }

      if (msg.event === 'stop') {
        console.log('Stream stopped');
        if (elevenWs.readyState === WebSocket.OPEN) elevenWs.close();
      }
    } catch (e) {
      console.error('Twilio message error:', e);
    }
  });

  twilioWs.on('close', () => {
    console.log('Twilio WS closed');
    if (elevenWs && elevenWs.readyState === WebSocket.OPEN) elevenWs.close();
  });

  twilioWs.on('error', (err) => console.error('Twilio WS error:', err));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Bridge running on port ${PORT}`));
