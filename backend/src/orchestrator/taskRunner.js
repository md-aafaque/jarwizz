const { randomUUID } = require('crypto');
const { classifyPlan } = require('../guardrails/classifier');
const { logAction } = require('../guardrails/logger');
const { enforceDomainWhitelist } = require('../guardrails/whitelist');
const { chooseChannel } = require('../router/chooseChannel');
const { executeBrowserAction } = require('../automation/browser/handlers');
const { closeBrowser } = require('../automation/browser/playwrightRunner');
const { readRecentEmails, draftEmail, sendEmail } = require('../integrations/gmail/client');
const { storeTaskHistory } = require('../memory/store');
const { MOCK, DATA_DIR } = require('../config');
const { performMockAction } = require('../mock/actions');

let stopFlag = false;
const pendingApprovals = new Map();

function requestStop() {
  stopFlag = true;
  // Resolve any awaited approvals so runPlan doesn't hang forever after /stop
  for (const [stepId, pending] of pendingApprovals) {
    pending.resolve('stopped');
    pendingApprovals.delete(stepId);
  }
}
function resetStop() { stopFlag = false; }
function isStopped() { return stopFlag; }

function cancelPendingApprovals() {
  for (const [stepId, pending] of pendingApprovals) {
    pending.resolve('stopped');
    pendingApprovals.delete(stepId);
  }
}

function requestApproval(step) {
  return new Promise((resolve) => { pendingApprovals.set(step.step_id, { resolve }); });
}

function approveStep(stepId) {
  const pending = pendingApprovals.get(stepId);
  if (pending) { pending.resolve('approved'); pendingApprovals.delete(stepId); return true; }
  return false;
}

function rejectStep(stepId) {
  const pending = pendingApprovals.get(stepId);
  if (pending) { pending.resolve('rejected'); pendingApprovals.delete(stepId); return true; }
  return false;
}

/**
 * Execute a single step via the appropriate channel.
 */
