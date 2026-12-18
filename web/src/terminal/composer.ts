export interface ComposerAttachment {
  path: string;
  name: string;
}

/** Build the text sent to the terminal, keeping attached file paths in the message. */
export function composeTerminalMessage(composer: string, attachments: ComposerAttachment[]): string {
  const paths = attachments.map((attachment) => attachment.path).filter(Boolean);
  if (paths.length === 0) return composer;
  const body = composer.trim();
  return body ? `${body} ${paths.join(" ")}` : paths.join(" ");
}
