import { useEffect, useState } from "preact/hooks";

// Per-device preferences. Storage can be missing (private windows), so every access is guarded.
export function usePersisted<T>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* not stored; the setting lasts for this visit */
    }
  }, [key, value]);
  return [value, setValue];
}
