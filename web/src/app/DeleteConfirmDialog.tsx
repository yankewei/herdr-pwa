import type { PaneInfo } from "../types";

export type DeleteTarget =
  | { kind: "pane"; title: string; address: string; paneInfo: PaneInfo }
  | { kind: "space"; spaceId: string; spaceName: string; paneCount: number }
  | { kind: "rm-terminal"; title: string; address: string };

interface DeleteConfirmDialogProps {
  target: DeleteTarget;
  deleting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export default function DeleteConfirmDialog({ target, deleting, onCancel, onConfirm }: DeleteConfirmDialogProps) {
  return (
    <div className="alert-backdrop" role="presentation" onClick={() => !deleting && onCancel()}>
      <div
        className="alert-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="delete-alert-title"
        aria-describedby="delete-alert-detail"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="alert-body">
          <div className="alert-title" id="delete-alert-title">
            {target.kind === "space"
              ? `Close space "${target.spaceName}"?`
              : target.kind === "rm-terminal"
                ? "Remove finished terminal?"
                : target.paneInfo.isOnlyPaneInSpace
                  ? "Close pane & space?"
                  : "Close pane?"}
          </div>
          <div className="alert-detail" id="delete-alert-detail">
            {target.kind === "space"
              ? `Closes ${target.spaceName} and ends all ${target.paneCount} ${target.paneCount === 1 ? "pane" : "panes"} inside it.`
              : target.kind === "rm-terminal"
                ? `Removes saved output for ${target.title} (${target.address}).`
                : target.paneInfo.isOnlyPaneInSpace
                  ? `${target.title} (${target.address}) is the last pane in ${target.paneInfo.spaceName}. Closing it also closes the space.`
                  : `Closes ${target.title} (${target.address}) and ends its running process.`}
          </div>
        </div>
        <div className="alert-actions">
          <button
            type="button"
            className="alert-action cancel"
            autoFocus
            disabled={deleting}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="alert-action destructive"
            disabled={deleting}
            onClick={onConfirm}
          >
            {deleting
              ? "Closing…"
              : target.kind === "rm-terminal"
                ? "Remove"
                : target.kind === "space"
                  ? "Close space"
                  : target.paneInfo.isOnlyPaneInSpace
                    ? "Close both"
                    : "Close pane"}
          </button>
        </div>
      </div>
    </div>
  );
}
