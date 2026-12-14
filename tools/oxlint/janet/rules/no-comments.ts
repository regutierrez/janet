import { defineRule } from "@oxlint/plugins";
import { stringListOption } from "../options.ts";

const typescriptFile = /\.(?:ts|tsx|mts|cts)$/;

export const noCommentsRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow comments in TypeScript. Intent goes in names, types, tests and docs. Only `// SAFETY:` lines are allowed.",
    },
    messages: {
      comment:
        "Remove this comment. Put intent in names, types or tests; the only allowed comment is `// SAFETY:` on a type assertion.",
    },
    schema: [
      {
        type: "object",
        properties: { pragmas: { type: "array", items: { type: "string", minLength: 1 } } },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    if (!typescriptFile.test(context.filename)) {
      return {};
    }

    const pragmas = stringListOption(context.options, "pragmas");

    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const text = comment.value.trim();

          const allowed =
            comment.type === "Shebang" ||
            (comment.type === "Line" && text.startsWith("SAFETY:")) ||
            pragmas.some((pragma) => text.startsWith(pragma));

          if (!allowed) {
            context.report({ node: comment, messageId: "comment" });
          }
        }
      },
    };
  },
});
