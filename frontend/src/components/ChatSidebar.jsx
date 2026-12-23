import { useState, useEffect } from 'react';
import { API } from '../api';

export default function ChatSidebar({ activeChatId, onSelectChat, onNewChat, refreshKey }) {
  const [chats, setChats] = useState([]);

  useEffect(() => {
    fetch(`${API}/chats`)
      .then(r => r.json())
      .then(setChats)
      .catch(() => {});
  }, [refreshKey]);

  return (
    <div className="w-60 flex flex-col border-r border-border-subtle glass shrink-0">
      {/* Header */}
      <div className="px-4 pt-4 pb-2">
        <button
          onClick={onNewChat}
          className="
            w-full text-left px-3 py-2.5 rounded-lg border border-dashed border-border-subtle
            text-xs font-mono text-text-secondary hover:text-green-primary hover:border-green-primary/40
            transition-all duration-200
          "
        >
          + New chat
        </button>
      </div>
      <div className="px-4 pb-1 text-[10px] font-mono uppercase tracking-wider text-text-disabled">
        History
      </div>

      {/* Chat list */}
      <div className="flex-1 overflow-y-auto px-2 pb-2 space-y-0.5">
        {chats.length === 0 && (
          <div className="px-4 py-6 text-center text-text-disabled text-xs font-mono">
            No chats yet
          </div>
        )}
        {chats.map(chat => (
          <button
            key={chat.id}
            onClick={() => onSelectChat(chat.id)}
            className={`w-full text-left px-3 py-2.5 rounded-lg transition-colors duration-150 ${
              activeChatId === chat.id
                ? 'bg-green-primary/10 ring-1 ring-green-primary/30'
                : 'hover:bg-white/[0.04]'
            }`}
          >
            <div className={`text-xs truncate ${activeChatId === chat.id ? 'text-text-primary' : 'text-text-secondary'}`}>
              {chat.title || 'Untitled'}
            </div>
            <div className="text-[10px] font-mono text-text-disabled mt-0.5">
              {new Date(chat.updated_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}
