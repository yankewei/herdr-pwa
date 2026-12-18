interface TerminalSearchBarProps {
  inputRef: React.RefObject<HTMLInputElement | null>;
  query: string;
  matchCount: number;
  activeIndex: number;
  onChangeQuery: (value: string) => void;
  onStep: (direction: "next" | "prev") => void;
  onClose: () => void;
}

export default function TerminalSearchBar({
  inputRef,
  query,
  matchCount,
  activeIndex,
  onChangeQuery,
  onStep,
  onClose,
}: TerminalSearchBarProps) {
  return (
    <div className="term-search-bar" role="search">
      <div className="term-search-input-wrap">
        <svg
          viewBox="0 0 24 24"
          width="15"
          height="15"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-3.6-3.6" />
        </svg>
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => onChangeQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onStep(e.shiftKey ? "prev" : "next");
            } else if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            }
          }}
          placeholder="Find in terminal…"
          aria-label="Find in terminal"
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
        />
        {query && (
          <span className="term-search-count">
            {matchCount > 0 ? `${activeIndex + 1}/${matchCount}` : "0"}
          </span>
        )}
      </div>
      <button
        type="button"
        className="term-search-nav"
        disabled={!query || matchCount === 0}
        aria-label="Previous match"
        onClick={() => onStep("prev")}
      >
        ↑
      </button>
      <button
        type="button"
        className="term-search-nav"
        disabled={!query || matchCount === 0}
        aria-label="Next match"
        onClick={() => onStep("next")}
      >
        ↓
      </button>
      <button type="button" className="term-search-done" onClick={onClose}>
        Done
      </button>
    </div>
  );
}
