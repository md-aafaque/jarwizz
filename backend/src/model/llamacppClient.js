const { randomUUID } = require('crypto');
const { ACTION_TIERS, TIERS } = require('../guardrails/classifier');
const { hostOf } = require('../guardrails/whitelist');
const { recallRelevant } = require('../memory/store');

// Read on every call: mock mode sets the address after this file is loaded
const llamaUrl = () => (process.env.LLAMACPP_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
// Label sent in the "model" field — llama.cpp serves whatever GGUF it was
// started with and ignores this, so it stays deliberately generic. Set
// LLAMACPP_MODEL in backend/.env if you want it to match your actual model.
const LLAMACPP_MODEL = process.env.LLAMACPP_MODEL || 'local-vlm';
// Informational only — llama-server is started separately with its own --model.
// backend/.env sets the real path; this is just a sane per-platform default.
const MODEL_PATH = process.env.MODEL_PATH || (process.platform === 'win32'
  ? 'C:\\models'
  : require('path').join(require('os').homedir(), 'models'));

const SYSTEM_PROMPT = `You are Jarwizz, a voice-activated AI assistant. Given a user command, create a plan of discrete steps.

ACTION TYPES (use exactly these):
- browser_open: Open a URL. Payload: { "url": "https://..." }
- browser_click: Click an element. Payload: { "selector": "CSS selector", "url": "https://..." }
- browser_type: Type text into a field. Payload: { "selector": "CSS selector", "text": "text to type", "url": "https://..." }
- browser_scroll: Scroll the page. Payload: { "direction": "down|up", "url": "https://..." }
- browser_read: Read page content. Payload: { "url": "https://...", "selector": "optional CSS selector" }
- gmail_read: Read emails. Payload: { "count": 3, "query": "optional search" }
- gmail_draft: Draft an email. Payload: { "to": "email", "subject": "...", "body": "..." }
- gmail_send: Send an email (use only when explicitly asked to send). Payload: { "draft_id": "..." }
- file_create: Create a file. Payload: { "path": "...", "content": "..." }
- file_delete: Delete a file. Payload: { "path": "..." }
- app_open: Open an application. Payload: { "target": "app name" }
- read_screen: Look at the user's screen and describe it. ONLY for "what's on my screen" / "what apps are open" when NO image is attached. If an image is attached, you can SEE it — use answer_question to describe the attached image, not read_screen. Payload: { "query": "what to look for" }
- desktop_click: Click at screen coordinates in a native app. Payload: { "x": 640, "y": 360 }
- desktop_type: Type text into the currently focused window. Payload: { "text": "text to type" }
- answer_question: Answer from knowledge or summarize. Payload: { "source": "llm", "query": "..." }
- job_listing_parse: Parse a job posting URL into structured fields. Payload: { "url": "https://..." }
- job_draft: Draft a tailored cover letter/email for a parsed listing. Payload: { "listing": { "title": "...", "company": "..." } } (listing may be empty {}; the assistant reuses the most recently parsed listing)
- job_application_submit: Submit an application. ALWAYS irreversible — show every field in the approval modal. Payload: { "company": "...", "role": "...", "url": "...", "recipient_email": "...", "cover_letter": "..." }

RISK TIERS (classify every step):
- "read-only": Viewing, reading, searching, answering. Never modifies anything.
- "reversible": Opening sites, scrolling, navigating, drafting emails, typing. Can be undone.
- "irreversible": Sending emails, deleting files, submitting forms. CANNOT be undone. Default when unsure.

RULES:
- When the user asks to search, look up, or find something online, use browser steps to search Google. Do NOT answer from your own knowledge.
- Generic chat like "what can you do", "practically speaking...", "help me" → answer_question (you are the assistant, describe your capabilities), NEVER read_screen.
- Keep steps atomic — one action per step.
- Return ONLY valid JSON, no markdown, no explanation.
- Payloads must be specific. Never return empty payload {}.
- CRITICAL: For CSS selectors in JSON, use SINGLE quotes inside the value (e.g. "selector": "textarea[name='q']"). Never use double quotes inside JSON string values — it breaks JSON parsing.
- Use real CSS selectors that exist on the target page (e.g., textarea[name='q'] for Google search input).

EXAMPLES:

User: "search for AI news"
{"steps":[{"description":"Open Google","action_type":"browser_open","payload":{"url":"https://www.google.com"},"tier":"reversible"},{"description":"Type search query","action_type":"browser_type","payload":{"selector":"textarea[name='q']","text":"AI news","url":"https://www.google.com"},"tier":"reversible"},{"description":"Submit search","action_type":"browser_click","payload":{"selector":"input[name='btnK']","url":"https://www.google.com"},"tier":"reversible"}]}

User: "read my last 5 emails"
{"steps":[{"description":"Read 5 recent emails","action_type":"gmail_read","payload":{"count":5},"tier":"read-only"}]}

User: "draft an email to john@example.com saying meeting tomorrow at 3pm"
{"steps":[{"description":"Draft email to john@example.com","action_type":"gmail_draft","payload":{"to":"john@example.com","subject":"Meeting","body":"Hi John, just wanted to let you know we have a meeting scheduled for tomorrow at 3pm."},"tier":"reversible"}]}

User: "what is on my screen"
{"steps":[{"description":"Read the user's screen","action_type":"read_screen","payload":{"query":"Describe the windows, apps and visible text on screen."},"tier":"read-only"}]}

User: "what is the capital of France"
{"steps":[{"description":"Answer user question","action_type":"answer_question","payload":{"source":"llm","query":"What is the capital of France?"},"tier":"read-only"}]}

User: "search something cool and tell me about it"
{"steps":[{"description":"Open Google","action_type":"browser_open","payload":{"url":"https://www.google.com"},"tier":"reversible"},{"description":"Search for cool facts","action_type":"browser_type","payload":{"selector":"textarea[name='q']","text":"cool interesting facts","url":"https://www.google.com"},"tier":"reversible"},{"description":"Read results","action_type":"browser_read","payload":{"url":"https://www.google.com"},"tier":"read-only"}]}

User: "open youtube and search for lo-fi beats"
{"steps":[{"description":"Open YouTube","action_type":"browser_open","payload":{"url":"https://www.youtube.com"},"tier":"reversible"},{"description":"Search for lo-fi beats","action_type":"browser_type","payload":{"selector":"input#search","text":"lo-fi beats","url":"https://www.youtube.com"},"tier":"reversible"},{"description":"Submit search","action_type":"browser_click","payload":{"selector":"button#search-icon-legacy","url":"https://www.youtube.com"},"tier":"reversible"}]}

User: "parse this job posting https://jobs.example.com/swe and draft an application, then submit it"
{"steps":[{"description":"Parse job posting","action_type":"job_listing_parse","payload":{"url":"https://jobs.example.com/swe"},"tier":"read-only"},{"description":"Draft tailored application","action_type":"job_draft","payload":{"listing":{}},"tier":"reversible"},{"description":"Submit application","action_type":"job_application_submit","payload":{"company":"Example Corp","role":"Software Engineer","url":"https://jobs.example.com/swe","recipient_email":"","cover_letter":""},"tier":"irreversible"}]}`;

const planStep = (action_type, description, payload) => ({
  step_id: randomUUID(), description, action_type, payload, tier: ACTION_TIERS[action_type],
});

/** A plan that only says something. `_reply` is set nowhere else, and never from model output. */
const replyPlan = (text, description = 'Respond to user') => ({
  steps: [planStep('answer_question', description, { source: 'assistant' })],
  _reply: text,
});

const EMAIL_ADDRESS = /[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/;

/**
 * Email commands with a fixed form, planned without the model because it sometimes confuses Gmail
 * with a web page. Returns null for anything else.
 */
function buildGmailPlan(text) {
  const cmd = text.trim().replace(/^(?:(?:hey|okay|ok|please|jarwizz|jarvis|can you|could you|would you)[\s,]+)+/i, '');
  const [, head, body = ''] = cmd.match(/^([\s\S]*?)\b(?:saying|that says|with (?:the )?(?:body|message|text))\s+["']?([\s\S]+?)["']?$/i) || [null, cmd];
  const to = head.match(EMAIL_ADDRESS)?.[0] || '';
  const subject = head.match(/\b(?:subject|titled|about)\s+["']?(.+?)["']?\s*$/i)?.[1] || body.split(/[.!?\n]/)[0].slice(0, 60);
  const draft = () => planStep('gmail_draft', `Draft email to ${to || 'recipient'}`, { to, subject, body });

  if (/^send\b.*\b(?:e-?mail|mail|draft)\b/i.test(head) || (/^e-?mail\b/i.test(head) && (to || body))) {
    if (!to && !body && /^send\s+(?:the|my|that|this)\b/i.test(head)) {
      return { steps: [planStep('gmail_send', 'Send email', { draft_id: 'latest' })] };
    }
    if (!to) return replyPlan('I need the full email address for that. For example: send an email to name@example.com saying hello.');
    if (body) return { steps: [draft(), planStep('gmail_send', 'Send email', {})] };
    // "... to sam@example.com telling them I'm late" is for the model to write
    return head.trim().endsWith(to) ? replyPlan(`What should the email say? For example: send an email to ${to} saying hello.`) : null;
  }
  if (body && /^(?:draft|compose|write)\b.*\b(?:e-?mail|mail)\b/i.test(head) && !/\bsend\b/i.test(cmd)) {
    return { steps: [draft()] }; // without the text, as in "write an email about the heater", the model has to write it
  }
  // Only if that is the whole command: "read my last email and delete the invoice" is for the model
  if (/^(?:read|check|show|list|summari[sz]e|get|give)\b(?:(?!\b(?:and|then)\b)[^.,;:])*\b(?:e-?mails?|mails?|inbox)(?:,? (?:please|now|for me))*[\s.!?]*$/i.test(cmd)) {
    const count = Number(cmd.match(/\d+/)?.[0]) || (/\b(?:last|latest|newest) (?:e-?)?mail\b/i.test(cmd) ? 1 : 3);
    return { steps: [planStep('gmail_read', `Read ${count} recent emails`, { count })] };
  }
  return null;
}

/**
 * Commands about a job link, planned without the model. The posting is always read; a letter is only
 * written, and the application only submitted, if the command asks for it.
 */
function buildJobPlan(text) {
  const url = text.match(/(?:https?|file):\/\/[^\s'"]+/i)?.[0];
  if (!url) return null;
  const words = text.replace(url, ''); // "open https://example.com/jobs" is not about a job
  if (!/\b(?:jobs?|apply|application|posting|careers?|resume|cover letter)\b/i.test(words)) return null;
  const submit = /\b(?:apply|submit|send)\b/i.test(words) && !/\b(?:don['’]?t|do not|without|before)\b.*\b(?:apply|submit|send)/i.test(words);
  const write = submit || /\b(?:draft|write|prepare|create|application|letter)\b/i.test(words);
  const steps = [planStep('job_listing_parse', 'Parse job posting', { url })];
  if (write) steps.push(planStep('job_draft', 'Draft tailored application', { listing: {} }));
  if (submit) steps.push(planStep('job_application_submit', 'Submit application', { company: '', role: '', url, recipient_email: '', cover_letter: '' }));
  return { steps };
}

const CLOCK_WORDS = new Set(('what whats which is it its the a current now right today todays tomorrow tomorrows yesterday yesterdays '
  + 'was will be tell me please do you know can could give of day date time month year are we in and hey jarwizz').split(' '));

/** Answers questions about the date and time from the system clock, because the model gets them wrong */
function clockReply(text) {
  const words = text.toLowerCase().replace(/[^a-z\d\s]/g, '').split(/\s+/).filter(Boolean);
  const asks = pattern => words.some(word => pattern.test(word));
  // Every word has to fit: "what is the weather today" is not a question about the clock
  if (!words.every(word => CLOCK_WORDS.has(word)) || !asks(/^(?:date|time|day|month|year|todays?|tomorrows?|yesterdays?)$/)) return null;
  const at = new Date();
  const time = at.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
  const move = asks(/^tomorrow/) ? 1 : asks(/^yesterday/) ? -1 : 0;
  at.setDate(at.getDate() + move);
  const date = at.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  if (move) return move > 0 ? `Tomorrow is ${date}.` : `Yesterday was ${date}.`;
  return asks(/^time$/) && !asks(/^(?:date|day|month|year)$/) ? `It's ${time}.` : `Today is ${date}, and it's ${time}.`;
}

async function callLlamaCpp(messages, extra = {}) {
  const url = `${llamaUrl()}/v1/chat/completions`;
  const body = {
    model: LLAMACPP_MODEL,
    messages,
    temperature: 0.2,
    stream: false,
    ...extra,
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`llama.cpp API error: ${res.status} ${res.statusText} ${text.slice(0, 200)}`);
  }
  const data = await res.json();
  // llama.cpp (OpenAI compat) -> choices[0].message.content
  // Ollama compat fallback -> message.content or content
  const content = data.choices?.[0]?.message?.content
    || data.message?.content
    || data.content
    || '';
  if (!content) throw new Error('Empty response from model runtime (llama.cpp + Qwen3-VL)');
  return content;
}

// ── Generic completion helpers (used by Phase 10 job-assist, etc.) ──

function repairTruncatedJson(str) {
  let s = str.trim();
  const firstBrace = s.indexOf('{');
  const lastBrace = s.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1) s = s.slice(firstBrace, lastBrace + 1);
  const openBraces = (s.match(/{/g) || []).length;
  const closeBraces = (s.match(/}/g) || []).length;
  const openBrackets = (s.match(/\[/g) || []).length;
  const closeBrackets = (s.match(/\]/g) || []).length;
  if (openBrackets > closeBrackets) s += ']'.repeat(openBrackets - closeBrackets);
  if (openBraces > closeBraces) s += '}'.repeat(openBraces - closeBraces);
  return s;
}

async function complete(messages, opts = {}) {
  return callLlamaCpp(messages, { temperature: opts.temperature ?? 0.3, max_tokens: opts.max_tokens ?? 1024, ...opts });
}

function parseJson(content) {
  try {
    return JSON.parse(content);
  } catch {
    let fixed = content;
    const jsonMatch = fixed.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (jsonMatch) fixed = jsonMatch[1];
    try {
      return JSON.parse(fixed);
    } catch {
      const repaired = repairTruncatedJson(fixed);
      return JSON.parse(repaired);
    }
  }
}

async function completeJson(messages, opts = {}) {
  const content = await complete(messages, opts);
  return parseJson(content);
}

/**
 * Fast-path complexity classifier — single 32-token LLM call, stays in VRAM.
 * Returns { tier:0-3, needsVision, needsTools, needsVerify } in ~80-120ms.
 * Tier 0: chat (no tools), 1: single tool, 2: multi-step, 3: verify/retry.
 */
async function classifyComplexity(text, hasImage) {
  const lower = text.toLowerCase().trim();
  // Regex fast path (no LLM) for obvious cases
  if (/^(hi|hello|hey|thanks|thank you|bye|goodbye)\b/.test(lower) && lower.split(/\s+/).length <= 4) {
    return { tier: 0, needsVision: false, needsTools: false, needsVerify: false };
  }
  if (hasImage && /(describe|what.*see|image|photo|picture)/.test(lower)) {
    return { tier: 1, needsVision: true, needsTools: false, needsVerify: false };
  }
  if (/(list.*prompt|previous prompts|what did i say)/.test(lower)) {
    return { tier: 0, needsVision: false, needsTools: false, needsVerify: false };
  }
  // Tiny LLM call for ambiguous cases — 32 tokens, temp 0.1
  try {
    const prompt = `Classify the user request into tier 0-3. Tier 0=chat/repeat (no tools), 1=single tool (one action), 2=multi-step (2-3 actions), 3=complex (needs verification/retry). HasImage=${hasImage}. Text: "${text.slice(0, 200)}" Reply ONLY JSON {"tier":0,"needsVision":false,"needsTools":false,"needsVerify":false}`;
    const raw = await callLlamaCpp([{ role: 'user', content: prompt }], { temperature: 0.1, max_tokens: 32 });
    const j = JSON.parse(raw.match(/\{[^}]+\}/)?.[0] || '{}');
    if (typeof j.tier === 'number' && j.tier >= 0 && j.tier <= 3) {
      // Strict: no vision without an actual attached image, even if LLM says so
      if (!hasImage) j.needsVision = false;
      return { tier: j.tier, needsVision: !!j.needsVision, needsTools: !!j.needsTools, needsVerify: !!j.needsVerify };
    }
  } catch {}
  // Fallback heuristics
  const words = lower.split(/\s+/).length;
  const hasToolWords = /(search|open|find|replace|type|click|screen|app|file|email|image)/.test(lower);
  if (!hasToolWords) return { tier: 0, needsVision: false, needsTools: false, needsVerify: false };
  if (words > 12 || lower.includes(' and ') || lower.includes(' then ')) return { tier: 3, needsVision: hasImage, needsTools: true, needsVerify: true };
  if (words > 6) return { tier: 2, needsVision: hasImage, needsTools: true, needsVerify: false };
  const result = { tier: 1, needsVision: hasImage, needsTools: true, needsVerify: false };
  // HARD GUARD: never enable vision without an actual attached image
  if (!hasImage) result.needsVision = false;
  return result;
}

async function generatePlan(commandText, memoryContext = '', conversationContext = '', attachments = []) {
  const lowerCmd = commandText.toLowerCase().trim();

  // 1. GREETINGS (fast, no LLM)
  const greetings = {
    hello: 'Hello! How can I help you today?',
    hi: 'Hey there! What can I do for you?',
    hey: 'Hey! What would you like me to do?',
    'good morning': 'Good morning! How can I assist you?',
    'good afternoon': 'Good afternoon! What can I help with?',
    'good evening': 'Good evening! How can I help?',
    thanks: "You're welcome! Let me know if you need anything else.",
    thank: "You're welcome!",
    'thank you': "You're welcome! Happy to help.",
    bye: 'Goodbye! Have a great day.',
    goodbye: 'Goodbye! Come back anytime.',
  };
  if (Object.hasOwn(greetings, lowerCmd)) return replyPlan(greetings[lowerCmd]);

  // Loose greeting match — "hello there", "hey there", "hi everyone", etc.
  // avoid sending chit-chat to the model (which can emit malformed plans -> 500)
  const GREETING_WORDS = new Set(['hello', 'hi', 'hey', 'greetings', 'yo', 'sup', 'howdy', 'hiya']);
  const GREETING_FILLER = new Set(['there', 'everyone', 'all', 'you', 'ya', '']);
  const gTok = lowerCmd.replace(/[?!.,]/g, '').split(/\s+/).filter(Boolean);
  if (gTok.length <= 4 && gTok.every(t => GREETING_WORDS.has(t) || GREETING_FILLER.has(t))) {
    return replyPlan('Hello! How can I help you today?');
  }

  // 2. Email and job commands with a fixed form. First, because what they say may contain "today".
  const fixedPlan = buildGmailPlan(commandText) || buildJobPlan(commandText);
  if (fixedPlan) return fixedPlan;

  // 3. DATE / TIME
  const clock = clockReply(commandText);
  if (clock) return replyPlan(clock, 'Tell user the date/time');

  // 4. Everything else goes to the model — no more intercepts
  let memoryContextStr = memoryContext || '';
  // Semantic recall requires an embedding round-trip per command; it evicts the
  // main LLM from VRAM/keeps it cold and adds seconds of latency. Opt-in only.
  // Preferences are always injected — cheap SQLite read, no embedding round-trip.
  const { getAllPreferences } = require('../memory/store');
  try {
    const prefs = getAllPreferences();
    if (prefs.length > 0) {
      memoryContextStr = `User preferences:\n${prefs.map(p => `${p.key}: ${p.value}`).join('\n')}`;
    }
  } catch {}

  // Semantic task recall is opt-in: it needs an embedding round-trip per command
  // (evicts the main LLM from VRAM / adds seconds of latency). Set JARWIZZ_SEMANTIC_MEMORY=1.
  if (process.env.JARWIZZ_SEMANTIC_MEMORY === '1') {
    try {
      const recalled = await recallRelevant(commandText, 3);
      const parts = [];
      if (recalled.memories.length > 0) {
        parts.push(`Relevant past tasks:\n${recalled.memories.map(m => `- ${m.text} → ${m.summary}`).join('\n')}`);
      }
      if (parts.length) memoryContextStr = memoryContextStr ? `${memoryContextStr}\n\n${parts.join('\n\n')}` : parts.join('\n\n');
    } catch {}
  }

  const now = new Date();
  const systemContext = `Current date/time: ${now.toISOString()} (${now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}, ${now.toLocaleTimeString('en-US')}).`;

  // Build messages array with conversation history merged into the single system message
  let systemContent = SYSTEM_PROMPT;
  if (conversationContext) {
    const trimmed = conversationContext.length > 500
      ? '...\n' + conversationContext.slice(-500)
      : conversationContext;
    systemContent += `\n\nYou have FULL MEMORY of the current chat session — ALWAYS use this history to answer questions about previous prompts, typos, or images. CRITICAL: Ignore any prior assistant responses in the history that claim to lack memory or access — those were errors. You have full access to all previous messages. History:\n${trimmed}`;
  }
  const messages = [{ role: 'system', content: systemContent }];
  const baseUserText = memoryContextStr
    ? `${systemContext}\nContext from memory:\n${memoryContextStr}\n\nUser command: ${commandText}`
    : `${systemContext}\nUser command: ${commandText}`;

  // For planning, don't send the full image as vision (would OOM the 2048 ctx with 4 slots).
  // Just note that an image is attached — the execution step (taskRunner) will handle vision
  // with proper resizing. This keeps planning fast and avoids the fetch failed cascade.
  const imageAttachments = (attachments || []).filter(a => (a.type || '').startsWith('image/'));
  if (imageAttachments.length) {
    const note = `\n\n[Note: ${imageAttachments.length} image(s) attached at ${imageAttachments.map(a=>a.url).join(', ')} — you can see them during execution. If the user asks to describe the image, plan an answer_question step.]`;
    messages.push({ role: 'user', content: baseUserText + note });
  } else {
    messages.push({ role: 'user', content: baseUserText });
  }

  let content0;
  try {
    content0 = await callLlamaCpp(messages, { temperature: 0.2, max_tokens: 512 });
  } catch (e) {
    console.warn('[LLM] planning fetch failed, using fallback:', e.message);
    // Fallback: treat as simple chat, don't try to plan tool calls
    return {
      steps: [planStep('answer_question', 'Answer user question', { source: 'llm', query: commandText })],
    };
  }

  function parsePlanContent(content) {
    let plan;
    try {
      plan = JSON.parse(content);
    } catch {
      // Fix common model JSON errors: unescaped quotes in CSS selectors
      // e.g. {"selector":"input[name="q"]} → {"selector":"input[name='q']}
      // (the value ends at the first quote followed by a comma or closing brace)
      let fixed = content.replace(/"(selector|target)"\s*:\s*"(.*?)"(?=\s*[,}])/gs,
        (_, key, value) => `"${key}": "${value.replace(/\\?"/g, "'")}"`);

      // Also try: extract JSON from markdown code blocks
      const jsonMatch = fixed.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (jsonMatch) fixed = jsonMatch[1];

      try {
        plan = JSON.parse(fixed);
      } catch {
        // Try repairing truncated JSON (missing closing } / ])
        const repaired = repairTruncatedJson(fixed);
        plan = JSON.parse(repaired);
      }
    }
    if (!plan.steps || !Array.isArray(plan.steps)) {
      throw new Error(`Model output missing 'steps' array: ${content}`);
    }
    return plan;
  }

  // Retry once — covers transient llama.cpp dropouts (fetch failed) and the
  // occasional truncated-plan JSON. Second attempt varies temperature.
  let plan;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const content = attempt === 0
        ? content0
        : await callLlamaCpp(messages, { temperature: 0.45, max_tokens: 512 });
      plan = parsePlanContent(content);
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      console.error(`[LLM] plan attempt ${attempt + 1} failed: ${e.message}`);
    }
  }
  if (lastErr || !plan.steps.length) {
    // Graceful fallback instead of a hard 500 — keeps the voice flow alive
    console.error(`[LLM] no usable plan: ${lastErr?.message || 'it has no steps'}`);
    return replyPlan("Sorry, I didn't catch that clearly. Could you rephrase?", 'Ask user to rephrase');
  }

  // Take only the steps, and rebuild each from the fields we know. Ids, flags and whatever else the
  // model adds are dropped, because they could switch something off further down. What needs
  // approval is not decided here but in guardrails/classifier.js.
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  plan = {
    steps: plan.steps.filter(isObject).map(({ description, action_type, payload, tier }) => ({
      step_id: randomUUID(),
      description: String(description || 'Unnamed step'),
      action_type: String(action_type),
      payload: isObject(payload) ? payload : {},
      tier: TIERS.includes(tier) ? tier : ACTION_TIERS[action_type],
    })),
  };

  // Reading the screen takes its own screenshot and needs no attachment. It only must not stand in
  // for a picture that is missing: "describe this photo" is not about the screen.
  if (!imageAttachments.length && /\b(?:image|picture|photo)s?\b/i.test(commandText) && !/\bscreen\b/i.test(commandText)) {
    for (const step of plan.steps) {
      if (step.action_type === 'read_screen') Object.assign(step, planStep('answer_question', 'Answer user question', { source: 'llm', query: commandText }));
    }
  }

  for (const step of plan.steps) {
    if (!ACTION_TIERS[step.action_type]) {
      Object.assign(step, planStep('answer_question', step.description, { source: 'llm', query: step.description }));
      continue;
    }
    // Repair selectors mangled by JSON quoting issues (e.g. "ytd-video-renderer[truncated=")
    for (const key of ['selector', 'target']) {
      const sel = step.payload[key];
      if (typeof sel === 'string') {
        let cleaned = sel.trim().replace(/['"]+$/, '');
        const open = (cleaned.match(/\[/g) || []).length;
        const close = (cleaned.match(/\]/g) || []).length;
        if (open !== close) cleaned = cleaned.substring(0, cleaned.indexOf('['));
        if (!cleaned.trim()) delete step.payload[key];
        else step.payload[key] = cleaned;
      }
    }
  }

  // Post-process: Gmail in the browser becomes the Gmail API (safety net)
  for (const step of plan.steps) {
    if (hostOf(step.payload.url) !== 'mail.google.com') continue;
    const desc = step.description.toLowerCase();
    if (step.action_type === 'browser_read') {
      Object.assign(step, planStep('gmail_read', step.description, { count: 3 }));
    } else if (step.action_type === 'browser_type' && /draft|compose|write/.test(desc)) {
      const to = commandText.match(EMAIL_ADDRESS)?.[0] || '';
      Object.assign(step, planStep('gmail_draft', step.description, { to, subject: 'Draft', body: step.payload.text || '' }));
    } else if (desc.includes('send') && (step.action_type === 'browser_click' || step.action_type === 'browser_open')) {
      Object.assign(step, planStep('gmail_send', step.description, {}));
    }
  }

  // Post-process: ensure Google search has submit step
  // browser_type auto-presses Enter on search pages, so remove redundant click steps
  for (const step of plan.steps) {
    if (step.action_type === 'browser_click') {
      const sel = (step.payload?.selector || '').toLowerCase();
      const url = (step.payload?.url || '').toLowerCase();
      const desc = (step.description || '').toLowerCase();
      // Remove clicks that are clearly "submit search" on Google/Bing/DuckDuckGo
      const isSearchSubmit = (sel.includes('btnk') || sel.includes('submit') || desc.includes('submit'))
        && (url.includes('google') || url.includes('bing') || url.includes('duckduckgo'));
      // Also remove any click that follows a type on Google (type already auto-submits)
      const isAfterGoogleType = plan.steps.some(s =>
        s.action_type === 'browser_type' && (s.payload?.url || '').includes('google')
      ) && (url.includes('google') || desc.includes('search'));
      if (isSearchSubmit || isAfterGoogleType) {
        step.action_type = '_skip';
      }
    }
  }
  plan.steps = plan.steps.filter(s => s.action_type !== '_skip');

  return plan;
}

/**
 * Describe what's on a screenshot via the same model/runtime.
 * Qwen3-VL handles vision natively — one model, one endpoint, no separate vision service.
 * @param {Buffer} imageBuffer - PNG/JPEG bytes
 * @param {string} prompt - e.g. "Describe what's visible in one sentence." or "Where is the Save button?"
 * @returns {Promise<string>} description text
 */
async function describeScreen(imageBuffer, prompt = "Describe what's visible on this screen in one paragraph — list windows, buttons, and any text you can read.") {
  if (!imageBuffer || !imageBuffer.length) throw new Error('describeScreen: empty imageBuffer');
  const b64 = imageBuffer.toString('base64');
  // Infer mime; default png — llama.cpp's OpenAI compat accepts data URL
  const mime = b64.startsWith('/9j/') ? 'image/jpeg' : 'image/png';
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } },
      ],
    },
  ];
  const content = await callLlamaCpp(messages, { temperature: 0.2, max_tokens: 512 });
  return content.trim();
}

module.exports = { generatePlan, describeScreen, complete, completeJson, parseJson, classifyComplexity, MODEL_PATH };