async function executeStep(step, sharedPages, conversationContext) {
  const channel = chooseChannel(step);

  // Mock mode never opens a browser, touches the desktop or loads a page
  if (MOCK && (channel === 'browser' || channel === 'desktop' || step.action_type === 'job_listing_parse')) {
    return { channel, output: performMockAction(step), screenshotBefore: null, screenshotAfter: null };
  }

  if (channel === 'browser') {
    const domain = (step.payload?.url || step.payload?.target || 'default').replace(/^(https?:\/\/)?(www\.)?/, '').split('/')[0];
    if (!sharedPages[domain]) {
      const { newPage } = require('../automation/browser/playwrightRunner');
      sharedPages[domain] = await newPage();
    }
    const result = await executeBrowserAction(step.action_type, step.payload || {}, sharedPages[domain]);
    return { channel, ...result };
  }

  if (channel === 'api') {
    const p = step.payload || {};
    switch (step.action_type) {
      case 'gmail_read': {
        const emails = await readRecentEmails(p.count || 3);
        return { channel, output: { emails }, screenshotBefore: null, screenshotAfter: null };
      }
      case 'gmail_draft': {
        const draft = await draftEmail(p.to, p.subject, p.body);
        return { channel, output: { draft }, screenshotBefore: null, screenshotAfter: null };
      }
      case 'gmail_send': {
        const sent = await sendEmail(p.draft_id);
        return { channel, output: { sent }, screenshotBefore: null, screenshotAfter: null };
      }
      default:
        return { channel, output: { simulated: true }, screenshotBefore: null, screenshotAfter: null };
    }
  }

  if (channel === 'llm') {
    const p = step.payload || {};
    const LLAMACPP_URL = process.env.LLAMACPP_URL || 'http://127.0.0.1:8080';
    const LLAMACPP_MODEL = process.env.LLAMACPP_MODEL || 'local-vlm';

    // Inject stored preferences so questions like "what is my email" recall from memory
    let prefContext = '';
    try {
      const { getAllPreferences } = require('../memory/store');
      const prefs = getAllPreferences();
      if (prefs.length > 0) {
        prefContext = `\n\nUser's stored information (authoritative — use it to answer personal questions):\n${prefs.map(pr => `${pr.key}: ${pr.value}`).join('\n')}`;
      }
    } catch {}

    // Build messages — first-person, direct to user, with clear identity separation and full history
    let systemContent = 'You are Jarwizz, a friendly voice assistant. Speak as "I" directly to the user, first-person, concise and helpful. Never describe what "the user" or "you" should do in third person — answer as yourself. Example: user asks "what is the best thing you can help with?" -> answer "I can help you with ..." not "You can help the user...". Max 2-3 sentences unless they ask for a list. If stored user info is provided, it is about the USER, not you.';
    systemContent += prefContext;
    if (conversationContext) {
      const trimmed = conversationContext.length > 1200 ? '...\n' + conversationContext.slice(-1200) : conversationContext;
      systemContent += `\n\nYou have full memory of the current chat session — ALWAYS use this history to answer questions about previous prompts, typos, or images. Never claim you lack memory. History:\n${trimmed}`;
    }
    const messages = [{ role: 'system', content: systemContent }];

    const stepAttachments = p._attachments || [];
    const imgAtts = stepAttachments.filter(a => (a.type || '').startsWith('image/'));
    const query = (p.query || '').toLowerCase();
    const mentionsImage = /(image|describe|see|picture|photo|visual)/.test(query);
    if (imgAtts.length && mentionsImage) {
      const parts = [{ type: 'text', text: p.query || 'Describe the image in detail — objects, people, colors, setting.' }];
      const fs = require('fs');
      const path = require('path');
      for (const img of imgAtts.slice(0, 1)) {
        try {
          const fp = path.join(DATA_DIR, 'uploads', path.basename(img.url || ''));
          if (!fs.existsSync(fp)) continue;
          let b64, mime = img.type || 'image/jpeg';
          try {
            const sharp = require('sharp');
            // 512px keeps vision quality high while cutting tokens ~2x (768 ~1900 tokens -> 512 ~900 tokens), fits 2048/4096 ctx
            const buf = await sharp(fp).resize({ width: 384, height: 384, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
            b64 = buf.toString('base64');
            mime = 'image/jpeg';
          } catch {
            const raw = fs.readFileSync(fp);
            if (raw.length > 500 * 1024) continue;
            b64 = raw.toString('base64');
          }
          parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } });
        } catch {}
      }
      messages.push({ role: 'user', content: parts.length ? parts : p.query || 'Describe the image in detail — objects, people, colors, setting.' });
    } else if (mentionsImage) {
      const historyImages = (p._historyAttachments || []).filter(a => (a.type || '').startsWith('image/'));
      if (historyImages.length) {
        messages.push({ role: 'user', content: `The user previously attached an image (${historyImages.map(a=>a.name).join(', ')}). ${p.query}. Describe the previous image in detail — objects, people, colors, setting.` });
      } else {
        messages.push({ role: 'user', content: p.query || 'Describe the image in detail — objects, people, colors, setting.' });
      }
    } else {
      messages.push({ role: 'user', content: p.query || p.source || 'Hello' });
    }

    let response;
    let text = '';
    try {
      try {
        response = await fetch(`${LLAMACPP_URL.replace(/\/$/, '')}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: LLAMACPP_MODEL,
            messages,
            stream: false,
            temperature: 0.2,
          }),
        });
      } catch (e) {
        // Network fetch failed (e.g., llama overloaded after image) — don't hammer it again, return graceful fallback directly
        if (imgAtts.length) {
          console.warn('[LLM] vision network failed, returning direct fallback:', e.message);
          text = "I wasn't able to view the image this time — the vision service was temporarily busy. If you can, try a slightly smaller image or ask me to describe it again in a moment, and I'll take another look.";
          // Post-process and return early without second llama call
          if (/^You can help the user\b/.test(text)) text = text.replace(/^You can help the user\b/, 'I can help you');
          text = text.replace(/You can help the user by/g, 'I can help you by');
          text = text.replace(/Your best action is to/g, 'My best action is to');
          return { channel, output: { text }, screenshotBefore: null, screenshotAfter: null };
        } else throw e;
      }
      if (!response.ok) {
        const txt = await response.text().catch(() => '');
        const isContextOverflow = txt.includes('exceed') || txt.includes('context size') || txt.toLowerCase().includes('too many tokens') || txt.includes('n_prompt_tokens');
        if (imgAtts.length && (response.status >= 500 || response.status === 400 || isContextOverflow)) {
          console.warn(`[LLM] vision error ${response.status} (${isContextOverflow ? 'context overflow' : 'server error'}), retrying text-only without image`);
          const fallbackMessages = messages.slice(0, -1);
          // Fallback without the heavy image payload, but keep the query + tell model image was too large
          const fallbackQuery = `${p.query || 'Describe the image.'} [Note: the attached image was too large for the current context — please answer from the query alone or say you need a smaller image.]`;
          fallbackMessages.push({ role: 'user', content: fallbackQuery });
          response = await fetch(`${LLAMACPP_URL.replace(/\/$/, '')}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: LLAMACPP_MODEL, messages: fallbackMessages, stream: false, temperature: 0.2 }),
          });
          if (!response.ok) {
            const txt2 = await response.text().catch(() => '');
            console.warn(`[LLM] fallback also failed ${response.status}: ${txt2.slice(0,150)}`);
          }
        }
        if (!response.ok) throw new Error(`LLM ${response.status}: ${txt.slice(0,200)}`);
      }
      const data = await response.json();
      text = data.choices?.[0]?.message?.content || data.message?.content || 'Sorry, I could not answer that.';
    } catch (e) {
      console.warn('[LLM] all attempts failed, returning fallback:', e.message);
      text = "I'm having trouble processing that right now — could you rephrase or try again in a moment?";
    }
    // Post-process: fix third-person planner leakage
    if (/^You can help the user\b/.test(text)) text = text.replace(/^You can help the user\b/, 'I can help you');
    text = text.replace(/You can help the user by/g, 'I can help you by');
    text = text.replace(/Your best action is to/g, 'My best action is to');
    return { channel, output: { text }, screenshotBefore: null, screenshotAfter: null };
  }

  if (channel === 'desktop') {
    const p = step.payload || {};
    const desktop = require('../automation/desktop/desktopRunner');
    switch (step.action_type) {
      case 'app_open':
        return { channel, output: await desktop.openApp(p.target || p.app), screenshotBefore: null, screenshotAfter: null };
      case 'read_screen': {
        try {
          const result = await desktop.readScreen(p.query || p.prompt);
          return { channel, output: { text: result.description }, screenshotBefore: null, screenshotAfter: null };
        } catch (e) {
          // Graceful fallback — don't throw "fetch failed" to the user
          const msg = e.message && e.message.includes('fetch failed')
            ? "I couldn't capture the screen right now (vision service busy). Try again in a moment or attach a screenshot instead."
            : `Screen read failed: ${e.message}`;
          return { channel, output: { text: msg }, screenshotBefore: null, screenshotAfter: null };
        }
      }
      case 'desktop_click':
        return { channel, output: await desktop.desktopClick(p.x ?? 640, p.y ?? 360), screenshotBefore: null, screenshotAfter: null };
      case 'desktop_type':
        return { channel, output: await desktop.desktopType(p.text), screenshotBefore: null, screenshotAfter: null };
      case 'file_create':
        return { channel, output: await desktop.createFile(p.path, p.content || ''), screenshotBefore: null, screenshotAfter: null };
      case 'file_delete':
        return { channel, output: await desktop.deleteFile(p.path), screenshotBefore: null, screenshotAfter: null };
      default:
        return { channel, output: { simulated: true }, screenshotBefore: null, screenshotAfter: null };
    }
  }

  if (channel === 'job') {
    const p = step.payload || {};
    const job = require('../automation/job/jobRunner');
    switch (step.action_type) {
      case 'job_listing_parse': {
        const listing = await job.parseListing(p.url);
        return { channel, output: { listing }, screenshotBefore: null, screenshotAfter: null };
      }
      case 'job_draft': {
        const listing = p.listing || {};
        const cover = await job.draftApplication(listing, p.notes);
        return { channel, output: { cover_letter: cover }, screenshotBefore: null, screenshotAfter: null };
      }
      case 'job_application_submit': {
        const res = await job.submitApplication({
          company: p.company, role: p.role, url: p.url,
          recipient_email: p.recipient_email, cover_letter: p.cover_letter,
        });
        return { channel, output: res, screenshotBefore: null, screenshotAfter: null };
      }
      default:
        return { channel, output: { simulated: true }, screenshotBefore: null, screenshotAfter: null };
    }
  }

  // Unknown — future phases
  return { channel, output: { simulated: true }, screenshotBefore: null, screenshotAfter: null };
}

