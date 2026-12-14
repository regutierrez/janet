import { definePlugin } from "@oxlint/plugins";
import { noCommentsRule } from "./rules/no-comments.ts";
import { noLiteralStyleRule } from "./rules/no-literal-style.ts";
import { requireEffectFnRule } from "./rules/require-effect-fn.ts";
import { requireOptionForOptionalValuesRule } from "./rules/require-option-for-optional-values.ts";

export default definePlugin({
  meta: { name: "janet" },
  rules: {
    "no-comments": noCommentsRule,
    "require-effect-fn": requireEffectFnRule,
    "no-literal-style": noLiteralStyleRule,
    "require-option-for-optional-values": requireOptionForOptionalValuesRule,
  },
});
