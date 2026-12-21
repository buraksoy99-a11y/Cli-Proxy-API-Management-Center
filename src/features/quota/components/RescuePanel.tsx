/**
 * Reset section, right under the page headline: every account that is held
 * back, why, until when, and the one action that helps. Below it, the free
 * resets sitting on healthy accounts, soonest to expire first.
 */

import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { IconLock } from '@/components/ui/icons';
import type { ResolvedTheme } from '@/types';
import {
  getAuthFileIcon,
  getThemeSurfaceIconBackground,
  getTypeLabel,
  isThemeSurfaceIconProvider,
} from '@/features/authFiles/constants';
import { groupLocks, type LockGroup } from '../locks';
import type { FreeResets, RescueAccount, RescueModel, RescueRow, TightLimit } from '../rescueModel';
import type { ResetEntry } from '../resetFlow';
import { hasLockBadge, levelTone, type TankModel } from '../tankModel';
import {
  formatTankDay,
  formatTankDuration,
  formatTankMoment,
  formatTankPercent,
} from '../tankFormat';
import { ResetNotice } from './ResetNotice';
import styles from './RescuePanel.module.scss';

const MODELS_SHOWN = 3;

export interface RescuePanelProps {
  model: RescueModel;
  entries: Record<string, ResetEntry>;
  nowMs: number;
  resolvedTheme: ResolvedTheme;
  /** The account list itself has not arrived yet. */
  loading: boolean;
  disabled: boolean;
  onSpend: (account: RescueAccount) => void;
  onUnlock: (account: RescueAccount) => void;
  onRecheck: (account: RescueAccount) => void;
  onDismiss: (key: string) => void;
  onJump: (key: string) => void;
}

/** Quota locks are the normal case and need no explanation; every other cause does. */
const REASON_KEYS: Record<string, string> = {
  cloudflare_challenge: 'quota_reset.reason_blocked',
  invalid_grant: 'quota_reset.reason_login',
  unauthorized: 'quota_reset.reason_login',
  payment_required: 'quota_reset.reason_access',
  not_found: 'quota_reset.reason_model',
  model_not_supported: 'quota_reset.reason_model',
  transient_error: 'quota_reset.reason_temporary',
  transient_rate_limit: 'quota_reset.reason_temporary',
};
const isQuotaReason = (reason: string) => reason === 'quota' || reason === 'credential_quota';

function limitName(t: TFunction, limit: TightLimit) {
  if (limit.labelKey) return t(limit.labelKey, limit.labelParams ?? {});
  if (limit.label) return limit.label;
  return t(limit.id === 'weekly' ? 'quota_reset.limit_weekly' : 'quota_reset.limit_generic');
}

function LockLine({ group, nowMs }: { group: LockGroup; nowMs: number }) {
  const { t, i18n } = useTranslation();
  const models = group.models;
  const extra = models ? models.length - MODELS_SHOWN : 0;
  return (
    <li>
      <IconLock size={13} className={styles.lockIcon} aria-hidden="true" />
      <span>
        {models ? (
          <span className={styles.models} title={models.join(', ')}>
            {models.slice(0, MODELS_SHOWN).join(', ')}
            {extra > 0 && ` ${t('quota_reset.models_more', { count: extra })}`}
          </span>
        ) : (
          t('quota_reset.all_models')
        )}{' '}
        <strong>
          {t('quota_reset.locked_until', {
            moment: formatTankMoment(i18n.language, group.untilMs, nowMs),
            time: formatTankDuration(t, group.untilMs - nowMs),
          })}
        </strong>{' '}
        {!isQuotaReason(group.reason) && (
          <span className={styles.reason}>
            {t(REASON_KEYS[group.reason] ?? 'quota_reset.reason_unknown')}
          </span>
        )}
      </span>
    </li>
  );
}

function LimitLine({ limit, nowMs }: { limit: TightLimit; nowMs: number }) {
  const { t } = useTranslation();
  const name = limitName(t, limit);
  return (
    <li>
      <i className={styles.dot} data-tone={levelTone(limit.remaining)} aria-hidden="true" />
      <span>
        {limit.remaining <= 0
          ? t('quota_reset.limit_empty', { name })
          : t('quota_reset.limit_low', {
              name,
              percent: formatTankPercent(t, Math.max(1, limit.remaining)),
            })}
        {limit.resetMs !== null && limit.resetMs > nowMs && (
          <span className={styles.reason}>
            {' '}
            {t('quota_reset.limit_refills', {
              time: formatTankDuration(t, limit.resetMs - nowMs),
            })}
          </span>
        )}
      </span>
    </li>
  );
}

