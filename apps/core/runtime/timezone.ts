import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

const zoneinfo = "/usr/share/zoneinfo";

/**
 * Returns the name this system's time zone database loads for an IANA zone. Windows and ICU
 * report legacy names such as Asia/Calcutta, which newer distributions keep only as
 * tzdata.zi links, so child processes would otherwise fall back to UTC.
 */
export const systemTimezone = async (timezone: string) => {
  const installed = await access(join(zoneinfo, timezone)).then(
    () => true,
    () => false,
  );

  if (installed) {
    return timezone;
  }

  const links = await readFile(join(zoneinfo, "tzdata.zi"), "utf8").catch(() => "");

  const link = links
    .split("\n")
    .map((line) => line.split(" "))
    .find(([kind, , name]) => kind === "L" && name === timezone);

  return link?.[1] ?? timezone;
};
