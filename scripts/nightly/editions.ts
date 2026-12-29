/** The edition of both specifications that this project follows. */
export const adoptedEdition = "September2026"

export const standards = [
  { name: "GraphQL", index: "https://spec.graphql.org/", repository: "https://github.com/graphql/graphql-spec.git" },
  {
    name: "GraphQL over HTTP",
    index: "https://http-spec.graphql.org/",
    repository: "https://github.com/graphql/graphql-over-http.git"
  }
]

export interface Standard {
  readonly name: string
  readonly adopted: string
  readonly newest: string
  readonly draft: string
}

/** Reads the result of standards.ts. It has to name an edition and a draft of each specification. */
export const parseStandards = (text: string): ReadonlyArray<Standard> => {
  const found = JSON.parse(text) as ReadonlyArray<Partial<Standard> | null>
  if (!Array.isArray(found) || found.length !== standards.length) throw new Error("it does not list each specification once")
  return standards.map(({ name }) => {
    const { adopted = "", newest = "", draft = "" } = (found as ReadonlyArray<Partial<Standard> | null>).find((item) => item?.name === name) ?? {}
    const edition = /^[A-Z][a-z]+\d{4}$/
    if (![adopted, newest, draft].every((value) => typeof value === "string") || !edition.test(adopted) || !edition.test(newest) || !/^[0-9a-f]{40}$/.test(draft)) {
      throw new Error(`it has no edition and draft for ${name}`)
    }
    return { name, adopted, newest, draft }
  })
}

const months = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
]

/** Finds the newest dated edition that the release index at `index` links on its own site. */
export const newestEdition = (html: string, index: string): string => {
  const editions = [...html.matchAll(/href\s*=\s*["']?([^"'\s>]+)/gi)].flatMap(([, href = ""]) => {
    if (!URL.canParse(href, index)) return []
    const url = new URL(href, index)
    const [, month = "", year = ""] = /^\/([A-Z][a-z]+)(\d{4})\/?$/.exec(url.pathname) ?? []
    return url.origin === new URL(index).origin && months.includes(month)
      ? [{ name: `${month}${year}`, order: Number(year) * 12 + months.indexOf(month) }]
      : []
  })
  const newest = editions.toSorted((left, right) => right.order - left.order)[0]
  if (newest === undefined) throw new Error("The release index links no dated edition")
  return newest.name
}