function resetsText(t: TFunction, language: string, resets: FreeResets, nowMs: number) {
  if (resets.unknown) return t('quota_reset.resets_unknown');
  if (resets.count <= 0) return null;
  const parts = [t('quota_reset.resets_count', { count: resets.count })];
  if (resets.expiresAtMs !== null) {
    parts.push(
      t('quota_reset.resets_expire', {
        moment: formatTankDay(language, resets.expiresAtMs, nowMs),
      })
    );
  }
  if (resets.availableFromMs !== null) {
    parts.push(
      t('quota_reset.resets_wait', {
        time: formatTankDuration(t, resets.availableFromMs - nowMs),
      })
    );
  } else if (resets.needsLimit) {
    parts.push(t('quota_reset.resets_need_limit'));
  }
  return parts.join(', ');
}

function Account({
  account,
  theme,
  onJump,
}: {
  account: RescueAccount;
  theme: ResolvedTheme;
  onJump: (key: string) => void;
}) {
  const { t } = useTranslation();
  const { tank } = account;
  const icon = getAuthFileIcon(tank.provider, theme);
  const type = getTypeLabel(t, tank.provider);
  return (
    <button
      type="button"
      className={styles.account}
      title={tank.name}
      onClick={() => onJump(account.key)}
    >
      <span
        className={styles.icon}
        style={
          isThemeSurfaceIconProvider(tank.provider)
            ? { background: getThemeSurfaceIconBackground(theme) }
            : undefined
        }
      >
        {icon ? <img src={icon} alt="" /> : type.slice(0, 1)}
      </span>
      <span className={styles.name}>
        {type} {tank.shortName}
      </span>
    </button>
  );
}

/** The account's tank from the farm, small: same level, same stripes, same lock. */
function MiniTank({ tank }: { tank: TankModel }) {
  const level = tank.usable;
  return (
    <span
      className={styles.gauge}
      data-failed={tank.status === 'error' || undefined}
      aria-hidden="true"
    >
      <i
        data-tone={levelTone(level)}
        style={{ height: `${level === null ? 0 : Math.max(level > 0 ? 6 : 0, level)}%` }}
      />
      {hasLockBadge(tank) && <IconLock size={16} />}
    </span>
  );
}

