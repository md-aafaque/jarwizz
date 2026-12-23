import { useRef, useEffect } from 'react';
import { API } from '../api';
import { STATE_LABELS } from '../planSteps';

const TIER_STYLES = {
  'read-only': 'text-blue-info border-blue-info/40',
  reversible: 'text-green-primary border-green-primary/40',
  irreversible: 'text-amber-approval border-amber-approval/60',
};
const STATE_STYLES = {
  completed: 'text-green-400',
  error: 'text-red-400',
  rejected: 'text-red-400',
  waiting: 'text-amber-400 animate-pulse',
  running: 'text-amber-400 animate-pulse',
};

function StepList({ steps }) {
  return (
    <ol className="flex flex-col gap-1.5">
      {steps.map((step, i) => (
        <li key={step.step_id || i} className="flex items-baseline gap-2 text-[11px] font-mono">
          <span className="shrink-0 text-zinc-500">{i + 1}.</span>
          {/* Where there is little room, tier and state move below the text */}
          <div className="flex-1 min-w-0 flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <div className="grow basis-40 min-w-0 break-words">
              {/* The summary comes from the backend and says what the step really does */}
              <div className="text-zinc-300">{step.summary || step.description || step.action_type}</div>
              {step.error && <div className="text-[10px] text-red-400/80">{step.error}</div>}
            </div>
            <div className="min-w-0 flex items-baseline gap-2">
              <span className={`px-1.5 rounded border text-[10px] whitespace-nowrap ${TIER_STYLES[step.tier] || 'text-zinc-500 border-zinc-600'}`}>{step.tier}</span>
              <span className={`w-24 text-right whitespace-nowrap ${STATE_STYLES[step.status] || 'text-zinc-500'}`}>{STATE_LABELS[step.status] || step.status}</span>
            </div>
          </div>
        </li>
      ))}
    </ol>
  );
}

export default function ChatView({ chat, tasks = [], onToggleTask }) {
  const bottomRef = useRef(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chat?.messages?.length, tasks]);

  if (!chat) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-text-disabled gap-3">
        <div className="w-14 h-14 rounded-full border border-green-primary/20 shadow-[0_0_30px_rgba(0,255,102,0.15)] flex items-center justify-center">
          <div className="w-6 h-6 rounded-full bg-green-primary/40 animate-pulse" />
        </div>
        <div className="text-sm font-mono">Select or start a chat</div>
      </div>
    );
  }

  const messages = chat.messages || [];
  // Build a map: for each assistant message, find the preceding task (closest createdAt < msg time)
  const sortedTasks = [...tasks].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const assigned = new Set();
  const taskForMessage = new Map(); // msg.id -> task
  const sortedMessages = [...messages].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  for (const m of sortedMessages) {
    if (m.role !== 'assistant') continue;
    const ts = m.created_at ? new Date(m.created_at).getTime() : Date.now();
    let best = null;
    for (const t of sortedTasks) {
      if (assigned.has(t.task_id)) continue;
      if ((t.createdAt || 0) < ts && (!best || (t.createdAt || 0) > (best.createdAt || 0))) best = t;
    }
    // also allow tasks created up to 10s after msg (race where task created slightly after reply)
    if (!best) {
      for (const t of sortedTasks) {
        if (assigned.has(t.task_id)) continue;
        const dt = Math.abs((t.createdAt || 0) - ts);
        if (dt < 8000 && (!best || dt < Math.abs((best.createdAt || 0) - ts))) best = t;
      }
    }
    if (best) {
      taskForMessage.set(m.id, best);
      assigned.add(best.task_id);
    }
  }
  // Tasks still running with no assistant reply yet (show inline thinking)
  const pendingTasks = sortedTasks.filter(t => !assigned.has(t.task_id) && t.status === 'running');
  // Dedupe messages + pending tasks into chronological timeline: messages in order, pending tasks inserted by time
  const pendingByTime = [...pendingTasks].sort((a,b)=>(a.createdAt||0)-(b.createdAt||0));
  // Instead of a separate timeline, render messages sequentially and inject pending thinking where it belongs
  let pendingIdx = 0;

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-[#0a0f0e]">
      <div className="flex-1 overflow-y-auto px-6 py-6">
        {messages.length === 0 && tasks.length === 0 && (
          <div className="flex flex-col items-center justify-center h-[60vh] text-text-disabled gap-3">
            <div className="w-16 h-16 rounded-2xl bg-green-primary/10 border border-green-primary/20 flex items-center justify-center">
              <div className="w-8 h-8 rounded-full bg-green-primary/30 animate-pulse" />
            </div>
            <div className="text-sm font-medium tracking-tight">What can Jarwizz do for you?</div>
            <div className="text-xs font-mono text-text-disabled/60 flex gap-2">
              <span className="px-2 py-1 rounded-full bg-white/[0.04] border border-white/10">Open apps</span>
              <span className="px-2 py-1 rounded-full bg-white/[0.04] border border-white/10">Describe screen</span>
              <span className="px-2 py-1 rounded-full bg-white/[0.04] border border-white/10">Answer questions</span>
            </div>
          </div>
        )}

        <div className="flex flex-col gap-5 max-w-3xl mx-auto pb-4">
          {sortedMessages.map((msg, idx) => {
            const isUser = msg.role === 'user';
            const task = taskForMessage.get(msg.id);
            // Inject any pending thinking that belongs before this message
            const toInject = [];
            const msgTs = msg.created_at ? new Date(msg.created_at).getTime() : 0;
            while (pendingIdx < pendingByTime.length && (pendingByTime[pendingIdx].createdAt || 0) < msgTs) {
              toInject.push(pendingByTime[pendingIdx++]);
            }
            return (
              <div key={msg.id} className="flex flex-col gap-3">
                {toInject.map(t => (
                  <InlineThinking key={`pending-${t.task_id}`} task={t} onToggle={() => onToggleTask?.(chat.id, t.task_id)} />
                ))}
                <MessageBubble message={msg} task={task} onToggleTask={() => task && onToggleTask?.(chat.id, task.task_id)} />
              </div>
            );
          })}
          {/* Remaining pending tasks after all messages */}
          {pendingByTime.slice(pendingIdx).map(t => (
            <InlineThinking key={`pending-tail-${t.task_id}`} task={t} onToggle={() => onToggleTask?.(chat.id, t.task_id)} />
          ))}
          <div ref={bottomRef} />
        </div>
      </div>
    </div>
  );
}

