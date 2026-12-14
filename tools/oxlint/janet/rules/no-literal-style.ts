import { defineRule, type ESTree } from "@oxlint/plugins";

const unitless = new Set([
  "animationIterationCount",
  "aspectRatio",
  "flex",
  "flexGrow",
  "flexShrink",
  "fontWeight",
  "gridColumn",
  "gridRow",
  "lineHeight",
  "opacity",
  "order",
  "scale",
  "zIndex",
  "zoom",
]);

const literalColour = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(/i;

const literalPixels = /(?:^|[^\w-])-?\d*\.?\d+px\b/;

const offending = (text: string) => literalColour.test(text) || literalPixels.test(text);

const keyName = (property: ESTree.ObjectProperty): string | null => {
  if (property.key.type === "Identifier") {
    return property.key.name;
  }

  if (property.key.type === "Literal") {
    return String(property.key.value);
  }

  return null;
};

const literalValues = (
  node: ESTree.Node,
): ReadonlyArray<{ readonly node: ESTree.Node; readonly value: string | number }> => {
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" || typeof node.value === "number" ? [{ node, value: node.value }] : [];
    case "TemplateLiteral":
      return node.quasis.map((quasi) => ({ node, value: quasi.value.raw }));
    case "ConditionalExpression":
      return [...literalValues(node.consequent), ...literalValues(node.alternate)];
    case "LogicalExpression":
      return [...literalValues(node.left), ...literalValues(node.right)];
    case "UnaryExpression":
      return node.operator === "-" ? literalValues(node.argument) : [];
    default:
      return [];
  }
};

export const noLiteralStyleRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow literal colours and pixel sizes in JSX `style` props; use theme tokens.",
    },
    messages: {
      literal: "Literal `{{value}}` in a style prop. Use a theme token, e.g. `var(--ink)` on the web.",
    },
  },
  create(context) {
    return {
      JSXAttribute(node) {
        if (node.name.type !== "JSXIdentifier" || node.name.name !== "style") {
          return;
        }

        const value = node.value;

        if (value === null || value.type !== "JSXExpressionContainer" || value.expression.type !== "ObjectExpression") {
          return;
        }

        for (const property of value.expression.properties) {
          if (property.type !== "Property") {
            continue;
          }

          const key = keyName(property);

          for (const literal of literalValues(property.value)) {
            const numeric = typeof literal.value === "number";

            const bad = numeric
              ? literal.value !== 0 && key !== null && !unitless.has(key) && !key.startsWith("--")
              : offending(literal.value);

            if (bad) {
              context.report({ node: literal.node, messageId: "literal", data: { value: String(literal.value) } });
            }
          }
        }
      },
    };
  },
});
