const CONTROLS = [
  {
    label: 'Minimize',
    key: 'min',
    path: 'M 4 12 H 20',
    onClick: (api) => api?.minimizeWindow(),
    hover: 'hover:bg-white/10',
  },
  {
    label: 'Maximize',
    key: 'max',
    path: 'M 5 5 H 19 V 19 H 5 Z',
    onClick: (api) => api?.maximizeToggleWindow(),
    hover: 'hover:bg-white/10',
  },
];

export default function TitleBar({ orbState, children }) {
  const inBrowser = !window.jarwizz;

  return (
    <header
      className="flex items-stretch h-11 shrink-0 border-b border-border-subtle glass-strong select-none"
      style={{ WebkitAppRegion: 'drag' } }
    >
      {/* Brand */}
      <div className="flex items-center gap-2.5 pl-4 pr-3">
        <span className="w-2 h-2 rounded-full bg-green-primary shadow-[0_0_8px_rgba(0,255,102,0.7)]" />
        <span className="text-sm font-semibold tracking-widest text-text-primary">
          JARWIZZ
        </span>
        {orbState && orbState !== 'idle' && (
          <span className="text-[10px] font-mono uppercase tracking-wider text-green-primary/70 border border-green-primary/25 rounded px-1.5 py-px">
            {orbState}
          </span>
        )}
      </div>

      {/* Esc hint */}
      <div
        className="flex items-center text-[10px] font-mono text-text-disabled gap-1.5"
        title="Hide the dashboard"
      >
        <kbd className="border border-border-subtle rounded px-1.5 py-0.5 bg-bg-input">Esc</kbd>
        <span>to hide</span>
      </div>

      <div className="flex-1" style={{ WebkitAppRegion: 'no-drag' }} />

      {/* Right-side actions */}
      <div
        className="flex items-center gap-2 pr-3"
        style={{ WebkitAppRegion: 'no-drag' }}
      >
        {children}
      </div>

      {/* Window controls */}
      {!inBrowser && (
        <div className="flex items-stretch" style={{ WebkitAppRegion: 'no-drag' }}>
          {CONTROLS.map((c) => (
            <button
              key={c.key}
              title={c.label}
              onClick={() => c.onClick(window.jarwizz)}
              className={`w-11 flex items-center justify-center text-text-secondary transition-colors ${c.hover}`}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" fill="none">
                <path d={c.path} />
              </svg>
            </button>
          ))}
          <button
            title="Close (Esc)"
            onClick={() => window.jarwizz?.closeWindow()}
            className="w-11 flex items-center justify-center text-text-secondary hover:bg-red-error hover:text-white transition-colors"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" fill="none">
              <path d="M 6 6 L 18 18 M 18 6 L 6 18" />
            </svg>
          </button>
        </div>
      )}
    </header>
  );
}
