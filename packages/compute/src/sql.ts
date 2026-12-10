function afterBlockComment(sql: string, start: number): number {
  const markers = /\/\*|\*\//g;
  markers.lastIndex = start;
  let depth = 1;
  for (let marker = markers.exec(sql); marker; marker = markers.exec(sql)) {
    depth += marker[0] === '/*' ? 1 : -1;
    if (depth === 0) return markers.lastIndex;
  }
  return sql.length;
}

export function startsWithSelectOrWith(sql: string): boolean {
  const trivia = /(?:\s+|--[^\r\n]*|\/\*)/y;
  let start = 0;
  for (let match = trivia.exec(sql); match; match = trivia.exec(sql)) {
    if (match[0] === '/*') trivia.lastIndex = afterBlockComment(sql, trivia.lastIndex);
    start = trivia.lastIndex;
  }
  return /^(SELECT|WITH)\b/i.test(sql.slice(start));
}

/** Finds the final statement delimiter after DuckDB has validated the full SQL. */
export function withoutTerminator(sql: string): string {
  const tokens = /--[^\r\n]*|\/\*|[eE]'|[a-zA-Z_\u0080-\uffff][\w$\u0080-\uffff]*|\$(?:[a-zA-Z_\u0080-\uffff][\w\u0080-\uffff]*)?\$|['";]/g;
  for (let match = tokens.exec(sql); match; match = tokens.exec(sql)) {
    const [token] = match;
    if (token === ';') return sql.slice(0, match.index);
    if (token === '/*') tokens.lastIndex = afterBlockComment(sql, tokens.lastIndex);
    if (token.startsWith('$')) {
      const end = sql.indexOf(token, tokens.lastIndex);
      tokens.lastIndex = end === -1 ? sql.length : end + token.length;
    }
    if (token === "'" || token === '"' || token === "E'" || token === "e'") {
      const quote = token.at(-1);
      for (let index = tokens.lastIndex; index < sql.length; index++) {
        if (sql[index] === '\\' && token.length === 2) {
          index++;
        } else if (sql[index] === quote) {
          if (sql[index + 1] === quote) index++;
          else {
            tokens.lastIndex = index + 1;
            break;
          }
        }
      }
    }
  }
  return sql;
}
