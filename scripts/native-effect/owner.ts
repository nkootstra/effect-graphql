import { existsSync, readFileSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"

export interface PackageOwner {
  readonly name: string
  readonly root: string
}

/**
 * Finds the package a file belongs to by its nearest named manifest. Paths are
 * not matched as text, because their layout and letter case differ between
 * package managers and file systems.
 */
export const packageOwner = (file: string): PackageOwner | undefined => {
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    const manifest = join(directory, "package.json")
    if (existsSync(manifest)) {
      const { name } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }
      if (name !== undefined) return { name, root: directory }
    }
    if (directory === dirname(directory)) return undefined
  }
}

export const isInside = (directory: string, file: string): boolean => {
  const path = relative(directory, file)
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`)
}
