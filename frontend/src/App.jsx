import { useState, useEffect, useRef, useCallback } from 'react';
import CommandBox from './components/CommandBox';
import ChatView from './components/ChatView';
import ChatSidebar from './components/ChatSidebar';
import ApprovalModal from './components/ApprovalModal';
import LogViewer from './components/LogViewer';
import TitleBar from './components/TitleBar';

const API = '';
const WS_URL = 'ws://localhost:4000/ws';

export default function App() {
  const [orbState, setOrbState] = useState('idle');
  const [approval, setApproval] = useState(null);
  const [showLog, setShowLog] = useState(false);

  // Chat state
  const [activeChatId, setActiveChatId] = useState(null);
  const activeChatRef = useRef(null);
  const [chatMessages, setChatMessages] = useState({});
  const chatMessagesRef = useRef({});
  useEffect(() => { chatMessagesRef.current = chatMessages; }, [chatMessages]);
  // Per-chat task history; each command produces one collapsible task card.
  const [tasksByChat, setTasksByChat] = useState({});
  const [chatRefreshKey, setChatRefreshKey] = useState(0);

  const wsRef = useRef(null);
  const abortRef = useRef(null);
  // Map task_id/step_id -> chat_id to route step events to correct chat (per-chat isolation)
  const taskChatMap = useRef(new Map());

  useEffect(() => { activeChatRef.current = activeChatId; }, [activeChatId]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') window.jarwizz?.hideDashboard();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ── Message helpers (deduped so WS + optimistic updates don't double-render) ──
  const pushMessage = useCallback((chatId, role, content, attachments) => {
    if (!chatId) return;
    setChatMessages(prev => {
      const existing = prev[chatId] || [];
      const now = Date.now();
      for (let i = existing.length - 1; i >= 0 && existing[i].role === role; i--) {
        const age = now - new Date(existing[i].created_at).getTime();
        if (age < 10000 && existing[i].content === content) return prev;
      }
      return {
        ...prev,
        [chatId]: [...existing, {
          id: `${role}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          role,
          content,
          attachments: attachments || [],
          created_at: new Date().toISOString(),
        }],
      };
    });
    setChatRefreshKey(k => k + 1);
  }, []);

  const pushUserMessage = useCallback((chatId, content, attachments) =>
    pushMessage(chatId, 'user', content, attachments), [pushMessage]);
  const pushAssistantMessage = useCallback((chatId, content) =>
    pushMessage(chatId, 'assistant', content), [pushMessage]);

  const loadChat = useCallback(async (chatId) => {
    if (!chatId || chatMessagesRef.current[chatId]) return;
    try {
      const res = await fetch(`${API}/chats/${chatId}`);
      const chat = await res.json();
      setChatMessages(prev => ({ ...prev, [chatId]: chat.messages || [] }));
    } catch {}
  }, []);

  const pushTask = useCallback((chatId, task) => {
    setTasksByChat(prev => {
      const arr = prev[chatId] || [];
      const last = arr[arr.length - 1];
      // Dedupe: plan_created can fire twice quickly (StrictMode / WS reconnect) — same command within 5s
      if (last && last.command === task.command && Date.now() - (last.createdAt || 0) < 5000) {
        // If last is still empty/running, keep it instead of duplicating
        if ((last.steps || []).length === 0 && last.status === 'running') return prev;
        // Same task_id (fallback to step_id) — update, don't duplicate
        if (last.task_id === task.task_id) return prev;
      }
      return { ...prev, [chatId]: [...arr, task] };
    });
  }, []);

  const updateLastTask = useCallback((chatId, updater) => {
    setTasksByChat(prev => {
      const arr = prev[chatId] || [];
      if (!arr.length) return prev;
      const copy = arr.slice();
      copy[copy.length - 1] = updater(copy[copy.length - 1]);
      return { ...prev, [chatId]: copy };
    });
  }, []);

  // ── WebSocket ──
  useEffect(() => {
    let reconnect;
    const connect = () => {
      const ws = new WebSocket(WS_URL);
      wsRef.current = ws;

      ws.onopen = () => console.log('[WS] connected');

      ws.onmessage = (e) => {
        let event, data;
        try { ({ event, data } = JSON.parse(e.data)); } catch { return; }

        switch (event) {
          case 'user_message': {
            const chatId = data.chat_id;
            if (!chatId) break;
            setChatRefreshKey(k => k + 1);
            loadChat(chatId);
            pushUserMessage(chatId, data.content, data.attachments || []);
            // Surface the conversation the command belongs to. Switch to it when
            // nothing is open or the current chat is empty so voice/typed commands
            // are always visible; don't yank the user out of an active chat.
            const activeIsEmpty = !activeChatRef.current ||
              !(chatMessagesRef.current[activeChatRef.current] || []).length;
            if (activeIsEmpty) setActiveChatId(chatId);
            break;
          }

          case 'plan_created': {
            const chatId = data.chat_id;
            if (!chatId) break;
            // Map all step_ids and task_id to this chat for per-chat routing
            const planId = data.plan?.task_id || data.plan?.steps?.[0]?.step_id;
            if (planId) taskChatMap.current.set(planId, chatId);
            (data.plan?.steps || []).forEach(s => { if (s.step_id) taskChatMap.current.set(s.step_id, chatId); });
            if (!activeChatRef.current) setActiveChatId(chatId);
            pushTask(chatId, {
              task_id: planId,
              command: data.plan?._originalCommand || 'Task',
              steps: [],
              totalSteps: data.plan?.steps?.length || 0,
              status: 'running',
              expanded: false,
              createdAt: Date.now(),
            });
            setOrbState('processing');
            break;
          }

          case 'step_completed':
          case 'step_error':
          case 'step_skipped': {
            // Prefer explicit chat_id from backend, fallback to task/step mapping
            let chatId = data.chat_id || taskChatMap.current.get(data.task_id) || taskChatMap.current.get(data.step_id);
            if (!chatId && data.step_id) {
              // Fallback: find chat that has a running task with this step
              for (const [cid, tasks] of Object.entries(tasksByChat)) {
                // tasksByChat is state, but we have ref via closure — use taskChatMap already
              }
            }
            if (!chatId) {
              // Last resort: active chat if it has a running task
              const activeTasks = activeChatRef.current ? (tasksByChat[activeChatRef.current] || []) : [];
              if (activeTasks.some(t => t.status === 'running')) chatId = activeChatRef.current;
            }
            if (!chatId) break;
            // Also map this step for future events
            if (data.step_id) taskChatMap.current.set(data.step_id, chatId);
            if (data.task_id) taskChatMap.current.set(data.task_id, chatId);
            updateLastTask(chatId, (t) => {
              const existing = t.steps || [];
              if (existing.some(s => s.step_id === data.step_id)) {
                return { ...t, steps: existing.map(s => s.step_id === data.step_id ? data : s) };
              }
              return { ...t, steps: [...existing, data] };
            });
            setOrbState('executing');
            break;
          }

          case 'conversational_reply': {
            const chatId = data.chat_id;
            if (chatId) {
              pushAssistantMessage(chatId, data.text);
            } else {
              // Fallback to mapped task
              const mapped = data.task_id ? taskChatMap.current.get(data.task_id) : null;
              if (mapped) pushAssistantMessage(mapped, data.text);
            }
            setOrbState('response');
            setTimeout(() => setOrbState(s => (s === 'response' ? 'idle' : s)), 2500);
            break;
          }

          case 'pending_approval':
            console.log('[APPROVAL] Received:', data);
            setApproval(prev => (prev && prev.step_id === data.step_id ? prev : data));
            setOrbState('awaiting_approval');
            break;

          case 'step_approved':
            setApproval(null);
            setOrbState('executing');
            break;

          case 'step_rejected':
            setApproval(null);
            setOrbState('executing');
            break;

          case 'voice_state': {
            const s = data.state;
            if (s === 'listening') setOrbState('listening');
            else if (s === 'processing') setOrbState('processing');
            else if (s === 'response') setOrbState('response');
            else if (s === 'awaiting_approval') setOrbState('awaiting_approval');
            else setOrbState('idle');
            break;
          }

          case 'stop': {
            setOrbState('idle');
            setApproval(null);
            const chatId = data.chat_id;
            if (chatId) {
              updateLastTask(chatId, t => ({ ...t, status: 'done' }));
            } else {
              // Clear all running tasks if no chat_id (global stop)
              Object.keys(tasksByChat).forEach(cid => updateLastTask(cid, t => t.status === 'running' ? { ...t, status: 'done' } : t));
            }
            // Clear mappings for stopped chats
            if (chatId) {
              for (const [k,v] of taskChatMap.current.entries()) if (v === chatId) taskChatMap.current.delete(k);
            } else taskChatMap.current.clear();
            break;
          }

          case 'plan_finished': {
            setOrbState('idle');
            const chatId = data.chat_id;
            if (chatId) {
              updateLastTask(chatId, t => ({ ...t, status: 'done' }));
              for (const [k,v] of taskChatMap.current.entries()) if (v === chatId) taskChatMap.current.delete(k);
            } else {
              // Fallback: mark all running as done
              Object.keys(tasksByChat).forEach(cid => updateLastTask(cid, t => t.status === 'running' ? { ...t, status: 'done' } : t));
              taskChatMap.current.clear();
            }
            break;
          }
      };

      ws.onclose = () => {
        console.log('[WS] disconnected, reconnecting...');
        reconnect = setTimeout(connect, 3000);
      };
      ws.onerror = () => ws.close();
    };

    connect();
    return () => { clearTimeout(reconnect); wsRef.current?.close(); };
  }, [pushUserMessage, pushAssistantMessage, loadChat, pushTask, updateLastTask]);

  // On first load, default to the voice session so spoken commands are visible
  useEffect(() => {
    fetch(`${API}/chats`)
      .then(r => r.json())
      .then(chats => {
        const vs = (chats || []).find(c => c.title === 'Voice Session');
        if (vs && !activeChatRef.current) {
          setActiveChatId(vs.id);
          loadChat(vs.id);
        }
      })
      .catch(() => {});
  }, [loadChat]);

  // Load chat messages when selecting a chat
  const handleSelectChat = useCallback(async (chatId) => {
    setActiveChatId(chatId);
    setChatRefreshKey(k => k + 1);
    loadChat(chatId);
  }, [loadChat]);

  const handleNewChat = useCallback(async () => {
    try {
      const res = await fetch(`${API}/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const chat = await res.json();
      setActiveChatId(chat.id);
      setChatMessages(prev => ({ ...prev, [chat.id]: [] }));
      setChatRefreshKey(k => k + 1);
    } catch (err) {
      console.error('Failed to create chat:', err);
    }
  }, []);

  // Send command in chat context (typed or uploaded)
  const handleCommand = useCallback(async (text, files = []) => {
    let chatId = activeChatRef.current;
    if (!chatId) {
      try {
        const res = await fetch(`${API}/chats`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: text.length > 40 ? text.substring(0, 40) + '...' : text }),
        });
        const chat = await res.json();
        chatId = chat.id;
        setActiveChatId(chatId);
        setChatMessages(prev => ({ ...prev, [chatId]: [] }));
        setChatRefreshKey(k => k + 1);
      } catch (err) {
        console.error('Failed to create chat:', err);
        return;
      }
    }

    // Upload any attachments, then include their URLs in the command
    let attachments = [];
    if (files.length) {
      try {
        const payload = await Promise.all(files.map(f => new Promise((resolve) => {
          const r = new FileReader();
          r.onload = () => resolve({ name: f.name, type: f.type, data: r.result.split(',')[1] });
          r.readAsDataURL(f);
        })));
        const up = await fetch(`${API}/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ attachments: payload }),
        });
        attachments = (await up.json()).attachments || [];
      } catch (e) {
        console.error('Upload failed', e);
      }
    }

    // Optimistic user message (WS will dedupe if it echoes back)
    pushUserMessage(chatId, text, attachments);
    setOrbState('processing');
    // Mark task as running optimistically so UI disables input
    const tempTaskId = `temp-${Date.now()}`;
    pushTask(chatId, { task_id: tempTaskId, command: text, steps: [], totalSteps: 1, status: 'running', expanded: false, createdAt: Date.now() });

    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await fetch(`${API}/chats/${chatId}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, attachments }),
        signal: controller.signal,
      });
      if (res.status === 409) {
        const err = await res.json().catch(() => ({}));
        pushAssistantMessage(chatId, err.error || 'Already processing — please wait or press Stop.');
        setOrbState('idle');
        // Remove temp task
        setTasksByChat(prev => {
          const arr = prev[chatId] || [];
          return { ...prev, [chatId]: arr.filter(t => t.task_id !== tempTaskId) };
        });
        return;
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      // Remove temp task — real plan_created will create the proper one
      setTasksByChat(prev => {
        const arr = prev[chatId] || [];
        return { ...prev, [chatId]: arr.filter(t => t.task_id !== tempTaskId) };
      });
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.error('Command failed:', err);
        pushAssistantMessage(chatId, `Error: ${err.message}`);
        setOrbState('idle');
      }
      // Remove temp task on error too
      setTasksByChat(prev => {
        const arr = prev[chatId] || [];
        return { ...prev, [chatId]: arr.filter(t => t.task_id !== tempTaskId) };
      });
    } finally {
      abortRef.current = null;
    }
  }, [pushUserMessage]);

  const handleToggleTask = useCallback((chatId, taskId) => {
    setTasksByChat(prev => {
      const arr = prev[chatId] || [];
      return {
        ...prev,
        [chatId]: arr.map(t => t.task_id === taskId ? { ...t, expanded: !t.expanded } : t),
      };
    });
  }, []);

  const handleApprove = useCallback(async (stepId) => {
    await fetch(`${API}/approve/${stepId}`, { method: 'POST' });
    setApproval(null);
    setOrbState('executing');
  }, []);

  const handleReject = useCallback(async (stepId) => {
    await fetch(`${API}/reject/${stepId}`, { method: 'POST' });
    setApproval(null);
    setOrbState('executing');
  }, []);

  const handleStop = useCallback(async () => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    await fetch(`${API}/stop`, { method: 'POST' });
    setOrbState('idle');
    setApproval(null);
  }, []);

  const activeChat = activeChatId ? {
    id: activeChatId,
    messages: chatMessages[activeChatId] || [],
  } : null;

  const isProcessing = activeChatId ? (tasksByChat[activeChatId] || []).some(t => t.status === 'running') : false;

  return (
    <>
    <div className="h-screen flex flex-col bg-bg-void text-text-primary">
      <TitleBar orbState={orbState}>
        <button
          onClick={() => setShowLog(v => !v)}
          className={`
            px-3 py-1.5 rounded-lg text-xs font-mono border transition-all duration-200
            ${showLog
              ? 'bg-green-primary/15 border-green-primary/40 text-green-primary'
              : 'border-border-subtle text-text-secondary hover:text-green-primary hover:border-green-primary/30'}
          `}
        >
          Logs
        </button>
        <button
          onClick={handleStop}
          className="
            px-4 py-1.5 rounded-lg text-xs font-medium
            border border-red-error/40 text-red-error
            hover:bg-red-error/10 transition-all duration-200
          "
        >
          Stop
        </button>
      </TitleBar>

      <div className="flex-1 flex min-h-0">
        <ChatSidebar
          activeChatId={activeChatId}
          onSelectChat={handleSelectChat}
          onNewChat={handleNewChat}
          refreshKey={chatRefreshKey}
        />

        <div className={`flex-1 flex flex-col min-h-0 ${showLog ? 'w-1/2' : ''}`}>
          <ChatView
            chat={activeChat}
            tasks={activeChatId ? (tasksByChat[activeChatId] || []) : []}
            onToggleTask={handleToggleTask}
          />
        </div>

        {showLog && (
          <div className="w-1/2 flex flex-col min-h-0 border-l border-border-subtle">
            <div className="px-4 py-2 border-b border-border-subtle shrink-0">
              <span className="text-xs font-mono text-text-secondary uppercase tracking-wider">Action Log</span>
            </div>
            <div className="flex-1 overflow-y-auto p-3 min-h-0">
              <LogViewer />
            </div>
          </div>
        )}
      </div>

      <footer className="px-6 pt-3 pb-4 glass border-t border-border-subtle shrink-0">
        <CommandBox onCommand={handleCommand} disabled={isProcessing} />
        {isProcessing && <div className="text-[11px] font-mono text-amber-400/80 mt-2 text-center animate-pulse">Jarwizz is working — input disabled until done (or press Stop)</div>}
      </footer>

      <ApprovalModal approval={approval} onApprove={handleApprove} onReject={handleReject} />
    </div>
    </>
  );
}
