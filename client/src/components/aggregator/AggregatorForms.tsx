import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertCircle, Camera, Info, Keyboard, Plus, Star, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { aggregatorMutate, captureShopItemFromGame, createAggregatorIdentityProfileId, formatAggregatorIdentityLabel, getAggregatorIdentity, getAggregatorIdentityStore, getShopOcrHotkey, releaseShopOcrSession, saveAggregatorIdentityStore, setShopOcrHotkey, getAggregatorClientToken, normalizeStarCode, setAggregatorOwnerToken, splitShopItemNames } from '@/services/aggregatorService';
import type { AggregatorChannel, AggregatorIdentity, AggregatorIdentityProfile, AggregatorItem, AggregatorMutateRequest } from '@/types/aggregator';
import { AggregatorDialog, Field, inputClass, buttonClass, primaryClass } from './AggregatorDialog';
import { CatalogItemNameInput } from './CatalogItemNameInput';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { CHANNEL_OWNER_ENDPOINT, FEATURED_FLOWER_TYPES, DEFAULT_VEGETABLE_CROPS, validateIdentityInput, validateShopPublishInput, validateVegetableRows, validateFlowerRows, validateConsignmentInput, validateWantedInput, extractOwnerEntriesFromMutationResponse, extractWantedMatches, buildVegetableTitle, buildVegetableContent, getCropPriceRange, type VegetableRowInput } from './aggregatorUtils';
import { marketItemName } from './aggregatorLocale';
import { buildPublishDraftIfDirty, clearPublishDraft, hasUnsavedPublishDraft, loadPublishDraft, resolvePublishDraftIdentity, retainUnsentVegetableRows, savePublishDraft, type PublishDraft } from './aggregatorDraft';
import { getAggregatorErrorKey } from './aggregatorUtils';
import { appendShopItemName, checkShopItemNames, formatShortcutFromKeyEvent, getShopOcrErrorKey, replaceShopItemName, type CatalogItemCheckResult } from './shopCatalogValidation';
import { isTauri } from '@/utils/paths';

const MAX_SAVED_IDENTITIES = 20;
const MAX_SHOP_CATALOG_CHECK_ITEMS = 50;

// Serialize native global-shortcut register/unregister across hotkey switches & StrictMode remounts.
let shopOcrHotkeyPending: Promise<void> = Promise.resolve();

const sameIdentity = (a: AggregatorIdentity, b: AggregatorIdentity) =>
  normalizeStarCode(a.starCode) === normalizeStarCode(b.starCode) &&
  a.authorName.trim() === b.authorName.trim() &&
  a.authorUid.trim() === b.authorUid.trim();

function makeEmptyProfile(): AggregatorIdentityProfile {
  return { id: createAggregatorIdentityProfileId(), label: '', starCode: '', authorName: '', authorUid: '' };
}

export function IdentityFields({ value, onChange }: { value: AggregatorIdentity; onChange: (next: AggregatorIdentity) => void }) {
  const { t } = useTranslation();
  return <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
    <Field label={t('aggregator.starCode')}><input className={inputClass} value={value.starCode} placeholder="AB12CD34" maxLength={20} onChange={e => onChange({ ...value, starCode: normalizeStarCode(e.target.value) })} autoComplete="off" /></Field>
    <Field label={t('aggregator.authorName')}><input className={inputClass} value={value.authorName} maxLength={30} onChange={e => onChange({ ...value, authorName: e.target.value })} /></Field>
    <Field label={t('aggregator.authorUid')}><input className={inputClass} inputMode="numeric" value={value.authorUid} maxLength={9} onChange={e => onChange({ ...value, authorUid: e.target.value })} /></Field>
  </div>;
}

