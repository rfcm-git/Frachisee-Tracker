/*
 * Checks tool arguments against the tool's JSON Schema (the subset the tools use: type, enum, required,
 * properties, additionalProperties: false, items, min/max length, items and value). Throws 400 with a plain message.
 */
import { badRequest } from "../errors.js";

const typeOf = (value) => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
};

const matchesType = (value, type) => {
  const actual = typeOf(value);
  return type === actual || (type === "number" && actual === "integer");
};

export function validate(schema, value, path = "arguments") {
  if (!schema || typeof schema !== "object") return;
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) throw badRequest(`${path} must be ${types.join(" or ")}`);
  }
  if (schema.enum && !schema.enum.includes(value)) throw badRequest(`${path} must be one of: ${schema.enum.join(", ")}`);
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.trim().length < schema.minLength) throw badRequest(`${path} can't be empty`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) throw badRequest(`${path} is too long (at most ${schema.maxLength} characters)`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) throw badRequest(`${path} has characters that aren't allowed`);
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) throw badRequest(`${path} must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) throw badRequest(`${path} must be at most ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) throw badRequest(`${path} needs at least ${schema.minItems} item(s)`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw badRequest(`${path} takes at most ${schema.maxItems} items`);
    if (schema.items) value.forEach((item, index) => validate(schema.items, item, `${path}[${index}]`));
  }
  if (typeOf(value) === "object") {
    for (const name of schema.required || []) {
      if (value[name] === undefined) throw badRequest(`${path}.${name} is required`);
    }
    const properties = schema.properties || {};
    for (const [name, item] of Object.entries(value)) {
      if (Object.hasOwn(properties, name)) validate(properties[name], item, `${path}.${name}`);
      else if (schema.additionalProperties === false) throw badRequest(`${path}.${name} is not a known argument`);
    }
  }
}
