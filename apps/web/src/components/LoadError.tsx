import { t } from '../i18n';
import './load-error.css';

export function LoadError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="lerr" role="alert">
      <span className="lerr-m">{message}</span>
      {onRetry && (
        <button type="button" className="btn sm" onClick={onRetry}>
          {t({ id: 'components.retry', defaultMessage: 'Retry' })}
        </button>
      )}
    </div>
  );
}
