import { useState, useRef, useCallback, useEffect } from 'react';

const SAMPLE_RATE = 16000;

// Encode Float32 mono samples as a 16-bit PCM WAV blob.
function encodeWav(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([view], { type: 'audio/wav' });
}

// Nearest-neighbour resample to the 16 kHz the STT endpoint expects.
function resampleTo16k(input, fromRate) {
  if (!fromRate || fromRate === SAMPLE_RATE) return input;
  const ratio = fromRate / SAMPLE_RATE;
  const newLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    out[i] = input[Math.min(input.length - 1, Math.round(i * ratio))];
  }
  return out;
}

export default function CommandBox({ onCommand, disabled }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [listening, setListening] = useState(false);
  const [speechSupported, setSpeechSupported] = useState(false);
  const [files, setFiles] = useState([]);
  const recognitionRef = useRef(null);
  const inputRef = useRef(null);
  const fileInputRef = useRef(null);
  // Committed text (typed + finalized speech). Interim results are shown
  // on top of this but never committed — fixes "hellohello" duplication.
  const baseTextRef = useRef('');

  // Realtime path: Web Speech with interim results (true realtime). Works in
  // Chrome/Edge and also in Electron when the OS speech service is available.
  // Falls back to Whisper batch (MediaRecorder) if not supported.
  useEffect(() => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SpeechRecognition) {
      setSpeechSupported(true);
      const recognition = new SpeechRecognition();
      recognition.continuous = false;
      recognition.interimResults = true;
      recognition.lang = 'en-US';

      recognition.onresult = (event) => {
        let finalTranscript = '';
        let interimTranscript = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          if (event.results[i].isFinal) {
            finalTranscript += event.results[i][0].transcript;
          } else {
            interimTranscript += event.results[i][0].transcript;
          }
        }
        if (finalTranscript) {
          baseTextRef.current = `${baseTextRef.current}${finalTranscript}`.replace(/\s+/g, ' ');
          setText(baseTextRef.current);
        } else if (interimTranscript) {
          setText(`${baseTextRef.current}${interimTranscript}`);
        }
      };

      let hasFinal = false;
      recognition.onresult = (event) => {
        let finalTranscript = '';
        let interimTranscript = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          if (event.results[i].isFinal) {
            finalTranscript += event.results[i][0].transcript;
          } else {
            interimTranscript += event.results[i][0].transcript;
          }
        }
        if (finalTranscript) {
          hasFinal = true;
          baseTextRef.current = `${baseTextRef.current}${finalTranscript}`.replace(/\s+/g, ' ');
          setText(baseTextRef.current);
        } else if (interimTranscript) {
          setText(`${baseTextRef.current}${interimTranscript}`);
        }
      };

      recognition.onend = () => {
        setListening(false);
        // If Web Speech ended without any final transcript (e.g. no-speech, or Electron without API key),
        // fallback to Whisper batch for this utterance
        if (!hasFinal) {
          console.log('[DICTATE] Web Speech no result, falling back to Whisper');
          // Don't auto-start Whisper here — user can click mic again, but we note it
        }
        hasFinal = false;
      };
      recognition.onerror = (e) => {
        console.warn('[DICTATE] Web Speech error', e.error);
        setListening(false);
        hasFinal = false;
        // On not-allowed / service-not-allowed / network, the browser speech service is unavailable
        // Next click will try Whisper if user clicks again quickly, but we don't auto-fallback to avoid loop
      };

      recognitionRef.current = recognition;
    }
  }, []);

  // Electron path: MediaRecorder-based capture (reliable) -> decode -> 16k float32 -> Whisper
  const recorderRef = useRef(null);
  const [transcribing, setTranscribing] = useState(false);

  const startDictation = useCallback(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    // Prefer webm/opus, fallback to default
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : undefined;
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
    rec.start(100);
    recorderRef.current = { rec, stream, chunks, startAt: Date.now() };
    baseTextRef.current = inputRef.current?.value ?? text;
    setListening(true);
  }, [text]);

  const stopDictation = useCallback(async () => {
    const cur = recorderRef.current;
    recorderRef.current = null;
    if (!cur) return;
    const { rec, stream, chunks } = cur;
    setListening(false);
    setTranscribing(true);
    try {
      // Stop recorder and wait for final data
      const stopped = new Promise((res) => {
        if (rec.state === 'inactive') return res();
        rec.onstop = () => res();
        try { rec.stop(); } catch { res(); }
      });
      await stopped;
      stream.getTracks().forEach((t) => t.stop());
      if (!chunks.length) { setTranscribing(false); return; }
      const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
      if (blob.size < 1000) { setTranscribing(false); return; } // too short
      const buf = await blob.arrayBuffer();
      const ACtx = window.AudioContext || window.webkitAudioContext;
      const ac = new ACtx();
      let decoded;
      try { decoded = await ac.decodeAudioData(buf); } catch (e) { console.warn('[DICTATE] decode failed', e); ac.close(); setTranscribing(false); return; }
      const float32 = decoded.getChannelData(0);
      await ac.close();
      const resampled = resampleTo16k(float32, decoded.sampleRate);
      if (resampled.length < SAMPLE_RATE * 0.4) { setTranscribing(false); return; }
      const res = await fetch('http://127.0.0.1:8100/stt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: resampled,
      });
      const data = await res.json();
      if (data.text && data.text.trim()) {
        const next = `${baseTextRef.current}${baseTextRef.current ? ' ' : ''}${data.text.trim()}`.replace(/\s+/g, ' ').trim();
        baseTextRef.current = next;
        setText(next);
        // Focus input so user sees it immediately
        setTimeout(() => inputRef.current?.focus(), 50);
      } else {
        console.warn('[DICTATE] empty transcript', data);
      }
    } catch (e) {
      console.warn('[DICTATE] failed', e);
    } finally {
      setTranscribing(false);
    }
  }, []);

  const toggleMic = useCallback(() => {
    if (listening) {
      if (recognitionRef.current) {
        try { recognitionRef.current.stop(); } catch {}
        setListening(false);
      } else {
        stopDictation();
      }
    } else if (recognitionRef.current) {
      baseTextRef.current = inputRef.current?.value ?? text;
      setListening(true);
      try { recognitionRef.current.start(); } catch {}
    } else {
      startDictation().catch((e) => { console.warn('[DICTATE] start failed', e); setListening(false); });
    }
  }, [listening, text, startDictation, stopDictation]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    const cmd = text.trim();
    if ((!cmd && files.length === 0) || sending) return;
    setSending(true);
    setText('');
    baseTextRef.current = '';
    const attachments = files;
    setFiles([]);
    if (listening) toggleMic();
    try {
      await onCommand(cmd, attachments);
    } finally {
      setSending(false);
    }
  };

  const onFilesPicked = (e) => {
    const picked = Array.from(e.target.files || []);
    if (picked.length) setFiles(prev => [...prev, ...picked]);
    e.target.value = '';
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      handleSubmit(e);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="w-full">
      <div className="relative flex items-center gap-2">
        {/* Attach button */}
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="
            shrink-0 w-10 h-10 rounded-lg flex items-center justify-center
            transition-all duration-200 border
            glass-strong text-text-secondary hover:text-green-primary hover:border-green-primary/30
          "
          title="Attach an image or file"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
          </svg>
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/*,.pdf,.txt,.md,.csv,.json,.doc,.docx"
          onChange={onFilesPicked}
          className="hidden"
        />

          {/* Mic button */}
        <button
          type="button"
          onClick={toggleMic}
          disabled={transcribing || disabled}
          className={`
            shrink-0 w-10 h-10 rounded-lg flex items-center justify-center
            transition-all duration-200 border disabled:opacity-40
            ${listening
              ? 'bg-red-error/20 border-red-error/50 text-red-error animate-[pulse_1.5s_ease-in-out_infinite]'
              : transcribing
                ? 'bg-amber-500/20 border-amber-500/40 text-amber-400'
                : 'glass-strong text-text-secondary hover:text-green-primary hover:border-green-primary/30'
            }
          `}
          title={listening ? 'Stop dictation' : transcribing ? 'Transcribing...' : 'Dictate into the input'}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
            <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
            <line x1="12" x2="12" y1="19" y2="22" />
          </svg>
        </button>

        {/* Text input */}
        <div className="relative flex-1">
          <input
            ref={inputRef}
            type="text"
            value={text}
            onChange={(e) => { setText(e.target.value); baseTextRef.current = e.target.value; }}
            onKeyDown={handleKeyDown}
            placeholder={disabled
              ? 'Jarwizz is working — please wait...'
              : listening
                ? 'Listening... click mic again to stop'
                : transcribing
                  ? 'Transcribing...'
                  : 'Type a command, attach a file, or click the mic'}
            disabled={sending || transcribing || disabled}
            className="
              w-full glass-strong rounded-xl
              pl-4 pr-20 py-3 font-mono text-sm text-text-primary
              placeholder:text-text-disabled
              focus:outline-none focus:border-green-primary/70 focus:shadow-[0_0_18px_rgba(0,255,102,0.12)]
              transition-all duration-200
              disabled:opacity-50
            "
          />
          {/* Send button — inside the input, positioned at right */}
          <button
            type="submit"
            disabled={( !text.trim() && files.length === 0 ) || sending}
            className="
              absolute right-2 top-1/2 -translate-y-1/2
              bg-green-primary/10 hover:bg-green-primary/20
              text-green-primary text-xs font-medium
              px-3 py-1.5 rounded-md
              transition-all duration-200
              disabled:opacity-30 disabled:cursor-not-allowed
            "
          >
            {sending ? '...' : 'Send'}
          </button>
        </div>
      </div>

      {/* Attachment chips */}
      {files.length > 0 && (
        <div className="flex flex-wrap gap-2 mt-2 px-1">
          {files.map((f, i) => (
            <div
              key={`${f.name}-${i}`}
              className="group flex items-center gap-1.5 pl-2 pr-1 py-1 rounded-lg border border-border-subtle bg-bg-panel text-[11px] font-mono text-text-secondary"
            >
              {f.type.startsWith('image/') ? (
                <img src={URL.createObjectURL(f)} alt="" className="w-5 h-5 rounded object-cover" />
              ) : (
                <span>📎</span>
              )}
              <span className="max-w-[140px] truncate">{f.name}</span>
              <button
                type="button"
                onClick={() => setFiles(prev => prev.filter((_, j) => j !== i))}
                className="w-5 h-5 rounded hover:bg-white/10 text-text-disabled hover:text-red-error transition-colors"
                title="Remove"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Listening / transcribing indicator */}
      {(listening || transcribing) && (
        <div className="flex items-center gap-2 mt-2 px-1">
          <div className="flex gap-0.5">
            {[...Array(5)].map((_, i) => (
              <div
                key={i}
                className={`w-1 rounded-full animate-pulse ${transcribing ? 'bg-amber-400' : 'bg-red-500'}`}
                style={{
                  height: `${8 + Math.random() * 12}px`,
                  animationDelay: `${i * 0.1}s`,
                  animationDuration: `${0.4 + Math.random() * 0.3}s`,
                }}
              />
            ))}
          </div>
          <span className="text-[10px] font-mono text-zinc-400">{transcribing ? 'Transcribing with Whisper...' : 'Recording — click mic to stop'}</span>
        </div>
      )}
    </form>
  );
}
