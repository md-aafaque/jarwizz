const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');
const { WebSocketServer } = require('ws');
const { MOCK, TEMP_DIR, DATA_DIR } = require('./config'); // also loads .env, so it comes before the modules below

const { generatePlan } = require('./model/llamacppClient');
const { requestStop, stopSignal, runPlan, approveStep, rejectStep, shutdown } = require('./orchestrator/taskRunner');
const { readLogs } = require('./guardrails/logger');
const { addToWhitelist, loadWhitelist } = require('./guardrails/whitelist');
const { initGmail, getAuthUrl, completeAuth, isMockMode } = require('./integrations/gmail/client');
const { setPreference, getPreference, getAllPreferences, deletePreference, getRecentTasks, closeDb, listChats, createChat, getChat, renameChat, deleteChat, addMessage, getRecentMessages, getJobProfile, setJobProfile, listApplications } = require('./memory/store');

/**
 * Only pages and programs on this computer may use the backend. Otherwise any website open in your
 * browser could send commands, or approve them. Browsers name the asking site in the Origin header,
 * and a site that points its own domain at 127.0.0.1 is given away by the Host header.
 */
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i;
const isLocal = ({ headers: { host, origin } }) =>
  LOCAL_HOST.test(host) && (origin === undefined || (origin.startsWith('http://') && LOCAL_HOST.test(origin.slice(7))));

const app = express();
app.use((req, res, next) => (isLocal(req) ? next() : res.status(403).json({ error: 'Only this computer can use Jarwizz' })));
app.use(express.json({ limit: '25mb' }));

// Pull human-readable text out of a step result's output so we can echo the
// real outcome into the chat/TTS instead of a robotic summary
function extractStepText(r) {
  const o = r && r.output;
  if (!o) return null;
  if (typeof o === 'string') return o;
  if (o.text) return o.text;
  if (o.content) return o.content;
  if (Array.isArray(o.emails)) return o.emails.slice(0, 5).map(e => `• ${e.subject || '(no subject)'} — ${e.from || ''}`).join('\n');
  return null;
}
function buildReply(_reply, results) {
  if (_reply) return _reply;
  const ans = (results || []).find(r => r.action_type === 'answer_question' && r.output?.text);
  if (ans) return ans.output.text;
  const hasOutput = (results || []).some(r => r.status === 'completed' && extractStepText(r));
  if (hasOutput) return "Done — I've put the details in the chat.";
  return null;
}

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: '/ws',
  // The packaged orb window is a local file, so its origin is file://
  verifyClient: ({ req }) => isLocal(req) || (req.headers.origin === 'file://' && LOCAL_HOST.test(req.headers.host)),
});

// Track connected WebSocket clients
const clients = new Set();
let lastPendingApproval = null;

wss.on('connection', (ws) => {
  clients.add(ws);
  if (lastPendingApproval) {
    ws.send(JSON.stringify({ event: 'pending_approval', data: lastPendingApproval }));
  }
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.event === 'voice_state' || msg.event === 'user_message') {
        broadcast(msg.event, msg.data || {});
      }
    } catch {}
  });
  ws.on('close', () => clients.delete(ws));
});

function broadcast(event, data) {
  const message = JSON.stringify({ event, data });
  for (const client of clients) {
    if (client.readyState === 1) {
      client.send(message);
    }
  }
  // Track pending approval so new WS clients can receive it
  if (event === 'pending_approval') lastPendingApproval = data;
  if (event === 'step_approved' || event === 'step_rejected') lastPendingApproval = null;
}

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'jarwizz-backend', gmail: isMockMode() ? 'mock' : 'connected', mock: MOCK });
});

const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
app.post('/upload', (req, res) => {
  const attachments = Array.isArray(req.body.attachments) ? req.body.attachments : [];
  const saved = [];
  for (const att of attachments) {
    if (!att || !att.data) continue;
    try {
      const buf = Buffer.from(att.data, 'base64');
      const ext = (att.name?.split('.').pop() || 'bin').slice(0, 8);
      const fname = `${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`;
      fs.writeFileSync(path.join(UPLOAD_DIR, fname), buf);
      saved.push({ name: att.name || fname, type: att.type || 'application/octet-stream', url: `/uploads/${fname}` });
    } catch (e) { console.error('[UPLOAD] failed', e.message); }
  }
  res.json({ attachments: saved });
});
app.use('/uploads', express.static(UPLOAD_DIR));

