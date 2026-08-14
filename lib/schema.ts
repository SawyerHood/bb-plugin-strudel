// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Sawyer Hood

// A tiny Standard Schema v1 implementation.
//
// BB validates RPC input and output against Standard Schema validators. Zod
// implements that interface, but pulling it in would make server.ts depend on
// node_modules being present next to the plugin on the BB server host. These
// combinators keep the backend dependency-free so a path install works on any
// host without an npm install.
import type { StandardSchemaV1 } from "@get-bb/plugin-sdk";

export type Schema<T> = StandardSchemaV1<T, T>;

type Issue = { readonly message: string; readonly path?: readonly PropertyKey[] };
type Result<T> =
  | { readonly value: T; readonly issues?: undefined }
  | { readonly issues: readonly Issue[] };

function define<T>(validate: (value: unknown) => Result<T>): Schema<T> {
  return {
    "~standard": { version: 1, vendor: "bb-plugin-strudel", validate },
  } as Schema<T>;
}

const ok = <T>(value: T): Result<T> => ({ value });
const bad = (message: string, path?: readonly PropertyKey[]): Result<never> =>
  ({ issues: [path ? { message, path } : { message }] });

function run<T>(inner: Schema<T>, value: unknown): Result<T> {
  return inner["~standard"].validate(value) as Result<T>;
}

export const str = (): Schema<string> =>
  define((value) =>
    typeof value === "string" ? ok(value) : bad("expected a string"),
  );

export const num = (): Schema<number> =>
  define((value) =>
    typeof value === "number" && Number.isFinite(value)
      ? ok(value)
      : bad("expected a finite number"),
  );

export const bool = (): Schema<boolean> =>
  define((value) =>
    typeof value === "boolean" ? ok(value) : bad("expected a boolean"),
  );

export const nul = (): Schema<null> =>
  define((value) => (value === null ? ok(null) : bad("expected null")));

export const lit = <const T extends string>(...values: readonly T[]): Schema<T> =>
  define((value) =>
    typeof value === "string" && (values as readonly string[]).includes(value)
      ? ok(value as T)
      : bad(`expected one of ${values.join(", ")}`),
  );

export const nullable = <T>(inner: Schema<T>): Schema<T | null> =>
  define((value) => (value === null ? ok(null) : run(inner, value)));

export const arr = <T>(item: Schema<T>): Schema<T[]> =>
  define((value) => {
    if (!Array.isArray(value)) return bad("expected an array");
    const out: T[] = [];
    const issues: Issue[] = [];
    value.forEach((entry, index) => {
      const result = run(item, entry);
      if (result.issues) {
        for (const issue of result.issues) {
          issues.push({
            message: issue.message,
            path: [index, ...((issue.path as PropertyKey[]) ?? [])],
          });
        }
        return;
      }
      out.push(result.value);
    });
    return issues.length > 0 ? { issues } : ok(out);
  });

/** Marks a shape entry as an optional object key. */
type OptionalFlag = { readonly __optional: true };
export type Optional<T> = Schema<T | undefined> & OptionalFlag;

export const opt = <T>(inner: Schema<T>): Optional<T> =>
  Object.assign(
    define<T | undefined>((value) =>
      value === undefined ? ok(undefined) : run(inner, value),
    ),
    { __optional: true as const },
  );

type Shape = Record<string, Schema<any>>;
type Out<F> = F extends StandardSchemaV1<any, infer O> ? O : never;
type OptionalKeys<S extends Shape> = {
  [K in keyof S]-?: S[K] extends OptionalFlag ? K : never;
}[keyof S];
type RequiredKeys<S extends Shape> = Exclude<keyof S, OptionalKeys<S>>;
type Prettify<T> = { [K in keyof T]: T[K] } & {};

export type Infer<S extends Shape> = Prettify<
  { [K in RequiredKeys<S>]: Out<S[K]> } & {
    [K in OptionalKeys<S>]?: Exclude<Out<S[K]>, undefined>;
  }
>;

/** Unknown keys are dropped rather than rejected. */
export const obj = <S extends Shape>(shape: S): Schema<Infer<S>> =>
  define((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return bad("expected an object");
    }
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const issues: Issue[] = [];
    for (const [key, field] of Object.entries(shape)) {
      const result = run(field, source[key]);
      if (result.issues) {
        for (const issue of result.issues) {
          issues.push({
            message: issue.message,
            path: [key, ...((issue.path as PropertyKey[]) ?? [])],
          });
        }
        continue;
      }
      if (result.value !== undefined) out[key] = result.value;
    }
    return issues.length > 0
      ? { issues }
      : ok(out as Infer<S>);
  });
