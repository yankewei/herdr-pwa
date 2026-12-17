import { resolveAgentIcon } from "./agentIcons";
import type { TerminalRecord } from "./types";

export default function AgentIcon({
  terminal,
  size = "md",
}: {
  terminal: TerminalRecord;
  size?: "sm" | "md";
}) {
  const spec = resolveAgentIcon(terminal);
  const className = [
    "agent-icon-box",
    `size-${size}`,
    spec.isAgent ? "is-agent" : "is-shell",
    spec.darkTile ? "dark-tile" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <span className={className} title={spec.label} aria-hidden="true">
      {spec.tint ? (
        <span
          className="agent-icon-mask"
          style={{
            WebkitMaskImage: `url(${spec.src})`,
            maskImage: `url(${spec.src})`,
            color: spec.color,
          }}
        />
      ) : (
        <img className="agent-icon-img" src={spec.src} alt="" draggable={false} />
      )}
    </span>
  );
}
