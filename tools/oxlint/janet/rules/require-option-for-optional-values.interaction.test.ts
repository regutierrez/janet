import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import { requireOptionForOptionalValuesRule } from "./require-option-for-optional-values.ts";

RuleTester.describe = (name, run) => void describe(name, run);

RuleTester.it = (name, run) => void it(name, run);

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });
const missing = { messageId: "option" };

tester.run("janet/require-option-for-optional-values", requireOptionForOptionalValuesRule, {
  valid: [
    "interface Profile { nick: Option.Option<string> }",
    "const title = (text: string = 'Home') => text;",
    "type Find = (id: string) => Promise<Option.Option<Person>>;",
    "const first = people.at(0); const key = first?.id;",
    "type Payload = string | null;",
  ],
  invalid: [
    { code: "interface Profile { nick?: string | undefined }", errors: [missing] },
    { code: "class Room { constructor(readonly title?: string) {} }", errors: [missing] },
    { code: "type Find = (id: string | null) => Promise<Person | undefined>;", errors: [missing, missing] },
    { code: "interface Reader { peek?(): RecordId | null }", errors: [missing, missing] },
    { code: "const greet = (name?: string) => name;", errors: [missing] },
    { code: "class Session { owner: Person | null; }", errors: [missing] },
    { code: "declare function lookup(id: number): string | undefined;", errors: [missing] },
  ],
});
