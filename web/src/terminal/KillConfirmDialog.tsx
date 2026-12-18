import type { PaneInfo } from "../types";

interface KillConfirmDialogProps {
  title: string;
  address: string;
  paneInfo?: PaneInfo;
  onCancel: () => void;
  onClosePane: () => void;
  onKill: () => void;
}

export default function KillConfirmDialog({
  title,
  address,
  paneInfo,
  onCancel,
  onClosePane,
  onKill,
}: KillConfirmDialogProps) {
  return (
    <div className="alert-backdrop" role="presentation" onClick={onCancel}>
      <div
        className="alert-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="kill-alert-title"
        aria-describedby="kill-alert-detail"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="alert-body">
          <div className="alert-title" id="kill-alert-title">
            {paneInfo
              ? paneInfo.isOnlyPaneInSpace
                ? "Close pane & space?"
                : "Close pane?"
              : "Kill terminal?"}
          </div>
          <div className="alert-detail" id="kill-alert-detail">
            {paneInfo
              ? paneInfo.isOnlyPaneInSpace
                ? `${title} (${address}) is the last pane in ${paneInfo.spaceName}. Closing it will end the process and close the space.`
                : `Closes ${title} (${address}) and ends its running process.`
              : `This ends ${address} and any running process inside it.`}
          </div>
        </div>
        {paneInfo ? (
          <div className="alert-actions stacked">
            <button
              type="button"
              className="alert-action destructive"
              onClick={() => {
                onCancel();
                onClosePane();
              }}
            >
              {paneInfo.isOnlyPaneInSpace ? "Close pane & space" : "Close pane"}
            </button>
            <button
              type="button"
              className="alert-action"
              onClick={() => {
                onCancel();
                onKill();
              }}
            >
              Kill process only
            </button>
            <button type="button" className="alert-action cancel" autoFocus onClick={onCancel}>
              Cancel
            </button>
          </div>
        ) : (
          <div className="alert-actions">
            <button type="button" className="alert-action cancel" autoFocus onClick={onCancel}>
              Cancel
            </button>
            <button
              type="button"
              className="alert-action destructive"
              onClick={() => {
                onCancel();
                onKill();
              }}
            >
              Kill
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