app.post('/command', async (req, res) => {
  const { text } = req.body;

  if (!text || typeof text !== 'string') {
    return res.status(400).json({ error: 'Missing or invalid "text" field' });
  }

  try {
    console.log(`[COMMAND] "${text}"`);
    broadcast('user_message', { chat_id: null, content: text, attachments: [] });
    const isStopped = stopSignal();
    const plan = await generatePlan(text);
    console.log(`[PLAN] ${plan.steps.length} step(s):`);
    plan.steps.forEach((s, i) => { console.log(`  ${i + 1}. [${s.tier}] ${s.description}`); });

    plan._originalCommand = text;
    const { task_id, results, _reply } = await runPlan(plan, broadcast, isStopped);
    let reply = buildReply(_reply, results);
    if (reply) broadcast('conversational_reply', { text: reply, command: text });
    res.json({ task_id, plan, results, reply });
  } catch (err) {
    console.error('[ERROR]', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/stop', (req, res) => {
  requestStop();
  lastPendingApproval = null;
  processingChats.clear();
  console.log('[STOP] Kill switch triggered');
  broadcast('stop', { message: 'All tasks stopped' });
  res.json({ status: 'stopped' });
});

app.post('/approve/:stepId', (req, res) => {
  const { stepId } = req.params;
  const success = approveStep(stepId);
  if (success) {
    broadcast('step_approved', { step_id: stepId });
    res.json({ status: 'approved', step_id: stepId });
  } else {
    res.status(404).json({ error: 'No pending approval found for this step_id' });
  }
});

app.post('/reject/:stepId', (req, res) => {
  const { stepId } = req.params;
  const success = rejectStep(stepId);
  if (success) {
    broadcast('step_rejected', { step_id: stepId });
    res.json({ status: 'rejected', step_id: stepId });
  } else {
    res.status(404).json({ error: 'No pending approval found for this step_id' });
  }
});

app.get('/logs', (req, res) => {
  res.json(readLogs());
});

app.get('/whitelist', (req, res) => {
  res.json(loadWhitelist());
});

app.get('/gmail/auth-url', (req, res) => {
  try {
    res.json({ url: getAuthUrl() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/gmail/callback', async (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'Missing auth code' });
  try {
    await completeAuth(code);
    res.json({ status: 'connected' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Preferences ──
app.get('/preferences', (req, res) => {
  res.json(getAllPreferences());
});

app.get('/preferences/:key', (req, res) => {
  const value = getPreference(req.params.key);
  if (value === null) return res.status(404).json({ error: 'Not found' });
  res.json({ key: req.params.key, value });
});

app.post('/preferences', (req, res) => {
  const { key, value } = req.body;
  if (!key || value === undefined) return res.status(400).json({ error: 'Missing key or value' });
  setPreference(key, value);
  res.json({ status: 'set', key, value });
});

app.delete('/preferences/:key', (req, res) => {
  deletePreference(req.params.key);
  res.json({ status: 'deleted', key: req.params.key });
});

// ── Phase 10: Job-seeker profile + applications ──
app.get('/job/profile', (req, res) => {
  res.json(getJobProfile());
});

app.post('/job/profile', (req, res) => {
  const { key, value } = req.body;
  if (!key || value === undefined) return res.status(400).json({ error: 'Missing key or value' });
  setJobProfile(key, value);
  res.json({ status: 'set', key, value });
});

app.get('/job/applications', (req, res) => {
  res.json(listApplications());
});

// ── Memory / Task History ──
app.get('/memory/history', (req, res) => {
  const limit = parseInt(req.query.limit) || 10;
  res.json(getRecentTasks(limit));
});

app.post('/whitelist', (req, res) => {
  const { domain } = req.body;
  if (!domain) return res.status(400).json({ error: 'Missing domain' });
  try {
    res.json({ status: 'added', domain: addToWhitelist(domain) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── Chats ──
app.get('/chats', (req, res) => {
  res.json(listChats());
});

app.post('/chats', (req, res) => {
  const { title } = req.body;
  res.json(createChat(title));
});

app.get('/chats/:id', (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: 'Chat not found' });
  res.json(chat);
});

app.patch('/chats/:id', (req, res) => {
  const { title } = req.body;
  if (!title) return res.status(400).json({ error: 'Missing title' });
  const chat = renameChat(req.params.id, title);
  if (!chat) return res.status(404).json({ error: 'Chat not found' });
  res.json(chat);
});

app.delete('/chats/:id', (req, res) => {
  deleteChat(req.params.id);
  res.json({ status: 'deleted' });
});

const processingChats = new Set();

// Chat-aware command endpoint — injects conversation history + attachments
app.post('/chats/:id/command', async (req, res) => {
  const { text } = req.body;
  const chatId = req.params.id;

  if (!text || typeof text !== 'string') {
    return res.status(400).json({ error: 'Missing or invalid "text" field' });
  }

  const chat = getChat(chatId);
  if (!chat) return res.status(404).json({ error: 'Chat not found' });

  if (processingChats.has(chatId)) {
    return res.status(409).json({ error: 'Another command is already running in this chat. Please wait or press Stop.' });
  }
  processingChats.add(chatId);
  const isStopped = stopSignal();

  const attachments = Array.isArray(req.body.attachments) ? req.body.attachments : [];
  addMessage(chatId, 'user', text, attachments.length ? { attachments } : null);

  if (chat.messages.length === 0) {
    const shortTitle = text.length > 40 ? text.substring(0, 40) + '...' : text;
    renameChat(chatId, shortTitle);
  }

  broadcast('user_message', { chat_id: chatId, content: text, attachments });

  try {
    console.log(`[CHAT:${chatId}] "${text}"`);
    const history = getRecentMessages(chatId, 20);
    // Filter out polluted prior broken responses that claimed no memory — otherwise model repeats them
    const cleanHistory = history.filter(m => {
      if (m.role !== 'assistant') return true;
      const c = (m.content || '').toLowerCase();
      return !(
        c.includes("don't have access") ||
        c.includes('can only respond to') ||
        c.includes("lack memory") ||
        c.includes('no access to the user')
      );
    });
    let conversationContext = cleanHistory
      .filter(m => m.role !== 'system')
      .map(m => `${m.role === 'user' ? 'User' : 'Jarwizz'}: ${m.content}`)
      .join('\n');
    if (attachments.length) {
      const attNote = attachments.map(a => `- ${a.name} (${a.type}) at ${a.url}`).join('\n');
      conversationContext += `\n\nThe user attached these files:\n${attNote}\nIf an image was attached and the command relates to it, describe or use it.`;
    }

    // Collect all historical image attachments for vision recall (must be before classifyComplexity)
    const historyImages = history.flatMap(m => (m.attachments || []).filter(a => (a.type || '').startsWith('image/')));
    // Fast-path classifier: tier 0-3, ~80ms, decides depth before full planning
    const { classifyComplexity } = require('./model/llamacppClient');
    const hasImageNow = attachments.some(a => (a.type || '').startsWith('image/'));
    const hasImageHistory = historyImages.some(a => (a.type || '').startsWith('image/'));
    const lowerForClassify = text.toLowerCase();
    const hasImage = hasImageNow || (hasImageHistory && lowerForClassify.includes('previous') && lowerForClassify.includes('image'));
    const classification = await classifyComplexity(text, hasImage);
    console.log(`[CLASSIFY] tier=${classification.tier} vision=${classification.needsVision} tools=${classification.needsTools} verify=${classification.needsVerify}`);
    // Tier 0 direct chat already handled via generatePlan's greeting shortcut, but list prompts is Tier 0 with direct recall
    // Direct memory recall for pure list queries and "what did I just ask" — bypass LLM which hallucinates no-access
    const lowerText = text.toLowerCase();
    const isListQuery = (lowerText.includes('list') && lowerText.includes('prompt')) || lowerText.includes('previous prompts') || lowerText.includes('what did i say') || lowerText.includes('what did i just send') || lowerText.includes('what did i just ask') || lowerText.includes('what i just asked') || (lowerText.includes('previous to this') && lowerText.includes('what')) || (lowerText.includes('typo') && lowerText.includes('previous')) || (lowerText.includes('previous') && lowerText.includes('asked you'));
    const isImageHistoryQuery = lowerText.includes('describe') && lowerText.includes('previous') && lowerText.includes('image');
    if (classification.tier === 0 && isListQuery && !isImageHistoryQuery) {
      const userPrompts = history.filter(m => m.role === 'user').map(m => m.content);
      const reply = userPrompts.length
        ? `Here are your previous prompts in this session:\n${userPrompts.map((p,i) => `${i+1}. ${p}`).join('\n')}`
        : 'No previous prompts yet in this session.';
      const fakePlan = { steps: [{ step_id: `list-${Date.now()}`, description: 'List previous prompts', action_type: 'answer_question', payload: { query: text }, tier: 'read-only' }], _originalCommand: text };
      addMessage(chatId, 'assistant', reply, { task_id: fakePlan.steps[0].step_id });
      broadcast('plan_created', { plan: fakePlan, chat_id: chatId });
      broadcast('step_completed', { step_id: fakePlan.steps[0].step_id, task_id: fakePlan.steps[0].step_id, status: 'completed', chat_id: chatId, description: fakePlan.steps[0].description });
      broadcast('conversational_reply', { text: reply, command: text, chat_id: chatId });
      broadcast('plan_finished', { task_id: fakePlan.steps[0].step_id, total: 1, chat_id: chatId });
      return res.json({ task_id: fakePlan.steps[0].step_id, plan: fakePlan, results: [{ status: 'completed', output: { text: reply } }], reply, chat_id: chatId });
    }

    // For image history queries, use the historical image as the attachment for vision
    let effectiveAttachments = attachments;
    const lowerForImage = text.toLowerCase();
    const isImageHistoryQuery2 = lowerForImage.includes('previous') && lowerForImage.includes('image') && historyImages.length;
    if (isImageHistoryQuery2 && !effectiveAttachments.length) {
      effectiveAttachments = historyImages.slice(0, 1);
      console.log(`[HISTORY] Using previous image ${effectiveAttachments[0].url} for vision`);
    }

    const plan = await generatePlan(text, '', conversationContext, effectiveAttachments);
    console.log(`[PLAN] ${plan.steps.length} step(s):`);
    plan.steps.forEach((s, i) => { console.log(`  ${i + 1}. [${s.tier}] ${s.description}`); });

    plan._conversationContext = conversationContext;
    if (effectiveAttachments.length) plan._attachments = effectiveAttachments;
    if (historyImages.length) plan._historyAttachments = historyImages;
    plan._chatId = chatId;
    plan._needsVerify = classification.needsVerify;
    plan._tier = classification.tier;

    plan._originalCommand = text;
    const { task_id, results, _reply } = await runPlan(plan, broadcast, isStopped);

    let reply = buildReply(_reply, results);
    if (reply) {
      addMessage(chatId, 'assistant', reply, { task_id, results: results?.map(r => ({ action_type: r.action_type, status: r.status })) });
      broadcast('conversational_reply', { text: reply, command: text, chat_id: chatId });
    } else {
      const detail = (results || []).map(extractStepText).filter(Boolean).sort((a,b)=>b.length-a.length)[0];
      if (detail) {
        addMessage(chatId, 'assistant', detail, { task_id });
        broadcast('conversational_reply', { text: detail, command: text, chat_id: chatId });
        reply = detail;
      }
    }

    res.json({ task_id, plan, results, reply, chat_id: chatId });
  } catch (err) {
    console.error('[CHAT ERROR]', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    processingChats.delete(chatId);
    broadcast('plan_finished', { chat_id: chatId });
  }
});

// ── Static: serve screenshots ──
app.use('/screenshots', express.static(path.join(DATA_DIR, 'screenshots')));

let mockModel = null;

/** Start listening (port 0 picks a free one). Resolves with the address and, in mock mode, the fake model. */
async function start(port = process.env.PORT || 4000) {
  if (MOCK) {
    mockModel = await require('./mock/model').startMockModel();
    process.env.LLAMACPP_URL = mockModel.url;
  }
  await initGmail();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { ...server.address(), mockModel };
}

async function stop() {
  requestStop();
  for (const client of clients) client.terminate();
  server.closeAllConnections();
  server.close();
  if (mockModel) mockModel.close();
  await shutdown();
  closeDb();
  if (TEMP_DIR) fs.rmSync(TEMP_DIR, { recursive: true, force: true });
}

if (require.main === module) {
  start().then(({ port }) => {
    console.log(`Jarwizz backend running on port ${port}${MOCK ? ` in MOCK mode (nothing is real, data in ${DATA_DIR})` : ''}`);
  }).catch((err) => {
    console.error(`[ERROR] Could not start: ${err.message}`);
    process.exit(1);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { await stop(); process.exit(0); });
}

module.exports = { start, stop };
