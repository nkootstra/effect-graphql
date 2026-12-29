import type * as Api from "../../src/index.ts"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

// The package must not look usable before a feature works. This covers values;
// `check:native-effect` also compares the exported types. Replace this with
// inference contracts when the first API lands.
export const exportsNothing: Equal<keyof typeof Api, never> = true

// @ts-expect-error `Equal` has to be able to report a difference.
export const canFail: Equal<"schema", never> = true
