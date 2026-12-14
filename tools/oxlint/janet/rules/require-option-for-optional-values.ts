import { defineRule, type ESTree } from "@oxlint/plugins";
import { functionParameterTypeAnnotation } from "../../anti-slop/shared/function-parameters.ts";

function admitsAbsence(value: ESTree.TSType): boolean {
  switch (value.type) {
    case "TSUndefinedKeyword":
    case "TSNullKeyword":
      return true;
    case "TSUnionType":
      return value.types.some(admitsAbsence);
    case "TSParenthesizedType":
      return admitsAbsence(value.typeAnnotation);
    case "TSTypeReference":
      return value.typeArguments?.params.some(admitsAbsence) === true;
    default:
      return false;
  }
}

type Signature = Extract<ESTree.Node, { params: ESTree.ParamPattern[] }>;

export const requireOptionForOptionalValuesRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Use an explicit Option for absent values inside Janet's domain." },
    messages: { option: "Represent a missing value with Option.Option<A>. Convert it at the boundary." },
  },
  create(context) {
    function check(node: ESTree.Node, annotation?: ESTree.TSTypeAnnotation | null) {
      if (("optional" in node && node.optional) || (annotation && admitsAbsence(annotation.typeAnnotation))) {
        context.report({ node, messageId: "option" });
      }
    }

    function field(node: ESTree.TSPropertySignature | ESTree.PropertyDefinition) {
      check(node, node.typeAnnotation);
    }

    function signature(node: Signature) {
      for (const param of node.params) {
        const binding = param.type === "TSParameterProperty" ? param.parameter : param;
        check(binding, functionParameterTypeAnnotation(binding));
      }

      if (node.returnType) {
        check(node.returnType, node.returnType);
      }
    }

    return {
      PropertyDefinition: field,
      TSAbstractPropertyDefinition: field,
      TSPropertySignature: field,
      MethodDefinition: (node) => check(node),
      TSAbstractMethodDefinition: (node) => check(node),
      TSMethodSignature(node) {
        check(node);
        signature(node);
      },
      TSCallSignatureDeclaration: signature,
      TSConstructSignatureDeclaration: signature,
      TSConstructorType: signature,
      TSFunctionType: signature,
      TSDeclareFunction: signature,
      TSEmptyBodyFunctionExpression: signature,
      FunctionExpression: signature,
      FunctionDeclaration: signature,
      ArrowFunctionExpression: signature,
    };
  },
});