/** 多身份快捷切换器：仅当本机保存了 2 个及以上身份时显示，单身份玩家仍默认无感使用。 */
export function IdentitySwitcher({
  profiles,
  defaultId,
  value,
  onSelect,
  compact = false,
  disabled = false,
}: {
  profiles: readonly AggregatorIdentityProfile[];
  defaultId: string | null;
  value: AggregatorIdentity;
  onSelect: (identity: AggregatorIdentity) => void;
  compact?: boolean;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  if (profiles.length <= 1) return null;

  const matched = profiles.find(profile => sameIdentity(profile, value));
  const labelOf = (profile: AggregatorIdentityProfile, index: number) =>
    formatAggregatorIdentityLabel(profile, t('aggregator.identityItemTitle', { count: index + 1 }));

  if (compact || profiles.length > 4) {
    return <SelectDropdown
      align="end"
      ariaLabel={t('aggregator.switchIdentity')}
      placeholder={t('aggregator.customIdentity')}
      disabled={disabled}
      value={matched?.id ?? ''}
      onChange={val => {
        const picked = profiles.find(profile => profile.id === val);
        if (picked) onSelect({ starCode: picked.starCode, authorName: picked.authorName, authorUid: picked.authorUid });
      }}
      className={compact ? 'w-[184px] max-w-full shrink-0' : 'w-full sm:w-[240px] max-w-full'}
      triggerClassName="!h-8 text-xs"
      minMenuWidth={200}
      options={profiles.map((profile, index) => ({
        value: profile.id,
        label: `${labelOf(profile, index)}${profile.id === defaultId ? ` · ${t('aggregator.identityDefault')}` : ''}`,
        leading: profile.id === defaultId ? <Star className="w-3 h-3 text-accent fill-current shrink-0" /> : undefined,
      }))}
    />;
  }

  return <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('aggregator.switchIdentity')}>
    <span className="text-xs font-medium text-text-secondary mr-1">{t('aggregator.switchIdentity')}</span>
    {profiles.map((profile, index) => {
      const active = matched?.id === profile.id;
      const isDefault = profile.id === defaultId;
      return <button
        key={profile.id}
        type="button"
        disabled={disabled}
        aria-pressed={active}
        className={`${buttonClass} !px-2.5 !py-1 !min-h-8 text-xs ${active ? 'aggregator-primary' : ''}`}
        onClick={() => onSelect({ starCode: profile.starCode, authorName: profile.authorName, authorUid: profile.authorUid })}
      >
        {isDefault && <Star className="w-3 h-3 shrink-0 fill-current" />}
        <span className="truncate max-w-44">{labelOf(profile, index)}</span>
      </button>;
    })}
  </div>;
}

