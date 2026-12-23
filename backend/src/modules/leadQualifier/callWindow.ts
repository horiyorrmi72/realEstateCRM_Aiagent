/**
 * Call-window check in the organization's timezone. Windows may wrap past
 * midnight (e.g. 20:00-02:00).
 */
export const localTimeHHMM = (date: Date, timeZone: string): string => {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const hh = parts.find((p) => p.type === "hour")?.value ?? "00";
  const mm = parts.find((p) => p.type === "minute")?.value ?? "00";
  return `${hh}:${mm}`;
};

export const isWithinWindow = (now: Date, timeZone: string, window: { start: string; end: string }): boolean => {
  const t = localTimeHHMM(now, timeZone);
  if (window.start === window.end) return true; // 24h
  return window.start < window.end ? t >= window.start && t < window.end : t >= window.start || t < window.end;
};
