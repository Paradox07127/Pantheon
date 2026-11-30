import type { ReactElement } from 'react';
import { Tooltip } from '@base-ui/react/tooltip';
import { keyText } from '../lib/shortcuts';
import './tip.css';

interface TipProps {
  content: string;
  keys?: string;
  side?: 'top' | 'right';
  children: ReactElement;
  disabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function Tip({
  content,
  keys,
  side = 'top',
  children,
  disabled,
  open,
  onOpenChange,
}: TipProps) {
  return (
    <Tooltip.Root
      disabled={disabled}
      {...(onOpenChange ? { open, onOpenChange: (next: boolean) => onOpenChange(next) } : {})}
    >
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner side={side} sideOffset={8} style={{ zIndex: 60 }}>
          <Tooltip.Popup className="tooltip">
            {content}
            {keys && <span className="kbd">{keyText(keys)}</span>}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