export function IdentityDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const initialStore = useRef(getAggregatorIdentityStore());
  const [profiles, setProfiles] = useState<AggregatorIdentityProfile[]>(() => {
    if (initialStore.current.profiles.length > 0) return initialStore.current.profiles;
    return [makeEmptyProfile()];
  });
  const [defaultId, setDefaultId] = useState<string | null>(() => {
    if (initialStore.current.profiles.length > 0) return initialStore.current.defaultId ?? initialStore.current.profiles[0].id;
    return null;
  });
  const [error, setError] = useState('');

  const effectiveDefaultId =
    defaultId && profiles.some(p => p.id === defaultId) ? defaultId : (profiles[0]?.id ?? null);

  const updateProfile = (id: string, patch: Partial<AggregatorIdentityProfile>) => {
    setError('');
    setProfiles(prev => prev.map(profile => profile.id === id ? { ...profile, ...patch } : profile));
  };
  const addProfile = () => {
    if (profiles.length >= MAX_SAVED_IDENTITIES) return;
    const next = makeEmptyProfile();
    setProfiles(prev => [...prev, next]);
    if (!effectiveDefaultId) setDefaultId(next.id);
  };

  const removeProfile = (id: string) => {
    setError('');
    setProfiles(prev => {
      const next = prev.filter(profile => profile.id !== id);
      if (effectiveDefaultId === id) {
        setDefaultId(next[0]?.id ?? null);
      }
      return next;
    });
  };

  const save = () => {
    setError('');
    const nonEmpty: AggregatorIdentityProfile[] = [];
    for (let i = 0; i < profiles.length; i++) {
      const profile = profiles[i];
      const hasAny = Boolean(
        profile.label.trim() ||
        profile.starCode.trim() ||
        profile.authorName.trim() ||
        profile.authorUid.trim(),
      );
      if (!hasAny) continue;
      const issue = validateIdentityInput({ ...profile, requireStarCode: false });
      if (issue) {
        const prefix = profiles.length > 1 ? `${t('aggregator.identityItemTitle', { count: i + 1 })} · ` : '';
        setError(`${prefix}${t(`aggregator.validation.${issue.code}`)}`);
        return;
      }
      nonEmpty.push(profile);
    }
    try {
      saveAggregatorIdentityStore({ profiles: nonEmpty, defaultId: effectiveDefaultId });
      toast.success(t('aggregator.identitySaved'));
      onClose();
    } catch {
      setError(t('aggregator.validation.invalid_star_code'));
    }
  };

  return <AggregatorDialog
    width={620}
    title={t('aggregator.identityTitle')}
    onClose={onClose}
    footer={<>
      <button type="button" className={`${buttonClass} mr-auto`} disabled={profiles.length >= MAX_SAVED_IDENTITIES} onClick={addProfile}>
        <Plus className="w-4 h-4" />{t('aggregator.addIdentity')}
      </button>
      <button type="button" className={buttonClass} onClick={onClose}>{t('common.cancel')}</button>
      <button type="button" className={primaryClass} onClick={save}>{t('common.save')}</button>
    </>}
  >
    <p className="text-sm text-text-secondary">{t('aggregator.identityHint')}</p>
    {profiles.length === 0 ? (
      <p className="rounded-[8px] border border-dashed border-border-strong bg-bg-elevated px-4 py-6 text-center text-sm text-text-muted">{t('aggregator.identityEmpty')}</p>
    ) : (
      <div className="space-y-3">
        {profiles.map((profile, index) => {
          const isDefault = profile.id === effectiveDefaultId;
          return <section key={profile.id} className={`rounded-[10px] border p-3.5 space-y-3 transition-colors ${isDefault ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)]' : 'border-border bg-bg-canvas'}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <span className="text-xs font-semibold text-text-secondary shrink-0">
                  {t('aggregator.identityItemTitle', { count: index + 1 })}
                </span>
                <input
                  className={`${inputClass} !h-8 !py-0 text-xs max-w-48`}
                  aria-label={t('aggregator.identityLabel')}
                  placeholder={t('aggregator.identityLabelPlaceholder')}
                  value={profile.label}
                  maxLength={20}
                  onChange={e => updateProfile(profile.id, { label: e.target.value })}
                />
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  aria-pressed={isDefault}
                  className={`${buttonClass} !px-2.5 !py-1 !min-h-8 text-xs ${isDefault ? 'border-[var(--mp-selected-border)] bg-bg-elevated text-accent font-semibold' : ''}`}
                  onClick={() => setDefaultId(profile.id)}
                >
                  <Star className={`w-3.5 h-3.5 ${isDefault ? 'fill-current' : ''}`} />
                  {isDefault ? t('aggregator.identityDefault') : t('aggregator.setDefaultIdentity')}
                </button>
                <button
                  type="button"
                  className={`${buttonClass} !px-2 !py-1 !min-h-8 text-xs hover:text-error hover:border-error/40`}
                  aria-label={t('aggregator.removeIdentity')}
                  title={t('aggregator.removeIdentity')}
                  onClick={() => removeProfile(profile.id)}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
            <IdentityFields value={profile} onChange={next => updateProfile(profile.id, next)} />
          </section>;
        })}
      </div>
    )}
    {error && <p role="alert" className="text-error text-sm">{error}</p>}
  </AggregatorDialog>;
}

export function PublishDialog({ channel, onClose, onPublished }: { channel: AggregatorChannel; onClose: () => void; onPublished: (matches: AggregatorItem[]) => void }) {
  const { t, i18n } = useTranslation(); const id = useId(), lock = useRef(false);
  const initialized = useRef(false), publishedRef = useRef(false), savedIdentityRef = useRef<AggregatorIdentity>({ starCode: '', authorName: '', authorUid: '' });
  const savedStoreRef = useRef<{ profiles: AggregatorIdentityProfile[]; defaultId: string | null }>({ profiles: [], defaultId: null });
  const initialDraftRef = useRef<PublishDraft | null>(null);
  if (!initialized.current) { savedStoreRef.current = getAggregatorIdentityStore(); savedIdentityRef.current = getAggregatorIdentity(); initialDraftRef.current = loadPublishDraft(channel); initialized.current = true; }
  const savedProfiles = savedStoreRef.current.profiles;
  const defaultProfileId = savedStoreRef.current.defaultId;
  const flowerProfiles = savedProfiles.filter(profile => Boolean(profile.starCode));
  const initialDraft = initialDraftRef.current;
  const restoredIdentity = resolvePublishDraftIdentity(initialDraft, savedIdentityRef.current);
  const [identity, setIdentity] = useState<AggregatorIdentity>(restoredIdentity), [names, setNames] = useState(initialDraft?.channel === 'shop' ? initialDraft.names : ''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const namesRef = useRef(names);
  namesRef.current = names;
  const [itemName, setItemName] = useState(initialDraft?.channel === 'wanted' ? initialDraft.itemName : ''), [itemCount, setItemCount] = useState(initialDraft && 'itemCount' in initialDraft ? initialDraft.itemCount : '1'), [post, setPost] = useState(initialDraft?.channel === 'wanted' ? initialDraft.post : '');
  const [vegetables, setVegetables] = useState<VegetableRowInput[]>(() => initialDraft?.channel === 'vegetable_price' ? initialDraft.vegetables : [{ starCode: savedIdentityRef.current.starCode, authorName: savedIdentityRef.current.authorName, gameUid: savedIdentityRef.current.authorUid, cropName: '小麦', price: '', note: '' }]);
  const [flowers, setFlowers] = useState(() => initialDraft?.channel === 'featured_flower' ? initialDraft.flowers : [{ flower: FEATURED_FLOWER_TYPES[0] as string, starCode: savedIdentityRef.current.starCode }]);
  const [consignments, setConsignments] = useState(() => initialDraft?.channel === 'consignment' ? initialDraft.consignments : [{ itemName: '', itemCount: '1' }]);
  const [restoredFromDraft, setRestoredFromDraft] = useState(initialDraft !== null);
  const [catalogChecks, setCatalogChecks] = useState<CatalogItemCheckResult[]>([]);
  const [catalogChecking, setCatalogChecking] = useState(false);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [ocrHotkey, setOcrHotkey] = useState(() => getShopOcrHotkey());
  const [ocrHotkeyEnabled, setOcrHotkeyEnabled] = useState(true);
  const [recordingHotkey, setRecordingHotkey] = useState(false);
  const [ocrHotkeyError, setOcrHotkeyError] = useState('');
  const ocrLockRef = useRef(false);
  const lastOcrTriggerRef = useRef(0);
  const catalogCacheRef = useRef(new Map<string, CatalogItemCheckResult>());
  const catalogSeqRef = useRef(0);
  const invalidCatalogItems = catalogChecks.filter(item => item.status === 'invalid');

  const triggerShopOcrCapture = useCallback(async () => {
    if (ocrLockRef.current || lock.current) return;
    const now = Date.now();
    if (now - lastOcrTriggerRef.current < 500) return;
    lastOcrTriggerRef.current = now;
    ocrLockRef.current = true;
    setOcrBusy(true);
    try {
      const result = await captureShopItemFromGame();
      const captured = result.itemName?.trim() ?? '';
      if (!captured) {
        toast.info(t('aggregator.ocr.noItemFound'), { id: 'aggregator-shop-ocr' });
        return;
      }
      setError('');
      const res = appendShopItemName(namesRef.current, captured);
      if (res.added) {
        namesRef.current = res.next;
        setNames(res.next);
        toast.success(t('aggregator.ocr.captured', { name: captured }), { id: 'aggregator-shop-ocr' });
      } else {
        toast.info(t('aggregator.ocr.duplicate', { name: captured }), { id: 'aggregator-shop-ocr' });
      }
    } catch (cause) {
      toast.error(t(getShopOcrErrorKey(cause)), { id: 'aggregator-shop-ocr' });
    } finally {
      ocrLockRef.current = false;
      setOcrBusy(false);
    }
  }, [t]);

  useEffect(() => {
    if (channel !== 'shop' || !isTauri()) return;
    return () => {
      void releaseShopOcrSession().catch(() => {});
    };
  }, [channel]);

  useEffect(() => {
    if (channel !== 'shop' || !isTauri() || !ocrHotkeyEnabled || recordingHotkey) {
      setOcrHotkeyError('');
      return;
    }
    const accelerator = ocrHotkey.replace(/^Ctrl\+/i, 'CommandOrControl+');
    let disposed = false;
    let registered = false;

    const registerShortcut = async () => {
      if (disposed) return;
      try {
        const mod = await import('@tauri-apps/plugin-global-shortcut');
        if (disposed) return;
        await mod.register(accelerator, event => {
          if (event.state === 'Pressed') {
            void triggerShopOcrCapture();
          }
        });
        if (disposed) {
          await mod.unregister(accelerator).catch(() => {});
          return;
        }
        registered = true;
        setOcrHotkeyError('');
      } catch {
        if (!disposed) {
          setOcrHotkeyError(t('aggregator.ocr.hotkeyFailed', { hotkey: ocrHotkey }));
        }
      }
    };

    const cleanupShortcut = async () => {
      if (!registered) return;
      registered = false;
      try {
        const mod = await import('@tauri-apps/plugin-global-shortcut');
        await mod.unregister(accelerator);
      } catch {
        // Ignore already-unregistered shortcut errors during teardown.
      }
    };

    shopOcrHotkeyPending = shopOcrHotkeyPending.then(registerShortcut).catch(() => {});
    return () => {
      disposed = true;
      shopOcrHotkeyPending = shopOcrHotkeyPending.then(cleanupShortcut).catch(() => {});
    };
  }, [channel, ocrHotkey, ocrHotkeyEnabled, recordingHotkey, triggerShopOcrCapture, t]);

  useEffect(() => {
    if (!recordingHotkey) return;
    document.documentElement.dataset.maapetitKeyCapture = 'active';
    const finishRecording = () => {
      document.documentElement.dataset.maapetitKeyCapture = String(Date.now() + 300);
      setRecordingHotkey(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        finishRecording();
        return;
      }
      const next = formatShortcutFromKeyEvent(event);
      if (!next) return;
      const saved = setShopOcrHotkey(next);
      setOcrHotkey(saved);
      setOcrHotkeyEnabled(true);
      finishRecording();
      toast.success(t('aggregator.ocr.hotkeyUpdated', { hotkey: saved }), { id: 'aggregator-shop-ocr-key' });
    };
    const onWindowBlur = () => {
      finishRecording();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onWindowBlur);
      document.documentElement.dataset.maapetitKeyCapture = String(Date.now() + 300);
    };
  }, [recordingHotkey, t]);
  useEffect(() => {
    if (channel !== 'shop') {
      setCatalogChecks([]);
      setCatalogChecking(false);
      return;
    }
    const items = splitShopItemNames(names)
      .slice(0, MAX_SHOP_CATALOG_CHECK_ITEMS)
      .filter(name => Array.from(name).length <= 15);
    if (items.length === 0) {
      catalogSeqRef.current += 1;
      setCatalogChecks([]);
      setCatalogChecking(false);
      return;
    }
    const seq = ++catalogSeqRef.current;
    const allCached = items.every(name => {
      const cached = catalogCacheRef.current.get(name);
      return cached && cached.status !== 'error';
    });
    if (allCached) {
      setCatalogChecks(items.map(name => catalogCacheRef.current.get(name)!));
      setCatalogChecking(false);
      return;
    }
    setCatalogChecking(true);
    const timer = setTimeout(() => {
      void checkShopItemNames(items, undefined, { cache: catalogCacheRef.current }).then(results => {
        if (catalogSeqRef.current !== seq) return;
        setCatalogChecks(results);
        setCatalogChecking(false);
      });
    }, 350);
    return () => {
      clearTimeout(timer);
    };
  }, [channel, names]);
  const applyCatalogCorrection = (wrongName: string, correctedName: string) => {
    setError('');
    setNames(prev => replaceShopItemName(prev, wrongName, correctedName));
  };
  const form = channel === 'shop' ? { names, identity }
    : channel === 'vegetable_price' ? { vegetables }
      : channel === 'featured_flower' ? { flowers }
        : channel === 'consignment' ? { consignments, identity } : { itemName, itemCount, post, identity };
  const hasUnsavedDraft = hasUnsavedPublishDraft(channel, form, savedIdentityRef.current);
  useEffect(() => {
    if (publishedRef.current) return;
    const draft = buildPublishDraftIfDirty(channel, form, savedIdentityRef.current);
    if (draft) savePublishDraft(channel, draft);
    else { clearPublishDraft(channel); setRestoredFromDraft(false); }
  }, [channel, identity, names, vegetables, flowers, consignments, itemName, itemCount, post]);
  const resetDraft = () => {
    const latestIdentity = getAggregatorIdentity();
    savedIdentityRef.current = latestIdentity;
    setIdentity(latestIdentity); setNames(''); setVegetables([{ starCode: latestIdentity.starCode, authorName: latestIdentity.authorName, gameUid: latestIdentity.authorUid, cropName: '小麦', price: '', note: '' }]);
    setFlowers([{ flower: FEATURED_FLOWER_TYPES[0], starCode: latestIdentity.starCode }]); setConsignments([{ itemName: '', itemCount: '1' }]);
    setItemName(''); setItemCount('1'); setPost(''); setError(''); setCatalogChecks([]); setCatalogChecking(false); setRestoredFromDraft(false); clearPublishDraft(channel);
  };
  const changeVegetable = (index: number, patch: Partial<VegetableRowInput>) => setVegetables(rows => rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  const publish = async () => {
    if (lock.current) return; setError('');
    const issue = channel === 'shop' ? validateShopPublishInput({ ...identity, rawItemNames: names }).error
      : channel === 'vegetable_price' ? validateVegetableRows(vegetables)
        : channel === 'featured_flower' ? validateFlowerRows(flowers)
          : channel === 'consignment' ? validateConsignmentInput({ ...identity, items: consignments })
            : validateWantedInput({ ...identity, itemName, itemCount });
    if (issue) { setError(`${t(`aggregator.validation.${issue.code}`)}${issue.detail ? ` · ${issue.detail}` : ''}`); return; }
    lock.current = true; setBusy(true); let completed = 0;
    try {
      let shopItemNames: string[] = [];
      if (channel === 'shop') {
        shopItemNames = validateShopPublishInput({ ...identity, rawItemNames: names }).itemNames;
        const seq = ++catalogSeqRef.current;
        setCatalogChecking(true);
        const results = await checkShopItemNames(shopItemNames, undefined, { cache: catalogCacheRef.current });
        if (catalogSeqRef.current === seq) {
          setCatalogChecks(results);
          setCatalogChecking(false);
        }
        const invalidItems = results.filter(item => item.status === 'invalid');
        if (invalidItems.length > 0) {
          setError(t('aggregator.catalog.invalidSubmitHint', { count: invalidItems.length }));
          return;
        }
      }
      const clientToken = getAggregatorClientToken();
      const requests: AggregatorMutateRequest[] = channel === 'shop'
        ? [{ action: 'create_shop_items_batch', data: { ...identity, itemNames: shopItemNames, authorClientToken: clientToken } }]
        : channel === 'vegetable_price' ? vegetables.map(row => ({ action: 'create_vegetable_price', data: { type: 'vegetable_price', title: buildVegetableTitle(row.cropName, Number(row.price)), content: buildVegetableContent(normalizeStarCode(row.starCode), row.gameUid, row.note), authorName: row.authorName, starCode: normalizeStarCode(row.starCode), gameUid: row.gameUid, additionalData: { cropName: row.cropName, price: Number(row.price), unit: '碎钱' }, authorClientToken: clientToken } }))
          : channel === 'featured_flower' ? [{ action: 'create_featured_flowers', data: { items: flowers.map(row => ({ ...row, starCode: normalizeStarCode(row.starCode) })) } }]
            : channel === 'consignment' ? [{ action: 'create_consignment_items_batch', data: { items: consignments.map(row => ({ ...identity, ...row, itemCount: Number(row.itemCount) })), authorClientToken: clientToken } }]
              : [{ action: 'create_wanted_item', data: { ...identity, itemName, itemCount: Number(itemCount), miyoushePost: post, clientToken, authorClientToken: clientToken } }];
      let matches: AggregatorItem[] = [];
      for (const request of requests) {
        const response = await aggregatorMutate(request);
        for (const entry of extractOwnerEntriesFromMutationResponse(response)) setAggregatorOwnerToken(CHANNEL_OWNER_ENDPOINT[channel], entry.id, entry.ownerToken);
        matches = [...matches, ...extractWantedMatches(response.data)]; completed++;
      }
      publishedRef.current = true;
      clearPublishDraft(channel); setRestoredFromDraft(false);
      toast.success(t('aggregator.published')); onPublished(matches);
    } catch (cause) {
      // Retain only unsent/failed rows so a retry cannot duplicate successful friends.
      if (channel === 'vegetable_price' && completed) setVegetables(rows => retainUnsentVegetableRows(rows, completed));
      setError(`${completed ? `${t('aggregator.partialPublished', { count: completed })} ` : ''}${t(getAggregatorErrorKey(cause))}`);
    } finally { lock.current = false; setBusy(false); }
  };
  return <AggregatorDialog width={620} title={`${t('aggregator.publish')} · ${t(`aggregator.channels.${channel}`)}`} busy={busy} onClose={onClose}
    closeOnBackdrop={!hasUnsavedDraft} onBackdropBlocked={() => toast.info(t('aggregator.backdropCloseHint'), { id: 'aggregator-publish-backdrop-hint' })}
    footer={<><div className="mr-auto min-w-24">{hasUnsavedDraft ? <button type="button" className={buttonClass} disabled={busy} onClick={resetDraft}>{t('aggregator.clearDraft')}</button> : <span aria-hidden="true" className="invisible pointer-events-none">{t('aggregator.clearDraft')}</span>}</div><button className={buttonClass} disabled={busy} onClick={onClose}>{t('common.cancel')}</button><button className={primaryClass} disabled={busy} type="submit" form={id}>{busy ? t('common.loading') : t('aggregator.publish')}</button></>}>
    <form id={id} onSubmit={event => { event.preventDefault(); void publish(); }}>
      <fieldset disabled={busy} className="space-y-4 min-w-0">
        {restoredFromDraft && <p role="status" className="rounded-lg bg-accent/10 px-3 py-2 text-xs text-text-secondary">{t('aggregator.draftRestored')}</p>}
        {channel !== 'shop' && <p className="text-sm text-text-secondary">{t('aggregator.publishHint')}</p>}
        {!['vegetable_price', 'featured_flower'].includes(channel) && <>
          <IdentitySwitcher profiles={savedProfiles} defaultId={defaultProfileId} value={identity} onSelect={setIdentity} disabled={busy} />
          <IdentityFields value={identity} onChange={setIdentity} />
        </>}
        {channel === 'shop' && <>
          {isTauri() && (
            <div className="rounded-[10px] border border-border bg-bg-canvas px-3 py-2.5 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busy || ocrBusy}
                  className={`${buttonClass} !min-h-8 !px-2.5 !py-1 text-xs`}
                  onClick={() => { void triggerShopOcrCapture(); }}
                >
                  <Camera className="w-3.5 h-3.5 shrink-0" />
                  <span>{ocrBusy ? t('aggregator.ocr.capturing') : t('aggregator.ocr.captureNow')}</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className={`${buttonClass} !min-h-8 !px-2.5 !py-1 text-xs ${recordingHotkey ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent font-medium' : ''}`}
                  onClick={() => setRecordingHotkey(prev => !prev)}
                >
                  <Keyboard className="w-3.5 h-3.5 shrink-0" />
                  <span>{recordingHotkey ? t('aggregator.ocr.pressAnyKey') : t('aggregator.ocr.hotkeyLabel', { hotkey: ocrHotkey })}</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  aria-pressed={ocrHotkeyEnabled}
                  className={`${buttonClass} !min-h-8 !px-2.5 !py-1 text-xs ml-auto ${ocrHotkeyEnabled ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent font-medium' : ''}`}
                  onClick={() => setOcrHotkeyEnabled(prev => !prev)}
                >
                  {ocrHotkeyEnabled ? t('aggregator.ocr.hotkeyOn') : t('aggregator.ocr.hotkeyOff')}
                </button>
              </div>
              <p className="text-[11px] text-text-muted">{t('aggregator.ocr.hint', { hotkey: ocrHotkey })}</p>
              {ocrHotkeyError && <p className="text-[11px] text-error">{ocrHotkeyError}</p>}
            </div>
          )}
          <Field label={t('aggregator.batchNames')}><textarea className={`${inputClass} min-h-36`} value={names} onChange={e => { setError(''); setNames(e.target.value); }} placeholder={t('aggregator.batchHint')} /></Field>
          {catalogChecking && (
            <p role="status" className="text-xs text-text-muted">{t('aggregator.catalog.checking')}</p>
          )}
          {!catalogChecking && invalidCatalogItems.length > 0 && (
            <div role="region" aria-label={t('aggregator.catalog.mismatchTitle')} className="rounded-[10px] border border-error/35 bg-error/5 p-3 space-y-2.5 text-xs">
              <div className="flex items-start gap-2 text-error font-medium">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{t('aggregator.catalog.mismatchTitle')}</span>
              </div>
              <ul className="space-y-2">
                {invalidCatalogItems.map(item => (
                  <li key={item.input} className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center rounded-md bg-error/10 px-2 py-0.5 font-medium text-error">{item.input}</span>
                      {item.suggestions.length > 0 ? (
                        <span className="text-text-secondary">{t('aggregator.catalog.clickToCorrect')}</span>
                      ) : (
                        <span className="text-text-muted">{t('aggregator.catalog.noSuggestions')}</span>
                      )}
                    </div>
                    {item.suggestions.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {item.suggestions.map(suggestion => (
                          <button
                            key={suggestion}
                            type="button"
                            disabled={busy}
                            className={`${buttonClass} !min-h-7 !px-2.5 !py-1 text-xs`}
                            onClick={() => applyCatalogCorrection(item.input, suggestion)}
                          >
                            {suggestion}
                          </button>
                        ))}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>}
        {channel === 'vegetable_price' && <>
          {vegetables.map((row, i) => {
            const range = getCropPriceRange(row.cropName);
            return <section key={i} className="space-y-3 py-3 border-b border-border last:border-b-0">
              <div className="flex flex-wrap justify-between items-center gap-2"><h3 className="font-medium text-sm">{t('aggregator.friendRow', { count: i + 1 })}</h3><div className="flex items-center gap-2"><IdentitySwitcher compact disabled={busy} profiles={savedProfiles} defaultId={defaultProfileId} value={{ starCode: row.starCode, authorName: row.authorName, authorUid: row.gameUid }} onSelect={picked => changeVegetable(i, { starCode: picked.starCode, authorName: picked.authorName, gameUid: picked.authorUid })} /><button type="button" disabled={vegetables.length === 1} className={buttonClass} aria-label={t('aggregator.removeRow')} onClick={() => setVegetables(rows => rows.filter((_, index) => index !== i))}><Trash2 className="w-4 h-4" /></button></div></div>
              <IdentityFields value={{ starCode: row.starCode, authorName: row.authorName, authorUid: row.gameUid }} onChange={v => changeVegetable(i, { starCode: v.starCode, authorName: v.authorName, gameUid: v.authorUid })} />
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3"><Field label={t('aggregator.crop')}><SelectDropdown align="start" ariaLabel={t('aggregator.crop')} disabled={busy} value={row.cropName} onChange={val => changeVegetable(i, { cropName: val })} triggerClassName="!h-[38px] text-sm" minMenuWidth={150} options={DEFAULT_VEGETABLE_CROPS.map(crop => ({ value: crop, label: marketItemName(crop, i18n.language) }))} /></Field><Field label={`${t('aggregator.price')} (${range[0]}–${range[1]})`}><input className={inputClass} type="number" min={range[0]} max={range[1]} step="any" value={row.price} onChange={e => changeVegetable(i, { price: e.target.value })} /></Field><Field label={t('aggregator.note')}><input className={inputClass} value={row.note} maxLength={500} onChange={e => changeVegetable(i, { note: e.target.value })} /></Field></div>
            </section>;
          })}
          <button type="button" disabled={vegetables.length >= 50} className={buttonClass} onClick={() => setVegetables(rows => [...rows, { ...rows[rows.length - 1], price: '', cropName: '小麦' }])}><Plus className="w-4 h-4" />{t('aggregator.addFriend')}</button>
        </>}
        {channel === 'featured_flower' && <>
          {flowers.map((row, i) => <div key={i} className="flex items-end gap-2"><div className="flex-1 grid grid-cols-1 sm:grid-cols-2 gap-3"><Field label={t('aggregator.flower')}><SelectDropdown align="start" ariaLabel={t('aggregator.flower')} disabled={busy} value={row.flower} onChange={val => setFlowers(rows => rows.map((r, n) => n === i ? { ...r, flower: val } : r))} triggerClassName="!h-[38px] text-sm" minMenuWidth={150} options={FEATURED_FLOWER_TYPES.map(f => ({ value: f, label: marketItemName(f, i18n.language) }))} /></Field><Field label={t('aggregator.starCode')}><div className="flex gap-2 min-w-0"><input className={`${inputClass} flex-1`} value={row.starCode} onChange={e => setFlowers(rows => rows.map((r, n) => n === i ? { ...r, starCode: normalizeStarCode(e.target.value) } : r))} />{flowerProfiles.length > 1 && <SelectDropdown align="end" ariaLabel={t('aggregator.switchIdentity')} placeholder={t('aggregator.switchIdentity')} disabled={busy} value={flowerProfiles.find(p => p.starCode === normalizeStarCode(row.starCode))?.id ?? ''} onChange={val => { const picked = flowerProfiles.find(p => p.id === val); if (picked) setFlowers(rows => rows.map((r, n) => n === i ? { ...r, starCode: picked.starCode } : r)); }} className="w-[128px] shrink-0" triggerClassName="!h-[38px] text-xs" minMenuWidth={180} options={flowerProfiles.map((p, idx) => ({ value: p.id, label: formatAggregatorIdentityLabel(p, t('aggregator.identityItemTitle', { count: idx + 1 })), leading: p.id === defaultProfileId ? <Star className="w-3 h-3 text-accent fill-current shrink-0" /> : undefined }))} />}</div></Field></div><button type="button" className={buttonClass} disabled={flowers.length === 1} aria-label={t('aggregator.removeRow')} onClick={() => setFlowers(rows => rows.filter((_, n) => n !== i))}><Trash2 className="w-4 h-4" /></button></div>)}
          <button type="button" className={buttonClass} disabled={flowers.length >= 50} onClick={() => setFlowers(rows => [...rows, { flower: FEATURED_FLOWER_TYPES[0], starCode: identity.starCode }])}><Plus className="w-4 h-4" />{t('aggregator.addRow')}</button>
        </>}
        {channel === 'consignment' && <>
          {consignments.map((row, i) => <div key={i} className="flex items-end gap-2"><div className="flex-1 grid grid-cols-[minmax(0,1fr)_100px] gap-3"><Field label={t('aggregator.itemName')}><CatalogItemNameInput value={row.itemName} disabled={busy} onChange={val => setConsignments(rows => rows.map((r, n) => n === i ? { ...r, itemName: val } : r))} /></Field><Field label={t('aggregator.quantity')}><input className={inputClass} type="number" min="1" step="1" value={row.itemCount} onChange={e => setConsignments(rows => rows.map((r, n) => n === i ? { ...r, itemCount: e.target.value } : r))} /></Field></div><button type="button" className={buttonClass} disabled={consignments.length === 1} aria-label={t('aggregator.removeRow')} onClick={() => setConsignments(rows => rows.filter((_, n) => n !== i))}><Trash2 className="w-4 h-4" /></button></div>)}
          <button type="button" className={buttonClass} disabled={consignments.length >= 50} onClick={() => setConsignments(rows => [...rows, { itemName: '', itemCount: '1' }])}><Plus className="w-4 h-4" />{t('aggregator.addRow')}</button>
        </>}
        {channel === 'wanted' && <><div className="grid grid-cols-[minmax(0,1fr)_100px] gap-3"><Field label={t('aggregator.itemName')}><CatalogItemNameInput value={itemName} disabled={busy} onChange={setItemName} /></Field><Field label={t('aggregator.quantity')}><input className={inputClass} type="number" min="1" value={itemCount} onChange={e => setItemCount(e.target.value)} /></Field></div><Field label={t('aggregator.communityPost')}><input className={inputClass} value={post} maxLength={2048} onChange={e => setPost(e.target.value)} /></Field><div className="rounded-[8px] border border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] px-3 py-2.5 text-xs text-text-primary flex items-center gap-2"><Info className="w-4 h-4 text-accent shrink-0" /><span>{t('aggregator.matchHint')}</span></div></>}
        {error && <p role="alert" className="text-error text-sm whitespace-pre-wrap">{error}</p>}
      </fieldset>
    </form>
  </AggregatorDialog>;
}
