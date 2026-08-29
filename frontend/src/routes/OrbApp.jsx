import { useEffect, useRef, useState } from 'react';
import OrbCore from '../components/orb/OrbCore';
import useAudioAnalyser from '../hooks/useAudioAnalyser';

const WS_URL = 'ws://localhost:4000/ws';
const DOCK_KEY = 'jarwizz-dock';

function loadDock() {
  try {
    const saved = JSON.parse(localStorage.getItem(DOCK_KEY) || 'null');
    if (saved && Number.isFinite(saved.x)) {
      return {
        x: Math.min(saved.x, window.innerWidth - 60),
        y: Math.min(saved.y, window.innerHeight - 60),
      };
    }
  } catch {}
  return { x: 90, y: window.innerHeight - 100 };
}

export default function OrbApp() {
  const [state, setState] = useState('idle');
  const [summoned, setSummoned] = useState(false);
  const [dockPoint, setDockPoint] = useState(loadDock);

  const stateRef = useRef('idle');
  const summonedRef = useRef(false);
  const hitRef = useRef(false);
  const pressRef = useRef(null);
  const clickTimerRef = useRef(null);
  const commandWatchRef = useRef(null);

  const audio = useAudioAnalyser();
  stateRef.current = state;
  summonedRef.current = summoned;

  useEffect(() => {
    let reconnect;
    let responseTimer;
    let processingTimer;
    const connect = () => {
      const ws = new WebSocket(WS_URL);
      ws.onmessage = (e) => {
        let event, data;
        try {
          ({ event, data } = JSON.parse(e.data));
        } catch {
          return;
        }
        clearTimeout(responseTimer);
        clearTimeout(processingTimer);
        switch (event) {
          case 'voice_state': {
            // The voice service owns the real mic/processing lifecycle, so its
            // state is authoritative. listening => center large; everything
            // else => docked (active while processing/response, idle at rest).
            const s = data.state;
            if (s === 'listening' || s === 'woken') {
              setSummoned(true);
              setState('listening');
            } else if (s === 'processing') {
              setSummoned(false);
              setState('processing');
            } else if (s === 'response') {
              setSummoned(false);
              setState('response');
            } else if (s === 'awaiting_approval') {
              setSummoned(false);
              setState('awaiting_approval');
            } else {
              setSummoned(false);
              setState('idle');
            }
            break;
          }
          case 'plan_created':
          case 'step_completed':
            setState('processing');
            break;
          case 'conversational_reply':
            setState('response');
            responseTimer = setTimeout(
              () => setState((s) => (s === 'response' ? 'idle' : s)),
              4000
            );
            break;
          case 'pending_approval':
            setState('awaiting_approval');
            break;
          case 'step_error':
            setState('error');
            processingTimer = setTimeout(
              () => setState((s) => (s === 'error' ? 'idle' : s)),
              2500
            );
            break;
          case 'stop':
          case 'plan_finished':
            setState('idle');
            break;
          default:
            break;
        }
      };
      ws.onclose = () => {
        reconnect = setTimeout(connect, 3000);
      };
      ws.onerror = () => ws.close();
    };
    connect();
    return () => {
      clearTimeout(reconnect);
      clearTimeout(responseTimer);
      clearTimeout(processingTimer);
    };
  }, []);

  useEffect(() => {
    const listener = () => {
      setSummoned((prev) => !prev);
    };
    window.jarwizz?.onSummonToggle(listener);
    return () => window.jarwizz?.offSummonToggle(listener);
  }, []);

  useEffect(() => {
    if (summoned) {
      // Summon wins over every state except a pending approval gate —
      // the hotkey must feel instant no matter what the backend is doing.
      if (stateRef.current !== 'awaiting_approval') setState('listening');
    }
    // When manually dismissed, leave the precise state to the WS events
    // (voice_state / plan_created) rather than forcing idle, which would
    // clobber an in-flight processing/response state.
  }, [summoned]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape' && summonedRef.current) setSummoned(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Geometry of the interactive orb disc right now. Hit-testing MUST use
  // this instead of the dock point — when summoned the orb sits centered
  // and clicks measured against the dock position silently did nothing.
  const orbGeometry = () => {
    if (summonedRef.current) {
      return {
        x: window.innerWidth / 2,
        y: window.innerHeight / 2,
        r: Math.min(window.innerWidth, window.innerHeight) * 0.21,
      };
    }
    return { x: dockPoint.x, y: dockPoint.y, r: 52 };
  };

  useEffect(() => {
    const onMove = (e) => {
      if (pressRef.current?.dragging) {
        pressRef.current.cx = e.clientX;
        pressRef.current.cy = e.clientY;
        window.jarwizz?.drag(e.clientX, e.clientY);
        return;
      }
      if (pressRef.current) {
        if (
          Math.hypot(e.clientX - pressRef.current.sx, e.clientY - pressRef.current.sy) > 6
        ) {
          pressRef.current.dragging = true;
          if (clickTimerRef.current) {
            clearTimeout(clickTimerRef.current);
            clickTimerRef.current = null;
          }
        }
        return;
      }
      if (e.buttons !== 0) return;
      const g = orbGeometry();
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      const inside = dx * dx + dy * dy <= g.r * g.r * 1.3;
      if (inside !== hitRef.current) {
        hitRef.current = inside;
        window.jarwizz?.setHit(inside);
        document.body.style.cursor = inside ? 'grab' : 'default';
      }
    };
    window.addEventListener('pointermove', onMove);
    return () => window.removeEventListener('pointermove', onMove);
  }, [dockPoint]);

  useEffect(() => {
    const onDown = (e) => {
      if (e.button !== 0 || !hitRef.current || pressRef.current) return;
      pressRef.current = {
        sx: e.clientX,
        sy: e.clientY,
        cx: e.clientX,
        cy: e.clientY,
        dragging: false,
      };
    };
    const onUp = () => {
      const p = pressRef.current;
      if (!p) return;
      pressRef.current = null;
      document.body.style.cursor = hitRef.current ? 'grab' : 'default';
      if (p.dragging) {
        setDockPoint({ x: p.cx, y: p.cy });
        localStorage.setItem(DOCK_KEY, JSON.stringify({ x: p.cx, y: p.cy }));
        window.jarwizz?.dockEnd();
        return;
      }
      if (clickTimerRef.current) {
        clearTimeout(clickTimerRef.current);
        clickTimerRef.current = null;
        window.jarwizz?.toggleDashboard();
        return;
      }
      clickTimerRef.current = setTimeout(() => {
        clickTimerRef.current = null;
        if (stateRef.current === 'awaiting_approval') return;
        setSummoned((prev) => !prev);
      }, 260);
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointerup', onUp);
    };
  }, []);

  return (
    <OrbCore
      state={summoned ? 'listening' : state}
      mode={summoned ? 'center' : 'docked'}
      dockPoint={dockPoint}
      audioRef={audio}
    />
  );
}
