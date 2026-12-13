const path = { type: "string", description: "Path in the job workspace" };
const text = { type: "string" };

export const fileTools = [
  {
    name: "read_file", description: "Read a UTF-8 workspace file. Continue with the returned byte offset for the next page.",
    parameters: { type: "object", properties: { path, offset: { type: "integer", minimum: 0 } }, required: ["path"], additionalProperties: false }
  },
  {
    name: "edit_file", description: "Change specific text in an existing workspace file. Supply unique oldText copied from the file. Use ordinary newlines for replacements. The editor preserves original CRLF, BOM and surrounding bytes. All edits succeed together.",
    parameters: {
      type: "object", properties: {
        path, edits: {
          type: "array", minItems: 1, items: {
            type: "object", properties: { oldText: text, newText: text }, required: ["oldText", "newText"], additionalProperties: false,
          }
        }
      }, required: ["path", "edits"], additionalProperties: false
    }
  },
  {
    name: "write_file", description: "Create or completely rewrite a UTF-8 workspace file. Parent directories are created automatically.",
    parameters: { type: "object", properties: { path, content: text }, required: ["path", "content"], additionalProperties: false }
  },
];

export function isFileTool(name: string): name is "read_file" | "edit_file" | "write_file" {
  return name === "read_file" || name === "edit_file" || name === "write_file";
}
