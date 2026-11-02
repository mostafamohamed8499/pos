"use client";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useUrlParams } from "./use-url-params";

const ALL = "__all__";

/** A select bound to one URL param; the first option (value null) means "no filter". */
export function FilterSelect({
  param,
  label,
  options,
  defaultValue = null,
  clears = [],
}: {
  param: string;
  label: string;
  options: Array<{ value: string | null; label: string }>;
  defaultValue?: string | null;
  /** Params that no longer apply once this one changes (e.g. a register of another branch). */
  clears?: string[];
}) {
  const { searchParams, setParams } = useUrlParams();
  const current = searchParams.get(param) ?? defaultValue ?? ALL;

  return (
    <Select
      value={current}
      onValueChange={(value) => setParams({ ...Object.fromEntries(clears.map((c) => [c, null])), [param]: value === ALL || value === defaultValue ? null : value })}
    >
      <SelectTrigger aria-label={label} className="min-w-36">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value ?? ALL} value={o.value ?? ALL}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
