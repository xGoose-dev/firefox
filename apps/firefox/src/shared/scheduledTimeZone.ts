const namedZones: [RegExp, string][] = [
  [/(?:北京|上海|中国(?:标准)?)(?:时间|时区)|\b(?:Beijing|China Standard) time\b/iu, "Asia/Shanghai"],
  [/(?:东京|日本(?:标准)?)(?:时间|时区)|\bJapan Standard Time\b/iu, "Asia/Tokyo"],
  [/(?:香港)(?:时间|时区)/u, "Asia/Hong_Kong"],
  [/(?:伦敦|英国)(?:时间|时区)/u, "Europe/London"],
  [/(?:纽约|美东|美国东部)(?:时间|时区)|\b(?:US )?Eastern time\b/iu, "America/New_York"],
  [/(?:芝加哥|美中|美国中部)(?:时间|时区)|\b(?:US )?Central time\b/iu, "America/Chicago"],
  [/(?:丹佛|美国山地)(?:时间|时区)|\b(?:US )?Mountain time\b/iu, "America/Denver"],
  [/(?:洛杉矶|美西|美国西部|太平洋)(?:时间|时区)|\b(?:US )?Pacific time\b/iu, "America/Los_Angeles"],
];

function canonicalZone(zone: string): string | undefined {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

export function scheduledTimeZoneOverride(userText: string | undefined, requested?: string): string | undefined {
  if (!userText) return undefined;
  const zones = new Set<string>();
  const text = userText.replace(/https?:\/\/[^\s，。！？；、：）】》]+/giu, " ").replace(/−/gu, "-").replace(
    /\b(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc)\/[\w+-]+(?:\/[\w+-]+)*\b/giu,
    reference => {
      const zone = canonicalZone(reference);
      if (zone) zones.add(zone);
      return " ";
    },
  );
  for (const [, sign, hours, minutes] of text.matchAll(/\b(?:UTC|GMT)(?:\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?)?\b(?!\s*[+-]\s*\d|:)/gi)) {
    const zone = sign ? canonicalZone(`${sign}${hours.padStart(2, "0")}:${minutes ?? "00"}`) : "UTC";
    if (zone) zones.add(zone);
  }
  for (const [name, zone] of namedZones) if (name.test(text)) zones.add(zone);

  if (!zones.size && /(?:本地|当地|浏览器|系统)(?:的)?(?:时间|时区)|\b(?:local|browser(?:'s)?|system) time(?: zone)?\b/iu.test(text)) {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
  const candidate = requested && canonicalZone(requested);
  if (candidate && zones.has(candidate)) return candidate;
  if (zones.size === 1) return zones.values().next().value;
  if (zones.size || !candidate || !requested?.includes("/")) return undefined;

  const cities = new Set([requested, candidate].map(zone => zone.split("/").at(-1)!.replace(/_/g, " ")));
  for (const city of cities) {
    if (/^[a-z][a-z -]+$/i.test(city) && new RegExp(`\\b(?:${city}\\s+(?:time|time zone)|(?:time|time zone)\\s+in\\s+${city})\\b`, "i").test(text)) {
      return candidate;
    }
  }
  return undefined;
}