function MessageBubble({ message, task, onToggleTask }) {
  const isUser = message.role === 'user';
  const time = message.created_at
    ? new Date(message.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';
  const attachments = message.attachments || [];

  if (isUser) {
    return (
      <div className="flex justify-end">
        <div className="max-w-[78%] flex flex-col items-end gap-1.5">
          <div className="rounded-2xl rounded-br-md bg-[#1a2e26] border border-green-primary/20 px-4 py-3 shadow-sm">
            <p className="text-[14px] leading-[1.5] whitespace-pre-wrap text-zinc-100">{message.content}</p>
            {attachments.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-2">
                {attachments.map((a, i) => <AttachmentChip key={i} attachment={a} />)}
              </div>
            )}
          </div>
          <span className="text-[10px] font-mono text-zinc-500 mr-1">you · {time}</span>
        </div>
      </div>
    );
  }

  // Assistant — integrated tile: reply + collapsible steps inside same bubble (like ChatGPT tool calls)
  const steps = task?.steps || [];
  const hasSteps = steps.length > 0;
  const done = steps.filter(s => s.status === 'completed').length;
  const hasError = steps.some(s => s.status === 'error');
  const isRunning = task?.status === 'running';
  const open = task?.expanded;

  return (
    <div className="flex justify-start">
      <div className="max-w-[80%] flex gap-3">
        <div className="shrink-0 w-7 h-7 rounded-full bg-green-primary/15 border border-green-primary/25 flex items-center justify-center mt-1">
          <div className="w-2.5 h-2.5 rounded-full bg-green-primary" />
        </div>
        <div className="flex-1 min-w-0 flex flex-col gap-1">
          <div className="rounded-2xl rounded-bl-md bg-[#131a18] border border-white/[0.06] px-4 py-3">
            <p className="text-[14px] leading-[1.6] whitespace-pre-wrap text-zinc-200">{message.content}</p>
            {attachments.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-2">
                {attachments.map((a, i) => <AttachmentChip key={i} attachment={a} />)}
              </div>
            )}
            {/* Inline task details — within same tile, collapsible, no separate card */}
            {task && (
              <div className="mt-3 pt-3 border-t border-white/[0.06]">
                <button
                  onClick={onToggleTask}
                  className="flex items-center gap-2 text-[11px] font-mono text-zinc-400 hover:text-zinc-200 transition-colors"
                >
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${hasError ? 'bg-red-500' : isRunning ? 'bg-amber-400 animate-pulse' : 'bg-green-500'}`} />
                  <span>{isRunning ? 'Working' : hasError ? 'Completed with error' : 'Steps'} · {hasSteps ? `${done}/${task.totalSteps || steps.length}` : '1 step'}</span>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={`transition-transform ${open ? 'rotate-180' : ''}`}><path d="M 6 9 L 12 15 L 18 9" /></svg>
                </button>
                {open && (
                  <div className="mt-2"><StepList steps={steps} /></div>
                )}
              </div>
            )}
          </div>
          <span className="text-[10px] font-mono text-zinc-500 ml-1">jarwizz · {time}</span>
        </div>
      </div>
    </div>
  );
}

function InlineThinking({ task, onToggle }) {
  const open = task.expanded;
  const steps = task.steps || [];
  return (
    <div className="flex justify-start ml-10">
      <div className="w-full max-w-[80%] rounded-xl bg-white/[0.03] border border-white/[0.06] px-3 py-2 flex flex-col gap-1">
        <button onClick={onToggle} className="flex items-center gap-2 text-[11px] font-mono text-zinc-400 hover:text-zinc-200 text-left">
          <div className="w-3 h-3 rounded-full border-2 border-zinc-600 border-t-green-500 animate-spin" />
          <span className="truncate">Working on: {task.command}</span>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}><path d="M 6 9 L 12 15 L 18 9" /></svg>
        </button>
        {open && steps.length > 0 && <div className="mt-1 pl-5"><StepList steps={steps} /></div>}
      </div>
    </div>
  );
}

function AttachmentChip({ attachment }) {
  const isImage = (attachment.type || '').startsWith('image/');
  const url = API + attachment.url;
  if (isImage) {
    return (
      <a href={url} target="_blank" rel="noreferrer" className="block">
        <img src={url} alt={attachment.name} className="max-h-36 rounded-lg border border-white/10 hover:border-green-primary/30 transition-colors" />
      </a>
    );
  }
  return (
    <a href={url} target="_blank" rel="noreferrer" className="text-[11px] font-mono text-green-400 border border-white/10 rounded-full px-3 py-1 hover:border-green-500/30 bg-white/[0.03]">
      📎 {attachment.name || 'file'}
    </a>
  );
}