export function RescuePanel(props: RescuePanelProps) {
  const { model, entries, nowMs, resolvedTheme, loading, disabled } = props;
  const { onSpend, onUnlock, onRecheck, onDismiss, onJump } = props;
  const { t, i18n } = useTranslation();
  const checking = loading || model.pending > 0;
  const { stopped, attention } = model;

  const title =
    stopped > 0 && attention > 0
      ? t('quota_reset.title_stopped_attention', { count: stopped, attention })
      : stopped > 0
        ? t('quota_reset.title_stopped', { count: stopped })
        : checking
          ? t('quota_reset.title_checking')
          : attention > 0
            ? t('quota_reset.title_attention', { count: attention })
            : t('quota_reset.title_clear');

  const notice = (account: RescueAccount) => (
    <ResetNotice
      entry={entries[account.key]}
      note={account.note}
      disabled={disabled}
      onUnlock={() => onUnlock(account)}
      onRecheck={() => onRecheck(account)}
      onDismiss={() => onDismiss(account.key)}
    />
  );

  const renderRow = (row: RescueRow) => {
    const entry = entries[row.key];
    const busy = Boolean(entry?.phase);
    const waiting = row.note?.kind === 'waiting';
    // The count on screen is the one in doubt, so it is not repeated as a fact.
    const resets = waiting ? null : resetsText(t, i18n.language, row.resets, nowMs);
    const showSpend = row.canSpend && !busy;
    // The notice carries its own retry while an unlock is outstanding.
    const noticeUnlocks =
      entry?.outcome?.kind === 'lock_failed' ||
      (row.note?.kind === 'unlock_owed' && !row.note.seen);
    const showUnlock = row.canUnlock && !noticeUnlocks && !busy;
    // Right after a failed try, the button stays but stops asking to be pressed.
    const urgeSpend = row.primary === 'spend' && !entry?.outcome;
    const spend = showSpend && (
      <button
        key="spend"
        type="button"
        className={styles.spend}
        data-quiet={!urgeSpend || undefined}
        onClick={() => onSpend(row)}
        disabled={disabled}
      >
        {t('quota_reset.spend_button')}
      </button>
    );
    const unlock = showUnlock && (
      <button
        key="unlock"
        type="button"
        className={styles.unlock}
        data-quiet={row.primary !== 'unlock' || undefined}
        onClick={() => onUnlock(row)}
        disabled={disabled}
      >
        {t(row.primary === 'unlock' ? 'quota_reset.unlock_button' : 'quota_reset.unlock_only')}
      </button>
    );

    return (
      <li key={row.key} className={styles.row} data-kind={row.kind}>
        <MiniTank tank={row.tank} />
        <div className={styles.main}>
          <div className={styles.head}>
            <Account account={row} theme={resolvedTheme} onJump={onJump} />
            {row.kind !== 'notice' && (
              <span className={styles.state} data-kind={row.kind}>
                {t(`quota_reset.state_${row.kind}`)}
              </span>
            )}
          </div>
          {(row.locks.length > 0 || row.limits.length > 0) && (
            <ul className={styles.facts}>
              {groupLocks(row.locks).map((group) => (
                <LockLine
                  key={`${group.models?.join() ?? '*'}:${group.untilMs}`}
                  group={group}
                  nowMs={nowMs}
                />
              ))}
              {row.limits.map((limit) => (
                <LimitLine key={limit.id} limit={limit} nowMs={nowMs} />
              ))}
            </ul>
          )}
          {row.kind === 'login' && <p className={styles.hint}>{t('quota_reset.hint_login')}</p>}
          {row.kind === 'blocked' && <p className={styles.hint}>{t('quota_reset.hint_blocked')}</p>}
          {row.hint && !busy && !waiting && !noticeUnlocks && !entry?.outcome && (
            <p className={styles.hint}>{t(`quota_reset.hint_${row.hint}`)}</p>
          )}
          {notice(row)}
        </div>
        <div className={styles.side}>
          {resets && row.kind !== 'login' && <p className={styles.resets}>{resets}</p>}
          {(spend || unlock) && (
            <div className={styles.actions}>
              {row.primary === 'unlock' ? [unlock, spend] : [spend, unlock]}
            </div>
          )}
          {row.kind === 'login' && (
            <a className={styles.unlock} data-quiet href="#/oauth">
              {t('quota_reset.login_button')}
            </a>
          )}
        </div>
      </li>
    );
  };

  return (
    <section className={styles.panel} aria-labelledby="quota-reset-title">
      <header className={styles.header}>
        <h2 id="quota-reset-title">{title}</h2>
        {checking && stopped > 0 && (
          <span className={styles.checking}>{t('quota_reset.still_checking')}</span>
        )}
      </header>

      {model.locksUnknown && !loading && (
        <p className={styles.hint}>{t('quota_reset.locks_unknown')}</p>
      )}

      {model.rows.length > 0 && <ul className={styles.rows}>{model.rows.map(renderRow)}</ul>}

      {model.spare.length > 0 && (
        <div className={styles.spare}>
          <h3>{t('quota_reset.spare_title')}</h3>
          <ul>
            {model.spare.map((account) => (
              <li key={account.key}>
                <Account account={account} theme={resolvedTheme} onJump={onJump} />
                <span className={styles.resets}>
                  {resetsText(t, i18n.language, account.resets, nowMs)}
                </span>
                {account.resets.spendable && (
                  <button
                    type="button"
                    className={styles.spend}
                    data-quiet
                    onClick={() => onSpend(account)}
                    disabled={disabled}
                  >
                    {t('quota_reset.spend_button')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {model.otherLocks.length > 0 && (
        <details className={styles.other}>
          <summary>{t('quota_reset.other_locks', { count: model.otherLocks.length })}</summary>
          <p className={styles.hint}>{t('quota_reset.other_locks_hint')}</p>
          <ul>
            {model.otherLocks.map((account) => (
              <li key={account.key}>
                <Account account={account} theme={resolvedTheme} onJump={onJump} />
                <ul className={styles.facts}>
                  {groupLocks(account.locks).map((group) => (
                    <LockLine
                      key={`${group.models?.join() ?? '*'}:${group.untilMs}`}
                      group={group}
                      nowMs={nowMs}
                    />
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
