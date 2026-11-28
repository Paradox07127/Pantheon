import type { ReactNode } from 'react';
import { AlertDialog } from '@base-ui/react/alert-dialog';
import { Dialog } from '@base-ui/react/dialog';
import { scrimFlag } from '../lib/root-flag';

/** A modal that asks before an action: title, optional body and error, then cancel and confirm. */
export function ConfirmDialog(props: {
  /** An alert dialog instead of a plain dialog. */
  alert?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** A button that opens the dialog, for a dialog that keeps its own open state. */
  trigger?: { className: string; disabled?: boolean; label: ReactNode };
  title: ReactNode;
  description?: ReactNode;
  /** Shown between the description and the error. */
  children?: ReactNode;
  error?: ReactNode;
  /** Pushes the buttons to the end of the footer. */
  spacer?: boolean;
  cancelClassName: 'btn' | 'btn ghost';
  cancelLabel: ReactNode;
  cancelDisabled?: boolean;
  confirmClassName: 'btn dng' | 'btn pri';
  confirmLabel: ReactNode;
  onConfirm: () => void;
  /** The confirm button closes the dialog itself. */
  closeOnConfirm?: boolean;
  disabled?: boolean;
  /** Also marks the disabled confirm button with `aria-disabled`. */
  ariaDisabled?: boolean;
}) {
  const D = props.alert ? AlertDialog : Dialog;
  return (
    <D.Root open={props.open} onOpenChange={props.onOpenChange}>
      {props.trigger && (
        <D.Trigger className={props.trigger.className} disabled={props.trigger.disabled}>
          {props.trigger.label}
        </D.Trigger>
      )}
      <D.Portal>
        <D.Backdrop className="pj-scrim" ref={scrimFlag} />
        <D.Popup className="pj-dlg pj-rm pop">
          <div className="pj-dh">
            <D.Title className="pj-dt">{props.title}</D.Title>
          </div>
          {props.description !== undefined && (
            <D.Description className="pj-rm-body">{props.description}</D.Description>
          )}
          {props.children}
          {props.error && (
            <div className="pj-err" role="alert">
              <b>{props.error}</b>
            </div>
          )}
          <div className="pj-df">
            {props.spacer !== false && <span style={{ flex: 1 }} />}
            <D.Close className={props.cancelClassName} disabled={props.cancelDisabled}>
              {props.cancelLabel}
            </D.Close>
            {props.closeOnConfirm ? (
              <D.Close className={props.confirmClassName} onClick={props.onConfirm}>
                {props.confirmLabel}
              </D.Close>
            ) : (
              <button
                type="button"
                className={props.confirmClassName}
                disabled={props.disabled}
                aria-disabled={(props.ariaDisabled && props.disabled) || undefined}
                onClick={props.onConfirm}
              >
                {props.confirmLabel}
              </button>
            )}
          </div>
        </D.Popup>
      </D.Portal>
    </D.Root>
  );
}
