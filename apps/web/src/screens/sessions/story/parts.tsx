import type { DiffHunk } from '@pantheon/protocol';
import { useCopyButton } from '../../../components/IdText';
import { t } from '../../../i18n';

export function CommandLine({ command }: { command: string }) {
  const copy = useCopyButton({
    text: command,
    label: t(
      { id: 'sessions.panel.story.copyCommand', defaultMessage: 'Copy command {command}' },
      { command },
    ),
    button: t({ id: 'sessions.panel.story.copy', defaultMessage: 'Copy' }),
    failure: t({ id: 'sessions.panel.story.copyFailed', defaultMessage: "Couldn't copy" }),
  });
  return (
    <div className="gl-cmd">
      <code className="mono">{command}</code>
      {copy}
    </div>
  );
}

const lineKind = (line: string) => (line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'ctx');

/** A hunk's header and body lines, added lines green and removed lines red. */
export function HunkLines({ hunk }: { hunk: DiffHunk }) {
  return (
    <div className="df-hunks mono">
      <div className="df-hh">{hunk.header}</div>
      {hunk.text.split('\n').map((line, i) => (
        <div key={i} className={`df-ln ${lineKind(line)}`}>
          {line}
        </div>
      ))}
    </div>
  );
}
