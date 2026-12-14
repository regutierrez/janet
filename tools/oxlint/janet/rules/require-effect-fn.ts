import { defineRule, type ESTree } from "@oxlint/plugins";
import { stringListOption } from "../options.ts";

const nonServiceConstructors = new Set(["Array", "Chunk", "List", "Option", "Observable", "Stream", "Iterator"]);

const effectFnNames = new Set(["fn", "fnUntraced"]);

const isEffectFnCallee = (node: ESTree.Node): boolean =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.object.type === "Identifier" &&
  node.object.name === "Effect" &&
  node.property.type === "Identifier" &&
  effectFnNames.has(node.property.name);

const isEffectFnCall = (node: ESTree.Node): boolean =>
  node.type === "CallExpression" &&
  (isEffectFnCallee(node.callee) || (node.callee.type === "CallExpression" && isEffectFnCallee(node.callee.callee)));

const isFunctionNode = (node: ESTree.Node | null | undefined): boolean =>
  node !== null &&
  node !== undefined &&
  (node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "FunctionDeclaration");

const isServiceOf = (
  node: ESTree.CallExpression,
  ignored: ReadonlyArray<RegExp>,
): node is ESTree.CallExpression & { arguments: [ESTree.ObjectExpression] } => {
  const callee = node.callee;
  const first = node.arguments[0];

  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier" &&
    callee.property.name === "of" &&
    callee.object.type === "Identifier" &&
    /^[A-Z]/.test(callee.object.name) &&
    !nonServiceConstructors.has(callee.object.name) &&
    !ignored.some((pattern) => callee.object.type === "Identifier" && pattern.test(callee.object.name)) &&
    first !== undefined &&
    first.type === "ObjectExpression"
  );
};

const memberName = (property: ESTree.ObjectProperty): string => {
  if (property.key.type === "Identifier") {
    return property.key.name;
  }

  if (property.key.type === "Literal") {
    return String(property.key.value);
  }

  return "member";
};

export const requireEffectFnRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        'Every function member of an object passed to `Service.of(...)` must be an `Effect.fn("Domain.operation")` call.',
    },
    schema: [
      {
        type: "object",
        properties: { ignoreReceivers: { type: "array", items: { type: "string", minLength: 1 } } },
        additionalProperties: false,
      },
    ],
    messages: {
      effectFn:
        'Service member `{{name}}` is a plain function. Define it with `Effect.fn("Service.{{name}}")(function* (...) { ... })`.',
    },
  },
  create(context) {
    const ignored = stringListOption(context.options, "ignoreReceivers").map((pattern) => new RegExp(pattern));
    const functionBindings = new Map<string, boolean>();
    const pending: Array<{ readonly node: ESTree.Node; readonly binding: string; readonly name: string }> = [];

    return {
      VariableDeclarator(node) {
        if (node.id.type === "Identifier") {
          functionBindings.set(node.id.name, isFunctionNode(node.init));
        }
      },
      FunctionDeclaration(node) {
        if (node.id !== null) {
          functionBindings.set(node.id.name, true);
        }
      },
      CallExpression(node) {
        if (!isServiceOf(node, ignored)) {
          return;
        }

        for (const property of node.arguments[0].properties) {
          if (property.type !== "Property") {
            continue;
          }

          const name = memberName(property);

          if (property.method || isFunctionNode(property.value)) {
            context.report({ node: property, messageId: "effectFn", data: { name } });
          } else if (property.value.type === "Identifier" && !isEffectFnCall(property.value)) {
            pending.push({ node: property, binding: property.value.name, name });
          }
        }
      },
      "Program:exit"() {
        for (const candidate of pending) {
          if (functionBindings.get(candidate.binding) === true) {
            context.report({ node: candidate.node, messageId: "effectFn", data: { name: candidate.name } });
          }
        }

        pending.length = 0;
        functionBindings.clear();
      },
    };
  },
});
