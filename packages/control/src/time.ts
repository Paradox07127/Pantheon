const pad = (n: number) => String(n).padStart(2, '0');

/** Local calendar date of ms as YYYY-MM-DD. */
export const localDate = (ms: number) => {
  const at = new Date(ms);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
};

/** Local midnight of the day of ms, moved by days; the day's first instant where it has no 00:00. */
export const midnight = (ms: number, days = 0) => {
  const at = new Date(ms);
  return new Date(at.getFullYear(), at.getMonth(), at.getDate() + days).getTime();
};
