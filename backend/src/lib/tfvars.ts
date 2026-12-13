// Local plans and assessments write quoted HCL. JSON escaping covers most
// characters, but HCL also interprets template markers and rejects \b and \f.
// Match escaped backslashes in pairs so a literal path like C:\\bin survives.
function quoteVariable(value: string): string {
  return JSON.stringify(value).replace(/\\\\|\\[bf]|[$%](?=\{)/g, (token): string => {
    if (token === "\\\\") return token;
    if (token === "\\b") return "\\u0008";
    if (token === "\\f") return "\\u000c";
    return token + token;
  });
}

export function terraformVariableLine(key: string, value: string, hcl: boolean): string {
  return `${key} = ${hcl ? value : quoteVariable(value)}`;
}
