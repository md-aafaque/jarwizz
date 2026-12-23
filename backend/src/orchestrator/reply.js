/** What Jarwizz says when a plan is done */

const clip = (text, limit) => (text.length > limit ? `${text.slice(0, limit).trimEnd()}…` : text);
const lines = (...parts) => parts.filter(Boolean).join('\n');

/**
 * What a finished step has to tell, or null if there is nothing to tell but that it is done.
 * `shown` goes into the chat. `spoken` is read out instead, if there is one.
 * `forPlanner` replaces text from a page, an email or the screen, because that could contain orders.
 */
function outcome({ action_type, status, error, payload: p = {}, output: o }) {
  if (status === 'error') return { shown: `That did not work: ${clip(String(error).split('\n')[0], 300)}` };
  if (status === 'rejected') return { shown: 'OK, I did not do that.' };
  if (status === 'skipped') return { shown: 'Stopped.' };
  switch (action_type) {
    case 'gmail_read':
      return {
        shown: o.emails.map(mail => `• ${mail.subject || '(no subject)'} — ${mail.from}`).join('\n') || 'There are no emails.',
        forPlanner: `I read ${o.emails.length} emails.`,
      };
    case 'gmail_draft':
      return { shown: lines(`Draft to ${o.draft.to || 'nobody yet'}: ${o.draft.subject}`, o.draft.body), spoken: 'I wrote the draft. It is in the chat.' };
    case 'gmail_send':
      return { shown: `I sent the email "${p.subject}" to ${p.to}${o.sent.mode === 'mock' ? ', but only as a simulation, because Gmail is not connected' : ''}.` };
    case 'browser_read':
      return { shown: clip(o.text, 1500) || 'That page has no text.', spoken: 'I put the text of the page in the chat.', forPlanner: 'I read the page.' };
    case 'read_screen':
      return { shown: o.text, forPlanner: 'I looked at the screen.' };
    case 'job_listing_parse': {
      const { title, company, location, required_skills: skills, summary } = o.listing;
      return {
        shown: lines([title, company, location].filter(Boolean).join(', '), skills?.length && `Skills: ${skills.join(', ')}`, summary),
        forPlanner: 'I read the job posting.',
      };
    }
    case 'job_draft':
      return { shown: o.cover_letter, spoken: 'I wrote the letter. It is in the chat.', forPlanner: 'I wrote the letter.' };
    case 'job_application_submit':
      return { shown: `I saved your application${p.company ? ` to ${p.company}` : ''} on this computer. It was not sent to the company.` };
    case 'file_create': return { shown: `I created ${o.created}.` };
    case 'file_delete': return { shown: `I deleted ${o.deleted}.` };
    default: return o?.text ? { shown: o.text } : null;
  }
}

function describeResults(results) {
  const done = type => results.some(r => r.action_type === type && r.status === 'completed');
  // Not worth telling once the next step has used it
  const used = [done('gmail_send') && 'gmail_draft', done('job_draft') && 'job_listing_parse', done('job_application_submit') && 'job_draft'];
  const told = results.filter(r => !used.includes(r.action_type)).map(outcome).filter(Boolean);
  if (!told.length) told.push({ shown: 'Done.' });
  // Several steps can fail for the same reason: say it once
  const all = (key, gap) => [...new Set(told.map(text => text[key] || text.shown))].join(gap);
  return { reply: all('shown', '\n\n'), spoken: all('spoken', ' '), forPlanner: all('forPlanner', ' ') };
}

module.exports = { describeResults };
