import { useState } from 'react';

/** Asks before a step runs. Spoken answers go through the voice service, not through this window. */
export default function ApprovalModal({ approval, onApprove, onReject }) {
  const [deciding, setDeciding] = useState(false);

  const decide = async (answer) => {
    setDeciding(true);
    try {
      await answer(approval.step_id);
    } finally {
      setDeciding(false);
    }
  };

  if (!approval) return null;

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      {/* Backdrop */}
      <div style={{ position: 'absolute', inset: 0, backgroundColor: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(4px)' }} />

      {/* Modal */}
      <div className="
        relative bg-bg-panel border-2 border-amber-approval rounded-xl
        shadow-[0_0_60px_rgba(232,179,57,0.2)]
        max-w-md w-full mx-4 p-6
      " style={{ animation: 'fadeIn 0.2s ease-out' }}>
        {/* Header */}
        <div className="flex items-center gap-3 mb-4">
          <div className="w-3 h-3 rounded-full bg-amber-approval animate-[pulse_2s_ease-in-out_infinite]" />
          <h2 className="text-lg font-semibold text-amber-approval">
            Approval Required
          </h2>
        </div>

        {/* What will happen (written by the backend, not by the model), and why it needs a yes */}
        <p className="text-text-primary text-sm mb-1 break-words">
          {approval.summary}
        </p>
        <p className="text-text-secondary text-xs mb-4">
          {approval.reason ? `You are asked because ${approval.reason}.` : 'You are asked because this cannot be undone.'}
        </p>

        {/* Details */}
        <div className="bg-bg-input rounded-lg p-3 mb-4 font-mono text-xs text-text-secondary">
          <div className="flex justify-between mb-1">
            <span>Action:</span>
            <span className="text-text-primary">{approval.action_type}</span>
          </div>
          <div className="flex justify-between mb-1">
            <span>Tier:</span>
            <span className="text-amber-approval">{approval.tier}</span>
          </div>
          {approval.payload && Object.keys(approval.payload).length > 0 && (
            <div className="mt-2 border-t border-border-subtle pt-2">
              <div className="text-text-disabled mb-1">Payload:</div>
              <pre className="text-text-primary whitespace-pre-wrap break-all">
                {JSON.stringify(approval.payload, null, 2)}
              </pre>
            </div>
          )}
        </div>

        {/* Buttons */}
        <div className="flex gap-3">
          <button
            onClick={() => decide(onApprove)}
            disabled={deciding}
            className="
              flex-1 bg-green-primary hover:bg-green-primary/80
              text-bg-void font-semibold py-2.5 rounded-lg
              transition-all duration-200
              disabled:opacity-50
            "
          >
            {deciding ? '...' : 'Confirm (yes)'}
          </button>
          <button
            onClick={() => decide(onReject)}
            disabled={deciding}
            className="
              flex-1 border border-red-error text-red-error
              hover:bg-red-error/10 font-semibold py-2.5 rounded-lg
              transition-all duration-200
              disabled:opacity-50
            "
          >
            {deciding ? '...' : 'Reject (no)'}
          </button>
        </div>
      </div>
    </div>
  );
}
