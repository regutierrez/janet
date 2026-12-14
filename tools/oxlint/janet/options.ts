type JsonValue = string | number | boolean | null | ReadonlyArray<JsonValue> | { readonly [key: string]: JsonValue };

type JsonObject = { readonly [key: string]: JsonValue };

const isObject = (value: JsonValue): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isList = (value: JsonValue | undefined): value is ReadonlyArray<JsonValue> => Array.isArray(value);

export const stringListOption = (options: ReadonlyArray<JsonValue>, key: string): ReadonlyArray<string> =>
  options.flatMap((option) => {
    const list = isObject(option) ? option[key] : undefined;

    return isList(list) ? list.flatMap((item) => (typeof item === "string" ? [item] : [])) : [];
  });
