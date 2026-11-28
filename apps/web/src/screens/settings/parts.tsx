import type { ReactNode } from 'react';
import { Skeleton } from '../../components/Skeleton';
import { t } from '../../i18n';

export type Failure = { code: string; message: string };

export const failureText = (failure: Failure) =>
  t({ id: 'settings.common.failure', defaultMessage: '{code}: {message}' }, failure);
export const saveLabel = (busy: boolean) =>
  busy
    ? t({ id: 'settings.common.saving', defaultMessage: 'Saving…' })
    : t({ id: 'settings.common.save', defaultMessage: 'Save' });
export const noChanges = () => t({ id: 'settings.common.noChanges', defaultMessage: 'No changes' });
export const runtimeLabel = () => t({ id: 'settings.common.runtime', defaultMessage: 'Runtime' });

/** One section of the settings column: a caption, unless untitled, over a frame with an optional footer. */
export function Section(props: {
  title?: string;
  meta?: string;
  /** A control at the end of the header. */
  action?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
  /** The search index's id for the setting this section holds. */
  settingId?: string;
}) {
  return (
    <section className="ps-sec" aria-label={props.title}>
      {props.title !== undefined && (
        <div className="ps-sec-hd" data-setting-id={props.settingId}>
          <h3>{props.title}</h3>
          {props.meta !== undefined && <span className="mu">{props.meta}</span>}
          {props.action !== undefined && (
            <>
              <span style={{ flex: 1 }} />
              {props.action}
            </>
          )}
        </div>
      )}
      <div className="ps-grp">
        <div className="ps-sec-bd">{props.children}</div>
        {props.footer !== undefined && <div className="ps-sec-ft">{props.footer}</div>}
      </div>
    </section>
  );
}

export const Loading = () => (
  <div aria-busy="true" className="ps-sk">
    <Skeleton style={{ height: 9, width: 180 }} />
    <Skeleton style={{ height: 9, width: 120 }} />
  </div>
);

/** One setting of a group: its name and hint, then its control at the end of the row. */
export function Row({
  label,
  hint,
  children,
  settingId,
}: {
  label: string;
  /** One sentence under the name. */
  hint?: string;
  children: ReactNode;
  /** The search index's id for this setting. */
  settingId?: string;
}) {
  return (
    <div className="ps-row" data-setting-id={settingId}>
      <span className="ps-row-nm">
        {label}
        {hint !== undefined && <span className="ps-row-hint">{hint}</span>}
      </span>
      <div className="ps-row-ct">{children}</div>
    </div>
  );
}
