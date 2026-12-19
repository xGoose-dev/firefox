import jsep from "jsep";

type Value = string | number | boolean | null;
export type PageSnapshot = { title: string; text: string; count: number; exists: boolean };
type Read = (snapshot: PageSnapshot) => Value;
type Expression = jsep.Expression;

const snapshotKeys = new Set<keyof PageSnapshot>(["title", "text", "count", "exists"]);
const textMethods = {
  includes: (value: string, search: string) => value.includes(search),
  startsWith: (value: string, search: string) => value.startsWith(search),
  endsWith: (value: string, search: string) => value.endsWith(search),
};

function property(expression: Expression): string | undefined {
  if (expression.type !== "MemberExpression") return undefined;
  const { computed, property: key } = expression as jsep.MemberExpression;
  if (!computed && key.type === "Identifier") return (key as jsep.Identifier).name;
  if (computed && key.type === "Literal" && typeof key.value === "string") return key.value;
  return undefined;
}

function compile(expression: Expression): Read {
  switch (expression.type) {
    case "Literal": {
      const { value } = expression as jsep.Literal;
      if (typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) || value === null) {
        return () => value;
      }
      break;
    }
    case "MemberExpression": {
      const { object } = expression as jsep.MemberExpression;
      const key = property(expression) as keyof PageSnapshot | undefined;
      if (object.type === "Identifier" && object.name === "snapshot" && key && snapshotKeys.has(key)) {
        return snapshot => snapshot[key];
      }
      break;
    }
    case "CallExpression": {
      const { callee, arguments: args } = expression as jsep.CallExpression;
      const method = property(callee);
      if (method && Object.hasOwn(textMethods, method) && args.length === 1) {
        const receiver = compile((callee as jsep.MemberExpression).object);
        const argument = compile(args[0]);
        return snapshot => {
          const text = receiver(snapshot);
          const search = argument(snapshot);
          if (typeof text !== "string" || typeof search !== "string") throw new Error("Text checks need string values.");
          return textMethods[method as keyof typeof textMethods](text, search);
        };
      }
      break;
    }
    case "UnaryExpression": {
      const { argument, operator } = expression as jsep.UnaryExpression;
      if (operator === "!") {
        const read = compile(argument);
        return snapshot => !read(snapshot);
      }
      break;
    }
    case "BinaryExpression": {
      const { operator, left, right } = expression as jsep.BinaryExpression;
      const a = compile(left);
      const b = compile(right);
      switch (operator) {
        case "&&": return snapshot => a(snapshot) && b(snapshot);
        case "||": return snapshot => a(snapshot) || b(snapshot);
        case "===": return snapshot => a(snapshot) === b(snapshot);
        case "!==": return snapshot => a(snapshot) !== b(snapshot);
        case ">": case ">=": case "<": case "<=": return snapshot => {
          const x = a(snapshot);
          const y = b(snapshot);
          if (typeof x !== "number" || typeof y !== "number") throw new Error("Order comparisons need numbers.");
          if (operator === ">") return x > y;
          if (operator === ">=") return x >= y;
          if (operator === "<") return x < y;
          return x <= y;
        };
      }
      break;
    }
  }
  throw new Error("Use a JavaScript condition over snapshot.title, snapshot.text, snapshot.count or snapshot.exists.");
}

export function compileScheduledCondition(source: string): (snapshot: PageSnapshot) => boolean {
  const predicate = compile(jsep(source));
  return snapshot => {
    const result = predicate(snapshot);
    if (typeof result !== "boolean") throw new Error("The scheduled condition must return true or false.");
    return result;
  };
}
