"use client";

import { useEffect, useRef, useState } from "react";
import { SearchIcon } from "lucide-react";
import { Input } from "@/components/ui/input";
import { useUrlParams } from "./use-url-params";

/** Debounced search box bound to the `q` URL param. Works with barcode scanners (Enter submits at once). */
export function SearchInput({ placeholder, autoFocus }: { placeholder: string; autoFocus?: boolean }) {
  const { searchParams, setParams } = useUrlParams();
  const urlValue = searchParams.get("q") ?? "";
  const [value, setValue] = useState(urlValue);
  // True between a keystroke and its debounced commit: the URL is behind what's typed.
  const [editing, setEditing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Follow URL changes from elsewhere (back button, cleared filters), but never
  // overwrite text the user is still typing with an older URL value.
  const [lastUrlValue, setLastUrlValue] = useState(urlValue);
  if (lastUrlValue !== urlValue) {
    setLastUrlValue(urlValue);
    if (!editing) setValue(urlValue);
  }

  useEffect(() => () => clearTimeout(timer.current), []);

  function commit(next: string) {
    clearTimeout(timer.current);
    setEditing(false);
    if (next.trim() !== urlValue) setParams({ q: next.trim() || null });
  }

  return (
    <div className="relative min-w-0 flex-1">
      <SearchIcon className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        type="search"
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        autoFocus={autoFocus}
        className="ps-8"
        onChange={(e) => {
          const next = e.target.value;
          setValue(next);
          setEditing(true);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => commit(next), 250);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit(value);
        }}
      />
    </div>
  );
}
