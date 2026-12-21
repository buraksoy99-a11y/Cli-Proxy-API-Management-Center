/** What pressing the button will do, step by step. Shown inside the shared confirmation. */

import { useTranslation } from 'react-i18next';
import { formatTankPercent } from '../tankFormat';
import styles from './ResetConfirmBody.module.scss';

export interface ResetConfirmBodyProps {
  name: string;
  available?: number;
  headroom?: number | null;
}

export function ResetConfirmBody({ name, available, headroom }: ResetConfirmBodyProps) {
  const { t } = useTranslation();
  return (
    <div className={styles.body}>
      <p className={styles.name}>{name}</p>
      <ol className={styles.steps}>
        <li>
          {available && available > 1
            ? t('quota_reset.confirm_spend_of', { count: available })
            : t('quota_reset.confirm_spend')}{' '}
          <strong>{t('quota_reset.confirm_irreversible')}</strong>
        </li>
        <li>{t('quota_reset.confirm_refill')}</li>
        <li>{t('quota_reset.confirm_unlock')}</li>
      </ol>
      {typeof headroom === 'number' && (
        <p className={styles.warning}>
          {t('quota_reset.confirm_headroom', { percent: formatTankPercent(t, headroom) })}
        </p>
      )}
    </div>
  );
}
