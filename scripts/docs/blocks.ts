/** A fenced block of a Markdown file. */
export interface Block {
  /** The word after the fence, or nothing. */
  readonly language: string
  readonly text: string
  /** The line of the fence, counted from 1. */
  readonly line: number
  /** The name of the file that the block is, when it starts with a comment such as `// schema.ts`. */
  readonly file: string | undefined
  /** The last text before the block, if no other block or heading is in between. */
  readonly introduction: string
  /** The block before this one, if no heading is in between. */
  readonly previous: Block | undefined
}

/** Whether a comment of HTML starts in the line and hides the next ones. Code in the line or an indented line only shows its text. */
const startsComment = (line: string): boolean =>
  /^ {0,3}<!--/.test(line) || /^(?! {4}|\t).*<!--(?!.*-->)/.test(line.replaceAll(/(`+)(?!`).*?(?<!`)\1(?!`)/g, ""))

/** A line of text that the reader sees, outside the blocks. */
export interface Line {
  readonly text: string
  /** Counted from 1. */
  readonly line: number
}

/** Reads the fenced blocks of a Markdown file and the text around them. An open block at the end is an error, because the rest of the text would be in it. */
export const readMarkdown = (markdown: string): { readonly blocks: ReadonlyArray<Block>; readonly text: ReadonlyArray<Line> } => {
  const blocks: Array<Block> = []
  const text: Array<Line> = []
  const lines = markdown.split(/\r?\n/)
  let previous: Block | undefined
  let introduction = ""
  let commentStart = 0
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ""
    // The reader sees nothing of a comment of HTML, so a block in it cannot be one that another block needs.
    if (commentStart > 0 || startsComment(line)) {
      if (commentStart === 0) commentStart = index + 1
      if (line.includes("-->")) commentStart = 0
      continue
    }
    // Also in a list or a quote, where a block has something in front of it.
    const [, before = "", fence, info = ""] = /^([\s>]*(?:(?:[-*+]|\d+[.)])\s+)*)(`{3,}|~{3,})(.*)$/.exec(line) ?? []
    if (fence === undefined || (fence.startsWith("`") && info.includes("`"))) {
      text.push({ text: line, line: index + 1 })
      if (/^ {0,3}#{1,6}\s/.test(line)) [previous, introduction] = [undefined, ""]
      else if (line.trim() !== "") introduction = line.trim()
      continue
    }
    if (before !== "") throw new Error(`The block at line ${index + 1} is not at the start of its line`)
    const closes = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`)
    const length = lines.slice(index + 1).findIndex((next) => closes.test(next))
    if (length < 0) throw new Error(`The block at line ${index + 1} does not end`)
    const content = lines.slice(index + 1, index + 1 + length)
    previous = {
      language: info.trim(),
      text: content.map((next) => `${next}\n`).join(""),
      line: index + 1,
      file: /^\/\/ ([\w-]+(?:\.test)?\.ts)$/.exec(content[0] ?? "")?.[1],
      introduction,
      previous
    }
    blocks.push(previous)
    introduction = ""
    index += length + 1
  }
  if (commentStart > 0) throw new Error(`The comment at line ${commentStart} does not end`)
  return { blocks, text }
}

/** The fenced blocks of a Markdown file. */
export const readBlocks = (markdown: string): ReadonlyArray<Block> => readMarkdown(markdown).blocks
