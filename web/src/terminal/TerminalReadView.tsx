import type { ReactNode } from "react";
import type { TextMatchRange } from "./protocol";

interface TerminalReadViewProps {
  readViewRef: React.RefObject<HTMLDivElement | null>;
  autoClosing: boolean;
  badgeWord: string;
  reason?: string | null;
  read: { text: string; loading: boolean; error?: string } | null;
  readMatches: TextMatchRange[];
  readMatchIdx: number;
}

export default function TerminalReadView({
  readViewRef,
  autoClosing,
  badgeWord,
  reason,
  read,
  readMatches,
  readMatchIdx,
}: TerminalReadViewProps) {
  if (autoClosing) {
    return (
      <div className="read-view">
        <div className="muted read-loading">Closing pane…</div>
      </div>
    );
  }

  return (
    <div className="read-view" ref={readViewRef}>
      <div className="finished-banner">
        Finished: {badgeWord}
        {reason && reason !== badgeWord ? ` · ${reason}` : ""}
      </div>
      {read?.loading && <div className="muted read-loading">Reading saved screen…</div>}
      {read?.error && <div className="notice error">{read.error}</div>}
      {read && !read.loading && !read.error && (
        <pre className="read-text">
          {readMatches.length > 0
            ? (() => {
                const parts: ReactNode[] = [];
                let cursor = 0;
                readMatches.forEach((m, i) => {
                  if (m.start > cursor) parts.push(read.text.slice(cursor, m.start));
                  parts.push(
                    <mark key={m.start} className={`read-match ${i === readMatchIdx ? "active" : ""}`}>
                      {read.text.slice(m.start, m.end)}
                    </mark>,
                  );
                  cursor = m.end;
                });
                if (cursor < read.text.length) parts.push(read.text.slice(cursor));
                return parts;
              })()
            : read.text}
        </pre>
      )}
    </div>
  );
}
