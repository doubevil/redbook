import { useCallback, useEffect, useState } from "react";
import { getJson } from "./api.js";

export function useDocument<T>(path: string): {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
} {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((value) => value + 1), []);

  useEffect(() => {
    let gone = false;
    setLoading(true);
    getJson<T>(path).then(
      (next) => {
        if (gone) return;
        setData(next);
        setError(null);
        setLoading(false);
      },
      (err: unknown) => {
        if (gone) return;
        setError(err instanceof Error ? err.message : "读取失败。");
        setLoading(false);
      }
    );
    return () => {
      gone = true;
    };
  }, [path, tick]);

  return { data, error, loading, reload };
}
