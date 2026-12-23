/** What browser, desktop and job-page steps return in mock mode. Nothing here touches the machine. */
const OUTPUTS = {
  browser_open: p => ({ url: p.url, title: 'Mock page' }),
  browser_click: p => ({ clicked: p.selector, url: p.url }),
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

function performMockAction(step) {
  performed.push({ action_type: step.action_type, payload: step.payload });
  return (OUTPUTS[step.action_type] || (() => ({ simulated: true })))(step.payload || {});
}

module.exports = { performMockAction, performed };
