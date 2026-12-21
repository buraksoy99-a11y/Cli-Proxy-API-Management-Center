/**
 * Progress and leftover result of a reset or unlock, shown on the account it
 * concerns. A failed unlock keeps a retry here that can only unlock.
 */

import { useTranslation } from 'react-i18next';
import { isSpendBlocked, type ResetEntry } from '../resetFlow';
import styles from './ResetNotice.module.scss';

export interface ResetNoticeProps {
  entry: ResetEntry | undefined;
  disabled: boolean;
  onRetryUnlock: () => void;
  onDismiss: () => void;
}

export function ResetNotice({ entry, disabled, onRetryUnlock, onDismiss }: ResetNoticeProps) {
  const { t } = useTranslation();
  if (!entry) return null;

  if (entry.phase) {
    return (
      <p className={styles.progress} role="status">
        <i aria-hidden="true" />
        {t(entry.phase === 'spending' ? 'quota_reset.busy_spending' : 'quota_reset.busy_unlocking')}
      </p>
    );
  }

  const { outcome } = entry;
  if (!outcome) return null;
  const spentButLocked = isSpendBlocked(entry);
  const text =
    outcome.kind === 'lock_failed'
      ? t(spentButLocked ? 'quota_reset.result_spent_locked' : 'quota_reset.result_lock_failed')
      : t(
          outcome.kind === 'spend_unknown'
            ? 'quota_reset.result_unknown'
            : 'quota_reset.result_not_spent'
        );

  return (
    <div className={styles.notice} role="alert">
      <p>{text}</p>
      {outcome.message && <p className={styles.detail}>{outcome.message}</p>}
      <div className={styles.actions}>
        {outcome.kind === 'lock_failed' && (
          <button
            type="button"
            className={styles.retry}
            onClick={onRetryUnlock}
            disabled={disabled}
          >
            {t('quota_reset.retry_unlock')}
          </button>
        )}
        <button type="button" className={styles.dismiss} onClick={onDismiss}>
          {t('quota_reset.dismiss')}
        </button>
      </div>
    </div>
  );
}
