import { AdeError } from "../../domain";

export const publicHostname = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
export const privateSuffix = /\.(localhost|local|internal|test|invalid|onion)$/i;
export const namedSuffix = /[a-z]/i;

export const browserUrl = (value: string) => {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !publicHostname.test(url.hostname) ||
    !namedSuffix.test(url.hostname.split(".").at(-1) ?? "") ||
    privateSuffix.test(url.hostname)
  ) {
    throw new AdeError("browser_url", "Use a public HTTPS address without credentials.");
  }

  return url;
};

export const browserOrigin = (value: string) => {
  const url = browserUrl(value);
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new AdeError(
      "browser_origin",
      "Use only the HTTPS origin for background browser permission.",
    );
  }

  return url.origin;
};
