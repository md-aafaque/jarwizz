/** What browser, desktop and job-page steps return in mock mode. Nothing here touches the machine. */
const { NeedsApproval } = require('../guardrails/classifier');

const OUTPUTS = {
  browser_open: p => ({ url: p.url, title: 'Mock page' }),
  browser_click: (p, approved) => {
    // One button whose selector does not say what it does, like many on real pages
    if (p.selector === '#b3' && !approved) throw new NeedsApproval('Click "Delete this repository" on the mock page', 'it may be permanent ("delete")');
    return { clicked: p.selector, url: p.url };
  },
  browser_type: p => ({ filled: p.text, selector: p.selector }),
  browser_scroll: p => ({ scrolled: p.direction || 'down', scrollY: 400 }),
  browser_read: p => ({ text: 'Text of the mock page.', url: p.url, title: 'Mock page' }),
  app_open: p => ({ opened: p.target }),
  read_screen: () => ({ text: 'Mock screen: a code editor and a terminal are open.' }),
  desktop_click: p => ({ clicked: { x: p.x, y: p.y } }),
  desktop_type: p => ({ typed: p.text }),
  file_create: p => ({ created: p.path }),
  file_delete: p => ({ deleted: p.path }),
  job_listing_parse: p => ({
    listing: {
      url: p.url, title: 'Software Engineer', company: 'Acme Corp', location: 'Remote',
      required_skills: ['Node.js', 'React', 'SQL'], summary: 'Build the Acme platform.',
    },
  }),
};

const performed = []; // every faked action in order, so tests can prove what did or didn't run

function performMockAction(step, approved) {
  const output = (OUTPUTS[step.action_type] || (() => ({ simulated: true })))(step.payload || {}, approved);
  performed.push({ action_type: step.action_type, payload: step.payload });
  return output;
}

module.exports = { performMockAction, performed };
