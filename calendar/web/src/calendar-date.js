import { Temporal } from "temporal-polyfill";

export const SEOUL = "Asia/Seoul";

export function todayInSeoul(instant = Temporal.Now.instant()) {
  return Temporal.Instant.from(instant).toZonedDateTimeISO(SEOUL).toPlainDate();
}

export function calendarTime(value) {
  if (!value) return todayInSeoul();
  const text = String(value);
  if (text.length === 10) return Temporal.PlainDate.from(text);
  if (/Z$|[+-]\d{2}:?\d{2}(?:\[.*\])?$/i.test(text)) {
    return Temporal.Instant.from(text).toZonedDateTimeISO(SEOUL);
  }
  return Temporal.PlainDateTime.from(text).toZonedDateTime(SEOUL);
}

export function eventFields(value) {
  if (!value) return { date: "", time: "09:00" };
  const dateTime = calendarTime(value);
  return {
    date: dateTime.toString().slice(0, 10),
    time: dateTime.toPlainTime?.().toString().slice(0, 5) ?? "09:00",
  };
}

export function paddedRange(start, end) {
  return {
    timeMin: Temporal.PlainDate.from(start).subtract({ days: 7 }).toString(),
    timeMax: Temporal.PlainDate.from(end).add({ days: 7 }).toString(),
  };
}
