import ts from "typescript";
const allowlist: Record<string, true> = {
  id: true,
  label: true,
  country: true,
  region: true,
  city: true,
  coordinates: true,
  date: true,
  dateRange: true,
  visitCount: true,
  // A day trip names the public place or home it was made from; a place
  // counts how many of its visits were day trips. Both derive from public dates.
  from: true,
  dayTrips: true,
  // A stop on the way names the public stop or home it left and the one it
  // reached; a place counts how many of its visits passed through. Both derive
  // from public dates and IDs.
  between: true,
  via: true,
};
// Homes publish a city-precision point and the period they cover, nothing more.
const homeAllowlist: Record<string, true> = {
  id: true,
  label: true,
  country: true,
  city: true,
  coordinates: true,
  since: true,
  until: true,
};
const isHome = (keys: string[]) => keys.includes("since") || keys.includes("until");
// Journeys are derived from public visits; their labels are generated or authored for publication.
const tripAllowlist: Record<string, true> = {
  id: true,
  label: true,
  start: true,
  end: true,
  stops: true,
  from: true,
  to: true,
  // Places passed on the way, per hop, by public ID.
  via: true,
};
/** Audit object shapes in both standalone JSON and minified production JavaScript. */
export function payloadViolations(
  filename: string,
  text: string,
  expected: Record<string, number[]> = {},
): string[] {
  const violations: string[] = [];
  function inspect(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) inspect(item);
      return;
    }
    const object = value as Record<string, unknown>;
    if ("id" in object && "label" in object && "country" in object) {
      const home = isHome(Object.keys(object));
      for (const key of Object.keys(object))
        if ((home ? homeAllowlist : allowlist)[key] !== true)
          violations.push(
            `${filename}: ${home ? "home" : "place"} ${String(object.id)} contains forbidden field ${key}`,
          );
      const safe = expected[String(object.id)];
      if (safe && JSON.stringify(object.coordinates) !== JSON.stringify(safe))
        violations.push(
          `${filename}: place ${String(object.id)} coordinates ${JSON.stringify(object.coordinates)} do not match precision-safe ${JSON.stringify(safe)}`,
        );
    }
    if ("id" in object && "label" in object && Array.isArray(object.stops)) {
      for (const key of Object.keys(object))
        if (tripAllowlist[key] !== true)
          violations.push(
            `${filename}: journey ${String(object.id)} contains forbidden field ${key}`,
          );
    }
    if (object.type === "Feature" && object.geometry && object.properties) {
      const geometry = object.geometry as Record<string, unknown>;
      const props = object.properties as Record<string, unknown>;
      const safe = expected[String(props.id)];
      if (
        geometry.type === "Point" &&
        safe &&
        JSON.stringify(geometry.coordinates) !== JSON.stringify(safe)
      )
        violations.push(
          `${filename}: pin geometry for ${String(props.id)} violates publication precision`,
        );
    }
    for (const child of Object.values(object)) inspect(child);
  }
  if (/\.(json|geojson)$/.test(filename)) {
    const parsed: unknown = JSON.parse(text);
    inspect(parsed);
    // Statistics are totals only; a coordinate anywhere inside them is a leak.
    if (/stats\.json$/.test(filename) && /"coordinates"|"address"/.test(text))
      violations.push(`${filename}: statistics must not carry coordinates or addresses`);
    return violations;
  }
  if (!/\.js$/.test(filename)) return violations;
  const source = ts.createSourceFile(
    filename,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  /** What a literal in the bundle says; undefined for anything only running it would tell. */
  function valueOf(node: ts.Node): unknown {
    if (ts.isParenthesizedExpression(node)) return valueOf(node.expression);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand)) {
      const number = Number(node.operand.text);
      if (node.operator === ts.SyntaxKind.MinusToken) return -number;
      if (node.operator === ts.SyntaxKind.ExclamationToken) return !number;
    }
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(valueOf);
    if (ts.isObjectLiteralExpression(node)) {
      const object: Record<string, unknown> = {};
      for (const property of node.properties)
        if (
          ts.isPropertyAssignment(property) &&
          (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
        )
          object[property.name.text] = valueOf(property.initializer);
        else {
          if (ts.isShorthandPropertyAssignment(property)) object[property.name.text] = undefined;
          walk(property);
        }
      return object;
    }
    walk(node);
    return undefined;
  }
  function walk(node: ts.Node) {
    if (ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node))
      return inspect(valueOf(node));
    // Vite writes larger JSON modules as JSON.parse("…"), where no literal shows.
    if (ts.isCallExpression(node) && node.expression.getText(source) === "JSON.parse") {
      const [text] = node.arguments;
      if (text && ts.isStringLiteralLike(text)) {
        try {
          inspect(JSON.parse(text.text));
        } catch {
          violations.push(`${filename}: JSON.parse of text that is not JSON, which cannot be audited`);
        }
        return;
      }
    }
    ts.forEachChild(node, walk);
  }
  walk(source);
  return violations;
}
