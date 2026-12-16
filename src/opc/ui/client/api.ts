export async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { headers: { accept: "application/json" } });
  const data = (await response.json().catch(() => null)) as { message?: string } | null;
  if (!response.ok) throw new Error(data?.message || "读取失败。");
  return data as T;
}

let tokenPromise: Promise<string> | null = null;

export function sessionToken(): Promise<string> {
  if (!tokenPromise) {
    tokenPromise = getJson<{ token: string }>("/api/session").then((data) => data.token);
  }
  return tokenPromise;
}

export async function postResearch(fields: Record<string, string | string[]>): Promise<void> {
  const token = await sessionToken();
  const body = new URLSearchParams();
  body.set("token", token);
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) {
      for (const item of value) body.append(key, item);
    } else {
      body.set(key, value);
    }
  }
  const response = await fetch("/research", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
  });
  const data = (await response.json().catch(() => null)) as { ok?: boolean; message?: string; location?: string } | null;
  if (!response.ok || !data || data.ok === false) throw new Error(data?.message || "这次没有完成。");
  if (data.location) window.location.assign(data.location);
}
