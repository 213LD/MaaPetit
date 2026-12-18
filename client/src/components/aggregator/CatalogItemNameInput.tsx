import { useEffect, useRef, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { searchShopItemCatalog } from '@/services/aggregatorService';
import type { ShopItemCatalogEntry } from '@/market/contract';
import type { AggregatorSource } from '@/types/config';
import { inputClass } from './AggregatorDialog';
import { expandLocalizedMarketSearch } from './aggregatorLocale';
import { isGametaSource } from './aggregatorUtils';

/** Single-line item name input with debounced catalog autocomplete scoped to the active source. */
export function CatalogItemNameInput({
  value,
  onChange,
  disabled = false,
  maxLength = 15,
  placeholder,
  ariaLabel,
  inputRef,
  source,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  maxLength?: number;
  placeholder?: string;
  ariaLabel?: string;
  inputRef?: Ref<HTMLInputElement>;
  source?: AggregatorSource;
}) {
  const { t, i18n } = useTranslation();
  const [suggestions, setSuggestions] = useState<ShopItemCatalogEntry[]>([]);
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(-1);
  const skipNextQueryRef = useRef<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const trimmed = value.trim();
    if (!trimmed || disabled) {
      setSuggestions([]);
      setOpen(false);
      setHighlighted(-1);
      return;
    }
    if (skipNextQueryRef.current === trimmed) {
      skipNextQueryRef.current = null;
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const query = isGametaSource(source) ? expandLocalizedMarketSearch(trimmed, i18n.language) : trimmed;
        const entries = await searchShopItemCatalog(query, 5, source);
        if (cancelled) return;
        const filtered = entries.filter(entry => entry.itemName.trim() !== trimmed);
        setSuggestions(filtered);
        setHighlighted(-1);
        setOpen(filtered.length > 0);
      } catch {
        if (!cancelled) {
          setSuggestions([]);
          setOpen(false);
        }
      }
    }, 250);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [value, disabled, source, i18n.language]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [open]);

  const pick = (name: string) => {
    skipNextQueryRef.current = name.trim();
    onChange(name);
    setSuggestions([]);
    setHighlighted(-1);
    setOpen(false);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      setOpen(false);
      setHighlighted(-1);
      return;
    }
    if (!open || suggestions.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlighted(prev => (prev + 1) % suggestions.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlighted(prev => (prev <= 0 ? suggestions.length - 1 : prev - 1));
    } else if (event.key === 'Enter' && highlighted >= 0) {
      event.preventDefault();
      pick(suggestions[highlighted].itemName);
    }
  };

  return (
    <div ref={containerRef} className="relative min-w-0">
      <input
        ref={inputRef}
        className={inputClass}
        value={value}
        maxLength={maxLength}
        disabled={disabled}
        placeholder={placeholder}
        aria-label={ariaLabel ?? t('aggregator.itemName')}
        autoComplete="off"
        role="combobox"
        aria-expanded={open && suggestions.length > 0}
        aria-autocomplete="list"
        onChange={e => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
      />
      {open && suggestions.length > 0 && (
        <ul
          role="listbox"
          aria-label={t('aggregator.catalog.suggestionsLabel')}
          className="absolute left-0 right-0 z-30 mt-1 max-h-48 overflow-y-auto rounded-[10px] border border-border-strong bg-bg-elevated py-1 shadow-lg"
        >
          {suggestions.map((entry, index) => (
            <li key={entry.id || entry.itemName} role="option" aria-selected={index === highlighted}>
              <button
                type="button"
                onMouseDown={e => e.preventDefault()}
                onClick={() => pick(entry.itemName)}
                onMouseEnter={() => setHighlighted(index)}
                className={`w-full px-3 py-1.5 text-left text-sm transition-colors ${
                  index === highlighted
                    ? 'bg-[var(--mp-accent-soft)] text-accent font-medium'
                    : 'text-text-primary hover:bg-bg-hover'
                }`}
              >
                <span className="block truncate">{entry.itemName}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
