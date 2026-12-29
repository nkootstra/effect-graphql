import { readFileSync } from "node:fs"
import { join } from "node:path"

/** What maintainers allow to be published. Changing policy.json is a reviewed change. */
export interface ReleasePolicy {
  readonly enabled: boolean
  readonly approved: ReadonlyArray<{ readonly version: string; readonly tag: string }>
}

export const readPolicy = (file = join(import.meta.dirname, "policy.json")): ReleasePolicy => {
  const policy = JSON.parse(readFileSync(file, "utf8")) as Partial<ReleasePolicy>
  if (typeof policy.enabled !== "boolean" || !Array.isArray(policy.approved)) throw new Error(`${file} is malformed`)
  return { enabled: policy.enabled, approved: policy.approved }
}

const number = "(0|[1-9]\\d*)"
const core = `${number}\\.${number}\\.${number}`
const channels = [
  { tag: "beta", versions: new RegExp(`^${core}-beta\\.${number}$`) },
  { tag: "rc", versions: new RegExp(`^${core}-rc\\.${number}$`) },
  { tag: "latest", versions: new RegExp(`^${core}$`) }
]

/** The only npm tag a version may get. A prerelease never becomes `latest`. */
export const tagFor = (version: string): string => {
  const channel = channels.find(({ versions }) => versions.test(version))
  if (channel === undefined) throw new Error(`${version} is not a beta, rc or stable version`)
  return channel.tag
}
