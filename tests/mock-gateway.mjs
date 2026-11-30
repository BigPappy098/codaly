// Stand-in for an Anthropic-compatible model server (what OpenRouter / Ollama / LM Studio expose).
// Answers /v1/messages (streaming or not) with a fixed reply and records what it was sent.
import http from 'node:http';
const PORT = Number(process.env.MOCK_GW_PORT) || 4798;
const seen = [];
http.createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const url = req.url.split('?')[0];
  if (url === '/__seen') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(seen)); }
  if (url === '/v1/models' || url === '/api/tags') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(url === '/api/tags' ? { models: [{ name: 'mock-model', details: { parameter_size: '1B' } }] } : { data: [{ id: 'mock-model' }] })); }
  if (url === '/v1/messages/count_tokens') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ input_tokens: 42 })); }
  if (url !== '/v1/messages') { res.writeHead(404); return res.end(); }
  const b = JSON.parse(raw || '{}');
  seen.push({ model: b.model, auth: req.headers.authorization || null, xApiKey: req.headers['x-api-key'] || null, stream: !!b.stream, hasThinking: !!b.thinking });
  const text = `MOCK-GATEWAY-OK model=${b.model}`;
  const msg = { id: 'msg_mock', type: 'message', role: 'assistant', model: b.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } };
  if (!b.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ...msg, content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev('message_start', { message: msg });
  ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
  ev('content_block_stop', { index: 0 });
  ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
  ev('message_stop', {});
  res.end();
}).listen(PORT, '127.0.0.1', () => console.log(`mock gateway on :${PORT}`));
