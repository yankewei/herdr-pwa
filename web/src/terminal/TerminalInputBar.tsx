import { useEffect, useRef, useState } from "react";
import { haptic, saveWakeLockPref } from "../native";
import type { ComposerAttachment } from "./composer";
import { SPECIAL_KEYS } from "./protocol";

interface TerminalInputBarProps {
  observeOnly: boolean;
  wakeLockSupported: boolean;
  keepAwake: boolean;
  wakeLockActive: boolean;
  keyboardOpen: boolean;
  composer: string;
  attachments: ComposerAttachment[];
  sending: boolean;
  uploading: boolean;
  composerInputRef: React.RefObject<HTMLTextAreaElement | null>;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  onUnlockObserve: () => void;
  onSendBytes: (bytes: string) => void;
  onToggleKeepAwake: (next: boolean) => void;
  onToggleKeyboard: () => void;
  onComposerChange: (value: string) => void;
  onComposerPaste: (event: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onFileChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
  onRemoveAttachment: (path: string) => void;
  onSubmitText: (event: React.FormEvent) => void;
  onTouchStart: (event: React.TouchEvent) => void;
  onTouchMove: (event: React.TouchEvent) => void;
  onTouchEnd: () => void;
}

export default function TerminalInputBar({
  observeOnly,
  wakeLockSupported,
  keepAwake,
  wakeLockActive,
  keyboardOpen,
  composer,
  attachments,
  sending,
  uploading,
  composerInputRef,
  fileInputRef,
  onUnlockObserve,
  onSendBytes,
  onToggleKeepAwake,
  onToggleKeyboard,
  onComposerChange,
  onComposerPaste,
  onFileChange,
  onRemoveAttachment,
  onSubmitText,
  onTouchStart,
  onTouchMove,
  onTouchEnd,
}: TerminalInputBarProps) {
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copiedTimerRef.current != null) window.clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  const copyAttachmentPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      haptic(4);
      setCopiedPath(path);
      if (copiedTimerRef.current != null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedPath(null);
      }, 1600);
    } catch {
      // The full path is also selectable, so copying still works without clipboard access.
    }
  };

  if (observeOnly) {
    return (
      <div className="observe-bar" role="status">
        <span className="observe-label">
          <svg
            viewBox="0 0 24 24"
            width="15"
            height="15"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12z" />
            <circle cx="12" cy="12" r="2.8" />
          </svg>
          <span>Observe only · input locked</span>
        </span>
        <button type="button" className="observe-unlock" onClick={onUnlockObserve}>
          Unlock
        </button>
      </div>
    );
  }

  return (
    <>
      <div
        className="keybar-bar"
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
      >
        <div className="keybar" aria-label="Terminal keys">
          {SPECIAL_KEYS.map((key) => (
            <button
              key={key.label}
              type="button"
              className="key-button"
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                haptic(5);
                onSendBytes(key.bytes);
              }}
            >
              {key.label}
            </button>
          ))}
          {wakeLockSupported && (
            <button
              type="button"
              className={`key-button key-toggle ${keepAwake && wakeLockActive ? "active" : ""}`}
              aria-pressed={keepAwake}
              aria-label={keepAwake ? "Keep screen awake: on" : "Keep screen awake: off"}
              title={keepAwake ? "Keeping screen awake (tap to allow sleep)" : "Keep screen awake while viewing terminal"}
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                haptic(6);
                const next = !keepAwake;
                onToggleKeepAwake(next);
                saveWakeLockPref(next);
              }}
            >
              <svg
                viewBox="0 0 24 24"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
              </svg>
              <span>Awake</span>
            </button>
          )}
        </div>
        <div className="keybar-pinned">
          <button
            type="button"
            className={`key-button key-kbd ${keyboardOpen ? "active" : ""}`}
            aria-label={keyboardOpen ? "Hide keyboard" : "Open terminal keyboard"}
            title={keyboardOpen ? "Hide keyboard" : "Type directly into terminal"}
            onPointerDown={keyboardOpen ? (e) => e.preventDefault() : undefined}
            onMouseDown={keyboardOpen ? (e) => e.preventDefault() : undefined}
            onClick={onToggleKeyboard}
          >
            {keyboardOpen ? (
              <svg
                viewBox="0 0 24 24"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="2.5" y="4" width="19" height="11" rx="2" />
                <path d="M6 8h.01M9.5 8h.01M13 8h.01M16.5 8h.01M7.5 11.5h9" />
                <path d="M9 18.5l3 3 3-3" />
              </svg>
            ) : (
              <svg
                viewBox="0 0 24 24"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="2.5" y="5.5" width="19" height="13" rx="2.2" />
                <path d="M6.5 9.5h.01M10 9.5h.01M13.5 9.5h.01M17 9.5h.01M6.5 13h.01M17 13h.01M9.5 15h5" />
              </svg>
            )}
          </button>
        </div>
      </div>

      <form
        className="composer"
        onSubmit={onSubmitText}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
      >
        <input ref={fileInputRef} type="file" accept="image/*,*/*" className="sr-only" onChange={onFileChange} />
        <div className="composer-row">
          <button
            type="button"
            className={`attach-button ${uploading ? "uploading" : ""}`}
            aria-label="Send photo or file to terminal"
            title="Send photo or file to terminal"
            disabled={uploading || sending}
            onClick={() => {
              haptic(5);
              fileInputRef.current?.click();
            }}
          >
            {uploading ? (
              <span className="term-spinner" aria-hidden="true" />
            ) : (
              <svg
                viewBox="0 0 24 24"
                width="19"
                height="19"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M21.44 11.05l-8.49 8.49a5.5 5.5 0 0 1-7.78-7.78l8.49-8.49a3.5 3.5 0 1 1 4.95 4.95l-8.49 8.49a1.5 1.5 0 0 1-2.12-2.12l7.78-7.78" />
              </svg>
            )}
          </button>
          <div className="composer-input-wrap">
            {attachments.length > 0 && (
              <div className="composer-attachments" aria-label="Attached files">
                {attachments.map((attachment) => (
                  <div className="composer-attachment" key={attachment.path}>
                    <span className="composer-attachment-icon" aria-hidden="true">
                      <svg
                        viewBox="0 0 24 24"
                        width="15"
                        height="15"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <rect x="3" y="4" width="18" height="16" rx="3" />
                        <circle cx="8.5" cy="9.5" r="1.5" />
                        <path d="M21 16l-5-5-9 9" />
                      </svg>
                    </span>
                    <div className="composer-attachment-body">
                      <span className="composer-attachment-name">{attachment.name}</span>
                      <code className="composer-attachment-path">{attachment.path}</code>
                    </div>
                    <div className="composer-attachment-actions">
                      <button
                        type="button"
                        className="composer-attachment-action"
                        aria-label={copiedPath === attachment.path ? "Path copied" : "Copy path"}
                        title={copiedPath === attachment.path ? "Copied" : "Copy path"}
                        onClick={() => void copyAttachmentPath(attachment.path)}
                      >
                        {copiedPath === attachment.path ? (
                          <svg
                            viewBox="0 0 24 24"
                            width="15"
                            height="15"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <path d="M20 6L9 17l-5-5" />
                          </svg>
                        ) : (
                          <svg
                            viewBox="0 0 24 24"
                            width="15"
                            height="15"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <rect x="9" y="9" width="12" height="12" rx="2" />
                            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                          </svg>
                        )}
                      </button>
                      <button
                        type="button"
                        className="composer-attachment-action"
                        aria-label={`Remove ${attachment.name}`}
                        title="Remove attachment"
                        onClick={() => {
                          haptic(5);
                          onRemoveAttachment(attachment.path);
                        }}
                      >
                        <svg
                          viewBox="0 0 24 24"
                          width="15"
                          height="15"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.2"
                          strokeLinecap="round"
                          aria-hidden="true"
                        >
                          <path d="M6 6l12 12M18 6L6 18" />
                        </svg>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            <textarea
              ref={composerInputRef}
              value={composer}
              onChange={(e) => onComposerChange(e.target.value)}
              onPaste={onComposerPaste}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder={uploading ? "Uploading file…" : "Message or command…"}
              aria-label="Send text to terminal"
              rows={1}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              enterKeyHint="enter"
              spellCheck={false}
              disabled={sending}
            />
          </div>
          <button
            className="send-button"
            type="submit"
            aria-label="Send"
            title="Send (⌘/Ctrl+Enter)"
            disabled={sending || uploading || (!composer.trim() && attachments.length === 0)}
          >
            {sending ? (
              <span className="send-spinner" aria-hidden="true" />
            ) : (
              <svg
                viewBox="0 0 24 24"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 19V5" />
                <path d="M5 12l7-7 7 7" />
              </svg>
            )}
          </button>
        </div>
      </form>
    </>
  );
}
