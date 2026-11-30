import { useLayoutEffect } from 'react';
import type { NeedsYouItem } from '../data/needs-you';
import { t } from '../i18n';
import { holdRootFlag } from '../lib/root-flag';
import { DevicesSummary } from './DevicesSummary';
import { NeedsPopover } from './NeedsPopover';
import './title-bar-end.css';

interface TitleBarEndProps {
  needs: readonly NeedsYouItem[];
}

export function TitleBarEnd({ needs }: TitleBarEndProps) {
  const waits = needs.length > 0;
  useLayoutEffect(() => (waits ? holdRootFlag('title-needs') : undefined), [waits]);
  return (
    <div className="tbe">
      <DevicesSummary />
      {needs.length > 0 && (
        <NeedsPopover
          items={needs}
          titleBar
          trigger={
            <button
              type="button"
              className="sb-wait tbe-wait"
              aria-label={t(
                {
                  id: 'components.titleBarEnd.needs',
                  defaultMessage:
                    '{count, plural, one {# thing waits for you} other {# things wait for you}}',
                },
                { count: needs.length },
              )}
            >
              {needs.length}
            </button>
          }
        />
      )}
    </div>
  );
}
