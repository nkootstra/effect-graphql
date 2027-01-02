import { posix } from "node:path"
import { readMarkdown } from "./blocks.ts"

/** Where the files of the main branch are on GitHub. */
const repository = /^https:\/\/github\.com\/nkootstra\/effect-graphql\/(?:blob|tree)\/main\/([^#?]*)(?:#(.*))?$/

/** What a document links to inside the repository. */
export interface Link {
  /** The line of the document, counted from 1. */
  readonly line: number
  /** The link as it is written. */
  readonly target: string
  /** The path of the file from the root of the repository. */
  readonly file: string
  /** The heading in that file, or nothing. */
  readonly anchor: string | undefined
  /** Whether it has the whole address on GitHub, so that it works on every page. */
  readonly isAbsolute: boolean
}

/** Reads the links of a document to files of the repository. It leaves out other websites, which a check cannot rely on. */
export const readLinks = (document: string, markdown: string): ReadonlyArray<Link> =>
  readMarkdown(markdown).text.flatMap(({ line, text }) => {
    // Code can have brackets in it, and can be the text of a link.
    const withoutCode = text.replaceAll(/(`+)(?!`).*?(?<!`)\1(?!`)/g, "code")
    const targets = [
      ...withoutCode.matchAll(/\]\(\s*<?([^\s)>]+)/g),
      ...withoutCode.matchAll(/^ {0,3}\[[^\]]+\]:\s*<?([^\s>]+)/g),
      ...withoutCode.matchAll(/(?<!\(\s*)<(https?:[^\s>]+)>/g),
      ...withoutCode.matchAll(/\b(?:href|src)="([^"]+)"/g)
    ].map(([, target = ""]) => target)
    return targets.flatMap((target): ReadonlyArray<Link> => {
      const [, path, heading] = repository.exec(target) ?? []
      if (path !== undefined) return [{ line, target, file: posix.normalize(path || "."), anchor: heading, isAbsolute: true }]
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) return []
      const [file = "", anchor] = target.split("#")
      return [{ line, target, file: file === "" ? document : posix.join(posix.dirname(document), file), anchor, isAbsolute: false }]
    })
  })

/** The names that GitHub gives to the headings of a document. */
export const readAnchors = (markdown: string): ReadonlySet<string> => {
  const anchors = new Set<string>()
  for (const { text } of readMarkdown(markdown).text) {
    const heading = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(text)?.[1]
    if (heading === undefined) continue
    const name = heading.replaceAll(/\[([^\]]*)\]\([^)]*\)/g, "$1").toLowerCase().replaceAll(/[^\p{L}\p{N}\s_-]/gu, "").replaceAll(/\s/g, "-")
    let anchor = name
    for (let count = 1; anchors.has(anchor); count++) anchor = `${name}-${count}`
    anchors.add(anchor)
  }
  return anchors
}

const isReadable = (markdown: string): boolean => {
  try {
    readMarkdown(markdown)
    return true
  } catch {
    return false
  }
}

/** Finds the links of the documents to a file or a heading that does not exist. */
export const checkLinks = (
  documents: Readonly<Record<string, string>>,
  options: {
    /** Whether the repository has the file or the directory. */
    readonly exists: (path: string) => boolean
    /** The documents that are also shown somewhere else, such as on npm, where a link to another file needs its whole address. */
    readonly shownElsewhere: ReadonlyArray<string>
  }
): ReadonlyArray<string> => {
  // `checkDocuments` reports one that cannot be read.
  const readable = Object.entries(documents).filter(([, markdown]) => isReadable(markdown))
  const anchors = new Map(readable.map(([document, markdown]) => [document, readAnchors(markdown)]))
  return readable.flatMap(([document, markdown]) =>
    readLinks(document, markdown).flatMap(({ anchor, file, isAbsolute, line, target }) => {
      const report = (problem: string) => [`${document}:${line}: ${problem}: ${target}`]
      if (!isAbsolute && file !== document && options.shownElsewhere.includes(document)) return report("This link needs the whole address on GitHub")
      if (!options.exists(file)) return report("The repository has no such file")
      if (anchor === undefined) return []
      const known = anchors.get(file)
      if (known === undefined) return report("Nothing checks the headings of this file")
      return known.has(anchor) ? [] : report("The document has no such heading")
    })
  )
}
