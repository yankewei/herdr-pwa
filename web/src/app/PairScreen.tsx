export function BootScreen() {
  return (
    <div className="center-screen">
      <div className="boot-mark">
        <span className="chevron">›</span>
        <span className="cursor" />
      </div>
      <div className="muted">Connecting to bridge…</div>
    </div>
  );
}

interface PairScreenProps {
  code: string;
  pairing: boolean;
  pairError: string | null;
  onCodeChange: (value: string) => void;
  onSubmit: (event: React.FormEvent) => void;
}

export function PairScreen({ code, pairing, pairError, onCodeChange, onSubmit }: PairScreenProps) {
  return (
    <div className="pair-screen">
      <div className="pair-card">
        <div className="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 64 64" width="56" height="56">
            <rect width="64" height="64" rx="15" fill="#f1f5f9" stroke="#0d9488" strokeOpacity=".35" strokeWidth="1.5" />
            <path
              d="M17 23l10 9-10 9"
              fill="none"
              stroke="#0f766e"
              strokeWidth="5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path d="M31 41h16" fill="none" stroke="#d97706" strokeWidth="5" strokeLinecap="round" />
          </svg>
        </div>
        <h1>Herdr PWA</h1>
        <p className="muted">
          Pair this device with your computer. In Herdr, open <strong>Herdr PWA</strong> and create a pairing code,
          then scan the QR code or type the code here.
        </p>
        <form onSubmit={onSubmit} className="pair-form">
          <input
            value={code}
            onChange={(e) => onCodeChange(e.target.value.toUpperCase())}
            placeholder="XXXX-XXXX"
            aria-label="Pairing code"
            autoCapitalize="characters"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            inputMode="text"
            maxLength={16}
          />
          <button className="primary" type="submit" disabled={pairing || !code.trim()}>
            {pairing ? "Pairing…" : "Pair this device"}
          </button>
        </form>
        {pairError && (
          <div className="notice error" role="alert">
            {pairError}
          </div>
        )}
        <p className="hint">
          Need a code? Open the Herdr app, run the <code>Herdr PWA</code> command, and start the bridge.
        </p>
      </div>
    </div>
  );
}
