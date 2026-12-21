/**
 * Quota page: summary headline, reset section, tank farm, 24-hour refill
 * forecast and a detail row per credential.
 *
 * Behaviour contracts kept from the card-grid version:
 * - every visible credential is read once per visit (useQuotaAutoLoad) and never
 *   polled; Devin keeps its own first-sight query;
 * - the account list alone is re-read every minute while the page is visible. It
 *   asks only the proxy, never a provider, and keeps the lock state honest;
 * - cacheGeneration 会话隔离 + request-id 去重（见 useQuotaBatchLoader）；
 * - 文件列表变化后按 provider 剪枝额度缓存（已删文件不残留）；
 * - useHeaderRefresh 单槽位：本页唯一注册者，全局刷新 = 重取文件列表。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { authFilesApi } from '@/services/api';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { IconRefreshCw, IconSearch, IconX } from '@/components/ui/icons';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { useHeaderRefresh } from '@/hooks/useHeaderRefresh';
import { useInterval } from '@/hooks/useInterval';
import { useNow } from '@/hooks/useNow';
import { prefersReducedMotion, useRevealGroup } from '@/hooks/motion';
import { useAuthStore, useQuotaStore, useThemeStore } from '@/stores';
import type { AuthFileItem, ResolvedTheme } from '@/types';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import { ProviderTabs } from '@/features/authFiles/components/ProviderTabs';
import { QuotaSummary } from './components/QuotaSummary';
import { RescuePanel } from './components/RescuePanel';
import { TankFarm } from './components/TankFarm';
import { RefillForecast } from './components/RefillForecast';
import { QuotaAccountRow } from './components/QuotaAccountRow';
import {
  QUOTA_PAGE_SIZE,
  QUOTA_SORT_MODES,
  QUOTA_TAB_ORDER,
  type QuotaSortMode,
  type QuotaTabId,
} from './constants';
import {
  buildTabCounts,
  canRefreshQuotaAfterList,
  classifyQuotaFiles,
  filterEntriesByTab,
  filterEntriesBySearch,
  paginate,
  sortQuotaEntries,
  type QuotaFileEntry,
} from './logic';
import { readLocks } from './locks';
import { buildRescueModel, type RescueAccount } from './rescueModel';
import { resetKeyOf, useResetStore } from './resetFlow';
import { recordKeyOf } from './resetActions';
import { spendGuard } from './spendGuard';
import { nextRecoveryMs } from './resetSchedule';
import { buildFarmSummary, buildForecastEvents, buildTankModel, type TankModel } from './tankModel';
import { useQuotaAutoLoad } from './hooks/useQuotaAutoLoad';
import { QUOTA_ADAPTERS, getQuotaSetter, type QuotaCardState } from './providers';
import type { QuotaProviderType } from './providers/types';
import { useDevinQuotaAutoLoad } from './providers/devin/useDevinQuotaAutoLoad';
import { useQuotaActions } from './hooks/useQuotaActions';
import { useResetActions, useSettleUnclear, useSpendStatus } from './hooks/useResetActions';
import { useQuotaBatchLoader } from './hooks/useQuotaBatchLoader';
import { isClaudeLoginLost } from './providers/claude/data';
import { readQuotaUiState, writeQuotaUiState } from './uiState';
import styles from './QuotaPage.module.scss';

const TAB_IDS: string[] = ['all', ...QUOTA_TAB_ORDER];
const SKELETON_CARD_COUNT = 6;

const LOCK_REFRESH_MS = 60_000;

const tankKeyOf = (entry: QuotaFileEntry) => resetKeyOf(entry.type, entry.file);

export function QuotaPage() {
  const { t } = useTranslation();
  const connectionStatus = useAuthStore((state) => state.connectionStatus);
  const resolvedTheme: ResolvedTheme = useThemeStore((state) => state.resolvedTheme);

  const [files, setFiles] = useState<AuthFileItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<QuotaTabId>(() => readQuotaUiState()?.tab ?? 'all');
  const [sortMode, setSortMode] = useState<QuotaSortMode>(
    () => readQuotaUiState()?.sortMode ?? 'default'
  );
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  // 页头 + tabs 的入场级联（标题 → meta → 动作 → tabs，级差 70ms）
  const revealRef = useRevealGroup<HTMLDivElement>();

  const disableControls = connectionStatus !== 'connected';

  /* ---------- 文件列表 ---------- */

  const sessionGeneration = useQuotaStore((state) => state.cacheGeneration);
  const [filesGeneration, setFilesGeneration] = useState<number | null>(null);
  const listRequestRef = useRef(0);
  const loadFiles = useCallback(async () => {
    const requestId = ++listRequestRef.current;
    if (connectionStatus !== 'connected') {
      setFiles([]);
      setFilesGeneration(null);
      setLoading(false);
      return;
    }
    const isCurrent = () =>
      requestId === listRequestRef.current &&
      sessionGeneration === useQuotaStore.getState().cacheGeneration;
    setLoading(true);
    setError('');
    try {
      const data = await authFilesApi.list();
      if (!isCurrent()) return;
      setFiles(data?.files || []);
      setFilesGeneration(sessionGeneration);
    } catch (err: unknown) {
      if (!isCurrent()) return;
      const message = err instanceof Error ? err.message : t('notification.refresh_failed');
      setError(message);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [connectionStatus, sessionGeneration, t]);

  // Quiet re-read: new lock state without the loading flag, dropped if a full load started.
  const quietRequestRef = useRef(0);
  const reloadFiles = useCallback(async (): Promise<AuthFileItem[] | null> => {
    if (connectionStatus !== 'connected') return null;
    const requestId = listRequestRef.current;
    const quietId = ++quietRequestRef.current;
    try {
      const data = await authFilesApi.list();
      const current =
        requestId === listRequestRef.current &&
        quietId === quietRequestRef.current &&
        sessionGeneration === useQuotaStore.getState().cacheGeneration;
      if (!current) return null;
      setFiles(data.files);
      return data.files;
    } catch {
      return null;
    }
  }, [connectionStatus, sessionGeneration]);

  const listReady = filesGeneration === sessionGeneration && !error;
  useInterval(
    () => {
      if (document.visibilityState === 'visible') void reloadFiles();
    },
    listReady ? LOCK_REFRESH_MS : null
  );
  useEffect(() => {
    if (!listReady) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') void reloadFiles();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [listReady, reloadFiles]);

  useHeaderRefresh(loadFiles);

  useEffect(() => {
    void loadFiles();
    return () => {
      listRequestRef.current += 1;
    };
  }, [loadFiles]);

  /* ---------- 额度缓存 ----------
   * 排在归类/排序之前：「最快恢复优先」要读它算排序键。 */

  const antigravityQuota = useQuotaStore((state) => state.antigravityQuota);
  const claudeQuota = useQuotaStore((state) => state.claudeQuota);
  const codexQuota = useQuotaStore((state) => state.codexQuota);
  const devinQuota = useQuotaStore((state) => state.devinQuota);
  const kimiQuota = useQuotaStore((state) => state.kimiQuota);
  const metaQuota = useQuotaStore((state) => state.metaQuota);
  const xaiQuota = useQuotaStore((state) => state.xaiQuota);

  const quotaByType = useMemo<Record<QuotaProviderType, Record<string, QuotaCardState>>>(
    () =>
      ({
        antigravity: antigravityQuota,
        claude: claudeQuota,
        codex: codexQuota,
        devin: devinQuota,
        kimi: kimiQuota,
        meta: metaQuota,
        xai: xaiQuota,
      }) as unknown as Record<QuotaProviderType, Record<string, QuotaCardState>>,
    [antigravityQuota, claudeQuota, codexQuota, devinQuota, kimiQuota, metaQuota, xaiQuota]
  );

  const getQuota = useCallback(
    (entry: QuotaFileEntry): QuotaCardState | undefined =>
      quotaByType[entry.type][getQuotaCacheKey(entry.file)],
    [quotaByType]
  );

  /* ---------- 归类 / 过滤 / 排序 / 分页 ---------- */

  // 只在「最快恢复优先」下订阅分钟时钟。默认序下不门控的话，pageItems 每分钟
  // 换一次身份，会反复空转下面那个「刷新全部」的 loading 下降沿 effect。
  const tick = useNow(sortMode !== 'default');
  const sortNow = sortMode === 'default' ? 0 : tick;

  const entries = useMemo(() => classifyQuotaFiles(files), [files]);
  const tabCounts = useMemo(() => buildTabCounts(entries), [entries]);
  const filteredEntries = useMemo(
    () => filterEntriesBySearch(filterEntriesByTab(entries, tab), search),
    [entries, tab, search]
  );
  const handleSearchChange = useCallback((value: string) => {
    setSearch(value);
    setPage(1);
  }, []);

  const resolveNextRecovery = useCallback(
    (entry: QuotaFileEntry) => nextRecoveryMs(entry.type, getQuota(entry), sortNow),
    [getQuota, sortNow]
  );
  // 排序在分页之前：否则「最快恢复」只在当前页内成立。
  const sortedEntries = useMemo(
    () => sortQuotaEntries(filteredEntries, sortMode, resolveNextRecovery),
    [filteredEntries, sortMode, resolveNextRecovery]
  );

  const { pageItems, currentPage, totalPages } = useMemo(
    () => paginate(sortedEntries, page, QUOTA_PAGE_SIZE),
    [sortedEntries, page]
  );

  const handleTabChange = useCallback((next: string) => {
    setTab(next as QuotaTabId);
    setPage(1);
    writeQuotaUiState({ tab: next as QuotaTabId });
  }, []);

  const handleSortModeChange = useCallback((next: string) => {
    setSortMode(next as QuotaSortMode);
    setPage(1);
    writeQuotaUiState({ sortMode: next as QuotaSortMode });
  }, []);

  const sortOptions = useMemo(
    () =>
      QUOTA_SORT_MODES.map((mode) => ({ value: mode, label: t(`quota_management.sort_${mode}`) })),
    [t]
  );

  // 剪枝：文件列表落定后，各 provider 缓存只保留仍存在的凭证
  useEffect(() => {
    if (loading || error || filesGeneration !== sessionGeneration) return;
    const survivorsByType = new Map<QuotaProviderType, Set<string>>(
      QUOTA_TAB_ORDER.map((type) => [type, new Set<string>()])
    );
    entries.forEach((entry) => survivorsByType.get(entry.type)?.add(getQuotaCacheKey(entry.file)));

    QUOTA_TAB_ORDER.forEach((type) => {
      const survivors = survivorsByType.get(type) ?? new Set<string>();
      const setQuota = getQuotaSetter(QUOTA_ADAPTERS[type]);
      setQuota((prev) => {
        const staleKeys = Object.keys(prev).filter((name) => !survivors.has(name));
        if (staleKeys.length === 0) return prev;
        const next = { ...prev };
        staleKeys.forEach((name) => delete next[name]);
        return next;
      });
    });
  }, [entries, error, filesGeneration, loading, sessionGeneration]);

  /* ---------- 加载与操作 ---------- */

  const { batchLoading, loadQuota } = useQuotaBatchLoader();
  const { refreshQuota } = useQuotaActions(disableControls);
  const { spendReset, unlock, recheck } = useResetActions({
    disabled: disableControls,
    refreshList: reloadFiles,
  });
  const spendStatusOf = useSpendStatus();
  const resetEntries = useResetStore((state) => state.entries);
  const dismissReset = useResetStore((state) => state.dismiss);

  const pendingRefreshRef = useRef<number | null>(null);
  const prevLoadingRef = useRef(loading);

  // 刷新全部：先重取文件列表，待其落定（loading 下降沿）再批量拉当前页额度
  const handleRefreshAll = useCallback(() => {
    if (disableControls) return;
    pendingRefreshRef.current = sessionGeneration;
    void loadFiles();
  }, [disableControls, loadFiles, sessionGeneration]);

  useEffect(() => {
    const wasLoading = prevLoadingRef.current;
    prevLoadingRef.current = loading;

    const requestedSession = pendingRefreshRef.current;
    if (requestedSession === null) return;
    if (requestedSession !== sessionGeneration) {
      pendingRefreshRef.current = null;
      return;
    }
    if (loading || !wasLoading) return;

    pendingRefreshRef.current = null;
    if (
      canRefreshQuotaAfterList(
        requestedSession,
        sessionGeneration,
        filesGeneration,
        Boolean(error),
        disableControls
      )
    ) {
      void loadQuota(pageItems);
    }
  }, [disableControls, error, filesGeneration, loading, loadQuota, pageItems, sessionGeneration]);

  const autoLoadDisabled =
    disableControls ||
    loading ||
    batchLoading ||
    Boolean(error) ||
    filesGeneration !== sessionGeneration;
  // The reset section covers every account, so the ones that can hold resets are
  // read whatever tab or page is open. Capped like a page.
  const autoLoadItems = useMemo(() => {
    const shown = new Set(pageItems);
    const resettable = entries.filter((entry) => QUOTA_ADAPTERS[entry.type].spendReset);
    return [
      ...pageItems,
      ...resettable.slice(0, QUOTA_PAGE_SIZE).filter((entry) => !shown.has(entry)),
    ];
  }, [entries, pageItems]);
  useQuotaAutoLoad(autoLoadItems, autoLoadDisabled, getQuota, loadQuota);

  useDevinQuotaAutoLoad(
    pageItems,
    disableControls ||
      loading ||
      batchLoading ||
      Boolean(error) ||
      filesGeneration !== sessionGeneration,
    loadQuota
  );

  const canUseActions = !disableControls && !loading && filesGeneration === sessionGeneration;

  /* ---------- tanks, summary, forecast ---------- */

  const clockNow = useNow();
  const toTank = useCallback(
    (entry: QuotaFileEntry): TankModel =>
      buildTankModel({
        key: tankKeyOf(entry),
        name: entry.file.name,
        email: entry.file.email,
        provider: entry.type,
        quota: getQuota(entry),
        locks: readLocks(entry.file, clockNow),
        loginLost: isClaudeLoginLost(entry.file),
        nowMs: clockNow,
      }),
    [clockNow, getQuota]
  );
  const allTanks = useMemo(() => entries.map(toTank), [entries, toTank]);
  const tankByKey = useMemo(() => new Map(allTanks.map((tank) => [tank.key, tank])), [allTanks]);
  const pageTanks = useMemo(() => pageItems.map(toTank), [pageItems, toTank]);
  const summary = useMemo(
    () => buildFarmSummary(allTanks, QUOTA_TAB_ORDER, clockNow),
    [allTanks, clockNow]
  );
  const rescue = useMemo(
    () =>
      buildRescueModel(
        entries.map((entry, index) => {
          const quota = getQuota(entry);
          const adapter = QUOTA_ADAPTERS[entry.type];
          const { blocked, note } = spendStatusOf(entry.file, adapter, quota);
          return {
            key: tankKeyOf(entry),
            file: entry.file,
            provider: entry.type,
            quota,
            tank: allTanks[index],
            canSpend: quota?.status === 'success' && Boolean(adapter.canResetQuota?.(quota)),
            spendBlocked: blocked,
            note,
          };
        }),
        resetEntries,
        clockNow
      ),
    [allTanks, clockNow, entries, getQuota, resetEntries, spendStatusOf]
  );
  const waiting = useMemo(
    () =>
      entries.map((entry) => {
        const adapter = QUOTA_ADAPTERS[entry.type];
        const { note } = spendStatusOf(entry.file, adapter, getQuota(entry));
        return { file: entry.file, adapter, note };
      }),
    [entries, getQuota, spendStatusOf]
  );
  useSettleUnclear(waiting, recheck);
  const forecastEvents = useMemo(
    () => buildForecastEvents(pageTanks, clockNow),
    [pageTanks, clockNow]
  );
  const forecastProviders = useMemo(
    () => QUOTA_TAB_ORDER.filter((type) => pageItems.some((entry) => entry.type === type)),
    [pageItems]
  );

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const rowNodes = useRef(new Map<string, HTMLElement>());
  const entryByKey = useMemo(
    () => new Map(entries.map((entry) => [tankKeyOf(entry), entry])),
    [entries]
  );

  const jumpTo = useCallback(
    (key: string) => {
      const entry = entryByKey.get(key);
      if (!entry) return;
      // A credential on another tab or page is brought into view first.
      if (!pageItems.some((item) => tankKeyOf(item) === key)) {
        setTab('all');
        setSearch('');
        const index = sortQuotaEntries(entries, sortMode, resolveNextRecovery).findIndex(
          (item) => tankKeyOf(item) === key
        );
        setPage(Math.floor(Math.max(0, index) / QUOTA_PAGE_SIZE) + 1);
      }
      setSelectedKey(key);
      window.requestAnimationFrame(() =>
        rowNodes.current.get(key)?.scrollIntoView({
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          block: 'center',
        })
      );
    },
    [entries, entryByKey, pageItems, resolveNextRecovery, sortMode]
  );

  const rescueByKey = useMemo(() => new Map(rescue.rows.map((row) => [row.key, row])), [rescue]);
  const spendOn = useCallback(
    (key: string) => {
      const entry = entryByKey.get(key);
      const tank = tankByKey.get(key);
      if (!entry || !tank) return;
      const row = rescueByKey.get(key);
      const left = [tank.level, tank.weekly].filter((value): value is number => value !== null);
      // Warn when the reset would go to waste: nothing is near its limit, or only a lock is in the way.
      const wasteful = !row?.limits.length || row.hint === 'unlock_is_enough';
      spendReset(
        entry.file,
        QUOTA_ADAPTERS[entry.type],
        wasteful && left.length > 0 ? Math.min(...left) : null
      );
    },
    [entryByKey, rescueByKey, spendReset, tankByKey]
  );
  const handleRescueSpend = useCallback(
    (account: RescueAccount) => spendOn(account.key),
    [spendOn]
  );
  const handleRescueUnlock = useCallback(
    (account: RescueAccount) => {
      const entry = entryByKey.get(account.key);
      if (entry) unlock(entry.file, QUOTA_ADAPTERS[entry.type]);
    },
    [entryByKey, unlock]
  );
  const handleRescueRecheck = useCallback(
    (account: RescueAccount) => {
      const entry = entryByKey.get(account.key);
      if (entry) recheck(entry.file, QUOTA_ADAPTERS[entry.type]);
    },
    [entryByKey, recheck]
  );
  const handleDismiss = useCallback(
    (key: string) => {
      dismissReset(key);
      const entry = entryByKey.get(key);
      if (!entry) return;
      const { apiBase } = useAuthStore.getState();
      spendGuard.markSeen(recordKeyOf(apiBase, QUOTA_ADAPTERS[entry.type], entry.file));
    },
    [dismissReset, entryByKey]
  );

  const handleTankSelect = useCallback(
    (tank: TankModel) => {
      const entry = entryByKey.get(tank.key);
      if (!entry) return;
      if (tank.status === 'idle' || tank.status === 'error') {
        if (canUseActions && !entry.file.disabled) {
          void refreshQuota(entry.file, QUOTA_ADAPTERS[entry.type]);
        }
        return;
      }
      if (selectedKey === tank.key) {
        setSelectedKey(null);
        return;
      }
      jumpTo(tank.key);
    },
    [canUseActions, entryByKey, jumpTo, refreshQuota, selectedKey]
  );

  /* ---------- render ---------- */

  const isEmpty = !loading && filteredEntries.length === 0;
  const refreshing = loading || batchLoading;

  return (
    <div className={styles.page} ref={revealRef}>
      <h1 className={styles.title} data-reveal>
        {t('quota_management.title')}
      </h1>

      <QuotaSummary
        summary={summary}
        nowMs={clockNow}
        listLoading={loading}
        resolvedTheme={resolvedTheme}
        onJump={jumpTo}
      />

      {(entries.length > 0 || (loading && !error)) && (
        <RescuePanel
          model={rescue}
          entries={resetEntries}
          nowMs={clockNow}
          resolvedTheme={resolvedTheme}
          loading={loading && entries.length === 0}
          disabled={!canUseActions}
          onSpend={handleRescueSpend}
          onUnlock={handleRescueUnlock}
          onRecheck={handleRescueRecheck}
          onDismiss={handleDismiss}
          onJump={jumpTo}
        />
      )}

      <section className={styles.workbench}>
        {/* 提供商导航与搜索工具栏分层，避免不同控件争夺视觉焦点。 */}
        <div className={styles.tabsRow} data-reveal>
          <ProviderTabs
            types={TAB_IDS}
            counts={tabCounts}
            active={tab}
            resolvedTheme={resolvedTheme}
            onChange={handleTabChange}
          />
        </div>

        <div className={styles.toolbar}>
          <div className={styles.search}>
            <IconSearch size={16} className={styles.searchIcon} aria-hidden="true" />
            <input
              ref={searchInputRef}
              className={styles.searchInput}
              type="search"
              value={search}
              onChange={(event) => handleSearchChange(event.target.value)}
              placeholder={t('quota_management.search_placeholder')}
              aria-label={t('quota_management.search_label')}
            />
            {search && (
              <button
                type="button"
                className={styles.clearSearch}
                aria-label={t('quota_management.search_clear')}
                title={t('quota_management.search_clear')}
                onClick={() => {
                  handleSearchChange('');
                  searchInputRef.current?.focus();
                }}
              >
                <IconX size={14} aria-hidden="true" />
              </button>
            )}
          </div>
          <div className={styles.sort}>
            <Select
              value={sortMode}
              options={sortOptions}
              onChange={handleSortModeChange}
              ariaLabel={t('quota_management.sort_label')}
              size="sm"
            />
          </div>
          <button
            type="button"
            className={styles.refreshAll}
            onClick={handleRefreshAll}
            disabled={disableControls || refreshing}
          >
            <IconRefreshCw size={14} className={refreshing ? styles.spinning : undefined} />
            {t('quota_management.refresh_all_credentials')}
          </button>
        </div>

        {error && (
          <div className={styles.errorBanner} role="alert">
            {error}
          </div>
        )}

        {loading && pageItems.length === 0 ? (
          <div className={styles.skeletonFarm} aria-hidden="true">
            {Array.from({ length: SKELETON_CARD_COUNT }, (_, index) => (
              <Skeleton key={index} height={250} rounded={14} />
            ))}
          </div>
        ) : isEmpty ? (
          <EmptyState
            title={
              search.trim()
                ? t('quota_management.search_empty_title')
                : tab === 'all'
                  ? t('quota_management.empty_title')
                  : t(`${QUOTA_ADAPTERS[tab].i18nPrefix}.empty_title`)
            }
            description={
              search.trim()
                ? t('quota_management.search_empty_desc')
                : tab === 'all'
                  ? t('quota_management.empty_desc')
                  : t(`${QUOTA_ADAPTERS[tab].i18nPrefix}.empty_desc`)
            }
            action={
              search.trim() ? (
                <Button variant="secondary" size="sm" onClick={() => handleSearchChange('')}>
                  {t('quota_management.search_clear')}
                </Button>
              ) : tab === 'all' ? undefined : (
                <Button variant="secondary" size="sm" onClick={() => handleTabChange('all')}>
                  {t('auth_files.filter_all')}
                </Button>
              )
            }
          />
        ) : (
          <TankFarm
            tanks={pageTanks}
            nowMs={clockNow}
            selectedKey={selectedKey}
            resolvedTheme={resolvedTheme}
            onSelect={handleTankSelect}
          />
        )}

        {!loading && filteredEntries.length > QUOTA_PAGE_SIZE && (
          <div className={styles.pagination}>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setPage(Math.max(1, currentPage - 1))}
              disabled={currentPage <= 1}
            >
              {t('auth_files.pagination_prev')}
            </Button>
            <div className={styles.pageInfo}>
              {t('auth_files.pagination_info', {
                current: currentPage,
                total: totalPages,
                count: filteredEntries.length,
              })}
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setPage(Math.min(totalPages, currentPage + 1))}
              disabled={currentPage >= totalPages}
            >
              {t('auth_files.pagination_next')}
            </Button>
          </div>
        )}
      </section>

      {pageItems.length > 0 && (
        <section className={styles.section}>
          <div className={styles.sectionHead}>
            <h2>{t('quota_tank.forecast_title')}</h2>
            <p>{t('quota_tank.forecast_desc')}</p>
          </div>
          <RefillForecast
            events={forecastEvents}
            providers={forecastProviders}
            nowMs={clockNow}
            resolvedTheme={resolvedTheme}
            onJump={jumpTo}
          />
        </section>
      )}

      {pageItems.length > 0 && (
        <section className={styles.section}>
          <div className={styles.sectionHead}>
            <h2>{t('quota_tank.accounts_title')}</h2>
            <p>{t('quota_tank.accounts_desc')}</p>
          </div>
          <div className={styles.rows}>
            {pageItems.map((entry) => {
              const key = tankKeyOf(entry);
              const stop = tankByKey.get(key)?.stopped;
              return (
                <QuotaAccountRow
                  key={key}
                  ref={(node) => {
                    if (node) rowNodes.current.set(key, node);
                    else rowNodes.current.delete(key);
                  }}
                  entry={entry}
                  quota={getQuota(entry)}
                  resolvedTheme={resolvedTheme}
                  selected={selectedKey === key}
                  canRefresh={canUseActions && !entry.file.disabled}
                  busy={Boolean(resetEntries[key]?.phase)}
                  spendOff={
                    stop === 'login' ||
                    stop === 'blocked' ||
                    spendStatusOf(entry.file, QUOTA_ADAPTERS[entry.type], getQuota(entry)).blocked
                  }
                  freeResets={tankByKey.get(key)?.freeResets ?? 0}
                  onRefresh={() => void refreshQuota(entry.file, QUOTA_ADAPTERS[entry.type])}
                  onReset={() => spendOn(key)}
                />
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
