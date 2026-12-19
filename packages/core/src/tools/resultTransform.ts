import { getRegisteredFunctions, search } from "@jmespath-community/jmespath";
import { z } from "zod";
import { defineTool, type XgooseBuiltTool } from "./buildTool";

const containsExample = "contains(not_null(title, ''), 'coffee')";
const joinExample = "join(', ', not_null(tags[?type(@) == 'string'], `[]`))";

function expressionHint(message: string): string | undefined {
  if (message.startsWith("Unknown function:")) {
    const fallback = message.includes("coalesce(") ? "Use not_null(value, fallback) for coalescing. " : "";
    return fallback + "Available functions include " + getRegisteredFunctions().join(", ") + ".";
  }
  if (message.startsWith("Invalid type: join()")) {
    return "Join an array of strings. To skip non-string tags and handle missing arrays, use " + joinExample;
  }
  if (message.startsWith("Invalid type: contains()")) {
    return "Use a string or array as the first argument. For a nullable title, use " + containsExample;
  }
  if (message.includes("JSON literal")) {
    return "Use single quotes for strings like 'coffee' and backticks around valid JSON like `[]` or `10`.";
  }
}

export function createResultTransformTool(): XgooseBuiltTool {
  return defineTool({
    name: "result_transform",
    description:
      "Filter, select, sort, combine or aggregate complete tool results locally using JMESPath. " +
      "Bind a result ID in sources, e.g. {sources:{data:'<result ID>'}, expression:'data.items[].title'}. " +
      "Use not_null for missing fields. For example, data.items[?" + containsExample + "].title. " +
      "Call with {} to list result IDs, or pass only an expression to filter or slice that list.",
    inputSchema: z.object({
      sources: z.record(z.string().min(1)).optional().describe("Names mapped to the result IDs printed by earlier tool calls."),
      expression: z.string().trim().min(1).max(4000).default("@").describe("JMESPath expression over the named sources, or the result list when sources is omitted."),
    }),
    isReadOnly: true,
    isConcurrencySafe: () => true,
    label: input => input.sources ? "Transformed tool results" : "Listed tool results",
    execute: ({ sources, expression }, { results }) => {
      if (!results) throw new Error("Tool result history is unavailable.");
      const input = sources
        ? Object.fromEntries(Object.entries(sources).map(([name, id]) => [name, results.read(id)]))
        : results.list();
      try {
        return search(input, expression) ?? null;
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        const hint = expressionHint(error.message);
        if (!hint) throw error;
        throw new Error(error.message + " " + hint, { cause: error });
      }
    },
  });
}
