import { useState, type ReactNode } from 'react';
import { shortId } from '../data/format';
import { t } from '../i18n';

/** A small Copy button that copies `text`, and says so when the clipboard refuses. */
export function useCopyButton(copy: {
  text: string;
  label: string;
  button: string;
  failure: string;
}): ReactNode {
  const [failed, setFailed] = useState(false);
  async function write() {
    try {
      await navigator.clipboard.writeText(copy.text);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }
  return (
    <>
      <button
        type="button"
        className="idt-copy"
        aria-label={copy.label}
        onClick={() => void write()}
      >
        {copy.button}
      </button>
      {failed && <span role="alert">{copy.failure}</span>}
    </>
  );
}

/** The start of a long id, the whole id in its title, and a button that copies the whole id. */
export function IdText({ id }: { id: string }) {
  const copy = useCopyButton({
    text: id,
    label: t({ id: 'components.idText.copyLabel', defaultMessage: 'Copy {id}' }, { id }),
    button: t({ id: 'components.idText.copy', defaultMessage: 'Copy' }),
    failure: t({ id: 'components.idText.copyFailed', defaultMessage: "Couldn't copy" }),
  });
  return (
    <span className="idt">
      <span className="mono" title={id}>
        {shortId(id)}
      </span>
      {copy}
    </span>
  );
}
