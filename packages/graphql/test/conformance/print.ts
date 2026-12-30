/**
 * Declares schemas with this library in a process of its own, and prints what
 * `toSDL` makes of each. Usage: print.ts < schemas.json
 */
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import * as Gql from "../../src/index.ts"
import { makeRecorder } from "../../../../test/conformance/recorder.ts"
import { declareSchema } from "./sdl.ts"

const schemas = JSON.parse(readFileSync(0, "utf8")) as ReadonlyArray<string>
const print = (text: string) => Effect.map(Gql.compile(declareSchema(text, {}, makeRecorder())), Gql.toSDL)
console.log(JSON.stringify(await Effect.runPromise(Effect.forEach(schemas, print))))
