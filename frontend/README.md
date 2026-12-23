# Dashboard

The chat, the plan with its risk tiers, the approval window and the action log, built with React and Vite. It runs in a browser or, together with the floating orb, as an Electron app.

```bash
npm run dev       # in a browser, at http://localhost:5173
npm run app:dev   # as a desktop app that fills the screen; Ctrl+Shift+D hides it
npm test
npm run lint
```

Both need the backend on port 4000. `npm run mock` in `backend/` starts one that does nothing real.
