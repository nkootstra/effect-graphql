import type { Headers } from "effect/http"

/** The websites that may send requests: a list of origins, or all of them. */
export type AllowedOrigins = ReadonlyArray<string> | "*"

/** Whether a text can be an origin as a browser writes it: a scheme and a host in small letters, and maybe a port. */
export const isOrigin = (text: string): boolean => /^[a-z][a-z\d+.-]*:\/\/[^\s/?#@A-Z]+$/.test(text)

/**
 * Whether a browser sends the request for a page of another origin that is not
 * allowed. A page cannot set or remove `Origin` or `Sec-Fetch-Site`, and a
 * browser adds the cookies of the user also when the page cannot read the
 * response. Clients that are not a browser send neither header.
 */
export const isForeign = (headers: Headers.Headers, allowed: AllowedOrigins): boolean => {
  if (allowed === "*") return false
  const { host, origin } = headers
  if (origin !== undefined && allowed.includes(origin)) return false
  const site = headers["sec-fetch-site"]
  // `none` is an address that the user typed. A subdomain is `same-site`, and that can belong to someone else.
  if (site !== undefined) return site !== "same-origin" && site !== "none"
  // Older browsers send only `Origin`, and that not for every GET. Such a page could not read the response of a query.
  return origin !== undefined && origin.replace(/^https?:\/\//, "") !== host
}
