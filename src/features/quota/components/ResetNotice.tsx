/**
 * Progress and leftover result of a reset or unlock, shown on the account it
 * concerns. Closing a message never changes whether a reset may be spent.
 */

import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { ResetEntry, ResetPhase } from '../resetFlow';
import type { SpendNote } from '../spendGuard';
import styles from './ResetNotice.module.scss';

export interface ResetNoticeProps {
  entry: ResetEntry | undefined;
  note: SpendNote | null;
  disabled: boolean;
  onUnlock: () => void;
  onRecheck: () => void;
  onDismiss: () => void;
}

const BUSY_KEYS: Record<ResetPhase, string> = {
  spending: 'quota_reset.busy_spending',
  unlocking: 'quota_reset.busy_unlocking',
  checking: 'quota_reset.busy_checking',
};

interface NoticeContent {
  text: string;
  /** What the server said, word for word. */
  detail?: string;
  actions: ('unlock' | 'recheck' | 'dismiss')[];
  /** Good news needs no alarm colour. */
  calm?: boolean;
}

function noticeOf(
  entry: ResetEntry | undefined,
  note: SpendNote | null,
  t: TFunction
): NoticeContent | null {
  const outcome = entry?.outcome;
  const waiting = note?.kind === 'waiting';

  if (outcome?.kind === 'lock_failed') {
    return {
      text: t(outcome.spent ? 'quota_reset.result_spent_locked' : 'quota_reset.result_lock_failed'),
      detail: outcome.message,
      actions: waiting ? ['unlock', 'recheck'] : ['unlock', 'dismiss'],
    };
  }
  if (waiting) {
    return {
      text: t(note.spent ? 'quota_reset.wait_spent' : 'quota_reset.wait_unclear'),
      detail: note.detail,
      // No way to close it: it is the reason the spend button is gone.
      actions: ['recheck'],
    };
  }
  if (outcome?.kind === 'not_spent') {
    // A named reason is the whole story; raw text needs a sentence in front of it.
    return outcome.reason === 'refused'
      ? { text: `${t('quota_reset.result_not_spent')} ${outcome.message}`, actions: ['dismiss'] }
      : {
          text: `${t('quota_reset.result_not_spent')} ${t(`quota_reset.not_spent_${outcome.reason}`)}`,
          detail: outcome.message,
          actions: ['dismiss'],
        };
  }
  if (note?.kind === 'unlock_owed' && !note.seen) {
    return {
      text: t('quota_reset.result_spent_locked'),
      detail: note.detail,
      actions: ['unlock', 'dismiss'],
    };
  }
  if (note?.kind === 'resolved') {
    const { before, left } = note;
    if (before === null) {
      return { text: t('quota_reset.resolved_count', { left }), actions: ['dismiss'] };
    }
    return left < before
      ? {
          text: t('quota_reset.resolved_spent', { before, left }),
          actions: ['dismiss'],
          calm: true,
        }
      : { text: t('quota_reset.resolved_not_spent', { left }), actions: ['dismiss'], calm: true };
  }
  return null;
}

export function ResetNotice(props: ResetNoticeProps) {
  const { entry, note, disabled } = props;
  const { t } = useTranslation();

  if (entry?.phase) {
    return (
      <p className={styles.progress} role="status">
        <i aria-hidden="true" />
        {t(BUSY_KEYS[entry.phase])}
      </p>
    );
  }

  const notice = noticeOf(entry, note, t);
  if (!notice) return null;
  return (
    <div
      className={styles.notice}
      role={notice.calm ? 'status' : 'alert'}
      data-calm={notice.calm || undefined}
    >
      <p>{notice.text}</p>
      {notice.detail && (
        <p className={styles.detail}>
          {t('quota_reset.technical_detail', { message: notice.detail })}
        </p>
      )}
      <div className={styles.actions}>
        {notice.actions.includes('unlock') && (
          <button
            type="button"
            className={styles.retry}
            onClick={props.onUnlock}
            disabled={disabled}
          >
            {t('quota_reset.retry_unlock')}
          </button>
        )}
        {notice.actions.includes('recheck') && (
          <button
            type="button"
            className={notice.actions.includes('unlock') ? styles.dismiss : styles.retry}
            onClick={props.onRecheck}
            disabled={disabled}
          >
            {t('quota_reset.recheck')}
          </button>
        )}
        {notice.actions.includes('dismiss') && (
          <button type="button" className={styles.dismiss} onClick={props.onDismiss}>
            {t('quota_reset.dismiss')}
          </button>
        )}
      </div>
    </div>
  );
}