async function runPlan(plan, broadcast) {
  resetStop();
  const chatId = plan._chatId || null;

  // Handle conversational replies (greetings, thanks, Q&A) — skip classification
  if (plan._conversational) {
    const taskId = randomUUID();
    const reply = plan._reply || null;

    // If reply is provided (exact greeting/thanks), emit it directly
    if (reply) {
      const result = {
        step_id: plan.steps[0].step_id, step_index: 0,
        ...plan.steps[0], status: 'completed', approval_status: 'auto',
        output: { text: reply }, timestamp: new Date().toISOString(),
        chat_id: chatId, task_id: taskId,
      };
      if (broadcast) broadcast('step_completed', result);
      logAction({ task_id: taskId, ...result, result: 'success' });
      return { task_id: taskId, results: [result], _reply: reply };
    }

    // For Q&A (what is X, etc.), let the model answer via answer_question handler
    // Fall through to normal execution but skip classification (all read-only)
    const steps = plan.steps.map(s => ({ ...s, step_id: s.step_id || randomUUID(), tier: 'read-only' }));
    plan.steps = steps;
    plan._skipClassification = true;
  }

  const classified = plan._skipClassification ? plan : classifyPlan(plan);
  // Enforce domain whitelist on browser steps
  classified.steps = classified.steps.map(s => {
    const channel = chooseChannel(s);
    if (channel === 'browser') return enforceDomainWhitelist(s);
    return s;
  });
  // Write enforced tiers back onto the caller's plan so API responses reflect
  // actual enforcement (e.g. non-whitelisted domains show irreversible)
  plan.steps = classified.steps;
  if (classified._skipClassification) plan._skipClassification = true;

  const taskId = randomUUID();
  const results = [];
  const sharedPages = {};
  const jobContext = {}; // threads parsed listing / drafted letter across job steps
  // Helper to always include chat_id/task_id for per-chat routing
  const emit = (event, data) => {
    if (chatId && !data.chat_id) data.chat_id = chatId;
    if (!data.task_id) data.task_id = taskId;
    if (broadcast) broadcast(event, data);
  };

  for (let i = 0; i < classified.steps.length; i++) {
    if (isStopped()) {
      const skipResult = {
        step_id: classified.steps[i].step_id, step_index: i,
        ...classified.steps[i], status: 'skipped', reason: 'stopped',
        timestamp: new Date().toISOString(),
      };
      results.push(skipResult);
      logAction({ task_id: taskId, ...skipResult, approval_status: 'auto', result: 'failure', error: 'stopped' });
      emit('step_skipped', skipResult);
      console.log(`  [STOPPED] Skipping step ${i + 1}`);
      continue;
    }

    const step = classified.steps[i];
    const channel = chooseChannel(step);
    console.log(`  [${step.tier.toUpperCase()}] Step ${i + 1}/${classified.steps.length}: ${step.description} (via ${channel})`);

    // Approval gate for irreversible steps
    if (step.tier === 'irreversible') {
      // For job submission, fill the modal with real fields threaded from prior steps
      // (plan placeholders are empty strings — fill them from jobContext, don't overwrite)
      const approvalStepPayload = (() => {
        if (step.action_type !== 'job_application_submit') return step.payload;
        const merged = { ...step.payload };
        for (const k of ['company', 'role', 'url', 'recipient_email', 'cover_letter']) {
          if (!merged[k]) merged[k] = jobContext[k];
        }
        return merged;
      })();
      const approvalPayload = {
        task_id: taskId, step_id: step.step_id, step_index: i,
        description: step.description, action_type: step.action_type,
        tier: step.tier, payload: approvalStepPayload,
        whitelist_override: step.whitelist_override || false,
      };
      emit('pending_approval', approvalPayload);
      console.log(`  [APPROVAL NEEDED] Step ${i + 1}: ${step.description}`);

      const decision = await requestApproval(step);

      if (decision === 'stopped') {
        const skipResult = {
          step_id: step.step_id, step_index: i, ...step,
          status: 'skipped', approval_status: 'stopped', reason: 'stopped',
          timestamp: new Date().toISOString(),
        };
        results.push(skipResult);
        logAction({ task_id: taskId, ...skipResult, result: 'failure', error: 'stopped' });
        emit('step_skipped', skipResult);
        console.log(`  [STOPPED] Step ${i + 1}`);
        continue;
      }

      if (decision !== 'approved') {
        const skipResult = {
          step_id: step.step_id, step_index: i, ...step,
          status: 'rejected', approval_status: 'rejected',
          timestamp: new Date().toISOString(),
        };
        results.push(skipResult);
        logAction({ task_id: taskId, ...skipResult, result: 'failure', error: 'user_rejected' });
        emit('step_rejected', skipResult);
        console.log(`  [REJECTED] Step ${i + 1}`);
        continue;
      }
    }

    // Execute the step (thread job context + image attachments for vision)
    let execStep = step;
    if (classified._attachments && step.action_type === 'answer_question') {
      execStep = { ...execStep, payload: { ...execStep.payload, _attachments: classified._attachments } };
    }
    if (step.action_type === 'job_draft' && (!step.payload.listing || !Object.keys(step.payload.listing || {}).length) && jobContext.listing) {
      execStep = { ...step, payload: { ...step.payload, listing: jobContext.listing } };
    } else if (step.action_type === 'job_application_submit') {
      const merged = { ...step.payload };
      for (const k of ['company', 'role', 'url', 'recipient_email', 'cover_letter']) {
        if (!merged[k]) merged[k] = jobContext[k];
      }
      execStep = { ...step, payload: merged };
    }
    try {
      const execResult = await executeStep(execStep, sharedPages, classified._conversationContext || '');
      const stepResult = {
        step_id: step.step_id, step_index: i, ...execStep,
        status: 'completed',
        approval_status: step.tier === 'irreversible' ? 'approved' : 'auto',
        channel: execResult.channel,
        screenshot_before: execResult.screenshotBefore,
        screenshot_after: execResult.screenshotAfter,
        output: execResult.output,
        timestamp: new Date().toISOString(),
      };
      results.push(stepResult);
      logAction({ task_id: taskId, ...stepResult, result: 'success' });
      emit('step_completed', stepResult);
      // Capture job context for downstream steps
      if (step.action_type === 'job_listing_parse' && execResult.output?.listing) {
        jobContext.listing = execResult.output.listing;
      } else if (step.action_type === 'job_draft' && execResult.output?.cover_letter) {
        jobContext.cover_letter = execResult.output.cover_letter;
        if (jobContext.listing) {
          jobContext.company = jobContext.listing.company;
          jobContext.role = jobContext.listing.title;
          jobContext.url = jobContext.listing.url;
        }
      }
    } catch (err) {
      const errResult = {
        step_id: step.step_id, step_index: i, ...step,
        status: 'error', approval_status: 'auto',
        error: err.message, timestamp: new Date().toISOString(),
      };
      results.push(errResult);
      logAction({ task_id: taskId, ...errResult, result: 'failure' });
      emit('step_error', errResult);
      console.log(`  [ERROR] Step ${i + 1}: ${err.message}`);
    }
  }

  // Don't close browser — keep alive for follow-up tasks

  // Store task in memory for future recall (non-blocking)
  storeTaskHistory(plan._originalCommand || 'unknown command', results).catch(err => {
    console.warn('[MEMORY] Failed to store task:', err.message);
  });

  // Tell clients the plan is done so they can clear live-task state
  emit('plan_finished', { task_id: taskId, total: results.length });

  return { task_id: taskId, results };
}

async function shutdown() { await closeBrowser(); }

module.exports = { requestStop, resetStop, isStopped, runPlan, approveStep, rejectStep, cancelPendingApprovals, shutdown };
