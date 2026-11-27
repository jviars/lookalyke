/**
 * Let Linear's own SDK talk to a fake that knows only part of Linear's schema.
 *
 * `@linear/sdk` never asks for "an issue's title": every typed call (`client.issues()`, `client.issue(id)`, ...) sends
 * a fixed document that selects every field of the model, with every argument and variable Linear's real schema has
 * (`sort: [IssueSortInput!]`, `includeArchived`, `botActor { ...ActorBot }`). The plugin answers a focused part of that
 * schema and refuses the whole document for the first name it does not know, so most typed calls failed validation.
 *
 * So before a document reaches the plugin, what the plugin's schema does not have is cut out of it:
 *
 *   - fields it does not have on a type it does have (and fields asked for as an object where it has a scalar, or the
 *     other way round);
 *   - arguments it does not have on a field it does have (`includeArchived`, `sort`, `hash`);
 *   - input fields it does not have, in literals and in the variables sent beside the document;
 *   - fragments on types it does not have, and whatever was left unused by the cuts (variables, fragments);
 *   - a variable whose declared type does not fit where it is used is re-declared with the type the plugin expects
 *     (the SDK's `$orderBy: PaginationOrderBy` where the plugin takes a String).
 *
 * What is cut is simply absent from the answer, and its name is returned so Activity can say what this fake did not
 * answer. One kind of field cannot just be absent: an object or a list of objects that Linear promises is never null
 * (`Issue.reactions`, `Issue.sharedAccess`). The SDK builds its models on that promise and throws without them, so
 * those are answered empty (`[]`, `{}`): see required-objects.ts and `fill`. Fields that do not exist at the ROOT (`{ isues { ... } }`, `searchIssues`) are left alone, so the plugin still
 * refuses them: a typo in the operation itself is still caught, as is a document that does not parse.
 */
import {
  Kind,
  TypeInfo,
  buildClientSchema,
  getIntrospectionQuery,
  getNamedType,
  isInputObjectType,
  isInterfaceType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  isTypeSubTypeOf,
  parse,
  parseType,
  print,
  typeFromAST,
  valueFromASTUntyped,
  visit,
  visitWithTypeInfo,
  type ASTNode,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLInputType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from "graphql";
import { REQUIRED_OBJECTS } from "./required-objects.js";

export interface Pruned {
  query: string;
  variables: Record<string, unknown> | undefined;
  /** What was cut, as `Type.field`, `Type.field(arg:)`, `InputType.field` or `... on Type`. */
  left: string[];
  /** Put the empty stand-ins for never-null objects and lists into the answer's `data` (in place). */
  fill(data: unknown): void;
}

let pluginSchema: GraphQLSchema | null = null;

/**
 * The plugin's schema, asked for once (with the caller's own request, so it is as allowed as the call it is for) and
 * kept: every emulator instance of one plugin version has the same schema.
 */
export async function schemaOf(ask: (body: string) => Promise<Response>): Promise<GraphQLSchema | null> {
  if (pluginSchema) return pluginSchema;
  try {
    const res = await ask(JSON.stringify({ query: getIntrospectionQuery({ descriptions: false }) }));
    const j = (await res.json()) as any;
    if (j?.data?.__schema) pluginSchema = buildClientSchema(j.data);
  } catch {
    /* no schema: the document goes to the plugin as it was sent */
  }
  return pluginSchema;
}

const isNode = (v: unknown): v is ASTNode => !!v && typeof v === "object" && !Array.isArray(v) && typeof (v as any).kind === "string";

/** The names of the variables a document uses (not the ones it only declares). */
function variablesUsed(doc: DocumentNode): Set<string> {
  const used = new Set<string>();
  visit(doc, {
    Variable(node, _key, parent) {
      if (!(isNode(parent) && parent.kind === Kind.VARIABLE_DEFINITION)) used.add(node.name.value);
    },
  });
  return used;
}

/** The fragments an operation reaches, through other fragments too. */
function fragmentsReached(doc: DocumentNode): Set<string> {
  const spreads = (node: ASTNode): string[] => {
    const out: string[] = [];
    visit(node, { FragmentSpread: (s) => void out.push(s.name.value) });
    return out;
  };
  const defs = new Map(doc.definitions.flatMap((d) => (d.kind === Kind.FRAGMENT_DEFINITION ? [[d.name.value, d] as const] : [])));
  const reached = new Set<string>();
  const todo = doc.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION).flatMap(spreads);
  while (todo.length) {
    const name = todo.pop()!;
    if (reached.has(name)) continue;
    reached.add(name);
    const def = defs.get(name);
    if (def) todo.push(...spreads(def));
  }
  return reached;
}

/**
 * What stands in for a never-null object or list this fake does not have: `[]` for a list, and for an object an
 * object holding only the never-null objects and lists asked for inside it (everything else in it is absent).
 */
function standIn(spec: string, selections: SelectionSetNode | undefined, fragments: Map<string, FragmentDefinitionNode>, depth = 0): unknown {
  if (spec.startsWith("[")) return [];
  const out: Record<string, unknown> = {};
  const walk = (set: SelectionSetNode | undefined, seen: Set<string>) => {
    for (const sel of set?.selections ?? []) {
      if (sel.kind === Kind.FIELD) {
        const inner = sel.selectionSet && depth < 6 ? REQUIRED_OBJECTS[spec]?.[sel.name.value] : undefined;
        if (inner) out[sel.alias?.value ?? sel.name.value] = standIn(inner, sel.selectionSet, fragments, depth + 1);
      } else if (sel.kind === Kind.INLINE_FRAGMENT) walk(sel.selectionSet, seen);
      else if (!seen.has(sel.name.value)) walk(fragments.get(sel.name.value)?.selectionSet, new Set([...seen, sel.name.value]));
    }
  };
  walk(selections, new Set());
  return out;
}

/** A variable's value without the input fields the plugin's input type does not have. */
function pruneValue(value: unknown, type: GraphQLInputType, left: Set<string>): unknown {
  if (isNonNullType(type)) return pruneValue(value, type.ofType, left);
  if (isListType(type)) return Array.isArray(value) ? value.map((v) => pruneValue(v, type.ofType, left)) : value;
  if (!isInputObjectType(type) || !value || typeof value !== "object" || Array.isArray(value)) return value;
  const fields = type.getFields();
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const field = fields[k];
    if (!field) left.add(`${type.name}.${k}`);
    else out[k] = pruneValue(v, field.type, left);
  }
  return out;
}

/**
 * The document and variables with everything `schema` does not know cut out, or null when there was nothing to cut
 * (or the document does not parse: the plugin says why).
 */
export function prune(schema: GraphQLSchema, source: string, variables: Record<string, unknown> | undefined): Pruned | null {
  let doc: DocumentNode;
  try {
    doc = parse(source, { noLocation: true });
  } catch {
    return null;
  }
  const left = new Set<string>();
  const roots = new Set<unknown>([schema.getQueryType(), schema.getMutationType(), schema.getSubscriptionType()].filter(Boolean));
  const lostFragments = new Set<string>();
  for (const d of doc.definitions) if (d.kind === Kind.FRAGMENT_DEFINITION && !schema.getType(d.typeCondition.name.value)) lostFragments.add(d.name.value);
  const fragments = new Map(doc.definitions.flatMap((d) => (d.kind === Kind.FRAGMENT_DEFINITION ? [[d.name.value, d] as const] : [])));
  /** Never-null objects and lists that were cut: asked for as `<key>: __typename` instead, and filled in afterwards. */
  const standIns = new Map<string, Map<string, unknown>>();
  const usedBefore = variablesUsed(doc);
  const reachedBefore = fragmentsReached(doc);
  /** The type the plugin expects where each variable is (first) used. */
  const expected = new Map<string, GraphQLInputType>();
  let changed = false;

  const info = new TypeInfo(schema);
  let out: DocumentNode = visit(
    doc,
    visitWithTypeInfo(info, {
      FragmentDefinition: {
        enter(node) {
          if (!lostFragments.has(node.name.value)) return undefined;
          left.add(`... on ${node.typeCondition.name.value}`);
          return null;
        },
      },
      InlineFragment: {
        enter(node) {
          const on = node.typeCondition?.name.value;
          if (!on || schema.getType(on)) return undefined;
          left.add(`... on ${on}`);
          return null;
        },
      },
      FragmentSpread: {
        enter(node) {
          return lostFragments.has(node.name.value) ? null : undefined;
        },
      },
      Field: {
        enter(node) {
          const parent = info.getParentType();
          // Under something already unknown (a mistyped root field): leave it for the plugin to refuse.
          if (!parent || !(isObjectType(parent) || isInterfaceType(parent)) || roots.has(parent)) return undefined;
          const def = info.getFieldDef();
          // Not there at all, or there as a scalar where an object was asked for (or the other way round).
          if (def && isLeafType(getNamedType(def.type)) === !node.selectionSet) return undefined;
          left.add(`${parent.name}.${node.name.value}`);
          const spec = node.selectionSet ? REQUIRED_OBJECTS[parent.name]?.[node.name.value] : undefined;
          if (!spec) return null;
          // Linear never answers null here. Ask the plugin what the parent is, under this field's own key, so the place
          // in the answer is marked (through fragments, lists and aliases alike); `fill` swaps the mark for the stand-in.
          const key = node.alias?.value ?? node.name.value;
          if (!standIns.has(key)) standIns.set(key, new Map());
          standIns.get(key)!.set(parent.name, standIn(spec, node.selectionSet, fragments));
          const mark: FieldNode = { kind: Kind.FIELD, alias: { kind: Kind.NAME, value: key }, name: { kind: Kind.NAME, value: "__typename" } };
          return mark;
        },
      },
      Argument: {
        enter(node, _key, _parent, _path, ancestors) {
          const owner = ancestors[ancestors.length - 1];
          if (!isNode(owner) || owner.kind !== Kind.FIELD) return undefined;
          const def = info.getFieldDef();
          if (!def || info.getArgument()) return undefined;
          left.add(`${info.getParentType()?.name ?? ""}.${def.name}(${node.name.value}:)`);
          return null;
        },
      },
      ObjectField: {
        enter(node) {
          const parent = info.getParentInputType();
          const named = parent ? getNamedType(parent) : undefined;
          if (!named || !isInputObjectType(named) || named.getFields()[node.name.value]) return undefined;
          left.add(`${named.name}.${node.name.value}`);
          return null;
        },
      },
      Variable: {
        enter(node, _key, parent) {
          if (isNode(parent) && parent.kind === Kind.VARIABLE_DEFINITION) return;
          const type = info.getInputType();
          if (type && !expected.has(node.name.value)) expected.set(node.name.value, type);
        },
      },
      EnumValue: {
        // The SDK writes `orderBy: updatedAt`; where the plugin takes a String, that is the string "updatedAt".
        enter(node) {
          const type = info.getInputType();
          if (!type || getNamedType(type).name !== "String") return undefined;
          changed = true;
          return { kind: Kind.STRING, value: node.value };
        },
      },
      SelectionSet: {
        // Everything inside was cut: an object must select something, so ask what it is.
        leave(node) {
          if (node.selections.length) return undefined;
          return { ...node, selections: [{ kind: Kind.FIELD, name: { kind: Kind.NAME, value: "__typename" } }] };
        },
      },
    }),
  );

  // Fragments nothing reaches any more (the fields that spread them were cut), unless nothing reached them to begin with.
  const reached = fragmentsReached(out);
  out = { ...out, definitions: out.definitions.filter((d) => d.kind !== Kind.FRAGMENT_DEFINITION || reached.has(d.name.value) || !reachedBefore.has(d.name.value)) };

  // Variables: drop the ones only cut things used, and re-declare the ones whose type does not fit where they are used.
  const used = variablesUsed(out);
  const fixVariables = (op: OperationDefinitionNode): OperationDefinitionNode => {
    if (!op.variableDefinitions?.length) return op;
    const defs = op.variableDefinitions
      .filter((v) => used.has(v.variable.name.value) || !usedBefore.has(v.variable.name.value))
      .map((v) => {
        const want = expected.get(v.variable.name.value);
        if (!want) return v;
        const declared = typeFromAST(schema, v.type);
        if (declared && isTypeSubTypeOf(schema, declared, want)) return v;
        changed = true;
        return { ...v, type: parseType(String(want), { noLocation: true }) };
      });
    if (defs.length !== op.variableDefinitions.length) changed = true;
    return { ...op, variableDefinitions: defs };
  };
  out = { ...out, definitions: out.definitions.map((d) => (d.kind === Kind.OPERATION_DEFINITION ? fixVariables(d) : d)) };

  let vars = variables;
  if (vars && typeof vars === "object") {
    for (const d of out.definitions) {
      if (d.kind !== Kind.OPERATION_DEFINITION) continue;
      for (const v of d.variableDefinitions ?? []) {
        const name = v.variable.name.value;
        const type = typeFromAST(schema, v.type);
        if (!type || !(name in vars)) continue;
        const before = left.size;
        const value = pruneValue(vars[name], type as GraphQLInputType, left);
        if (left.size !== before) vars = { ...vars, [name]: value };
      }
    }
  }

  if (!left.size && !changed) return null;
  const fill = (data: unknown): void => {
    if (!standIns.size || !data || typeof data !== "object") return;
    if (Array.isArray(data)) return data.forEach(fill);
    const o = data as Record<string, unknown>;
    for (const [k, v] of Object.entries(o)) {
      const marked = typeof v === "string" ? standIns.get(k)?.get(v) : undefined;
      if (marked !== undefined) o[k] = structuredClone(marked);
      else fill(v);
    }
  };
  return { query: print(out), variables: vars, left: [...left], fill };
}

/** "Issue.botActor, Issue.trashed and 14 more": the names of what was cut, shortened for an Activity sentence. */
export function listLeft(left: string[], show = 6): string {
  const names = left.filter((n) => !n.startsWith("... on "));
  const all = names.length ? names : left;
  const shown = all.slice(0, show).join(", ");
  return all.length > show ? `${shown} and ${all.length - show} more` : shown;
}

/** The value an operation gives one argument of one of its top-level fields (`webhookCreate(input: ...)`), variables filled in. */
export function rootArgument(source: string, operationName: string | undefined, field: string, argument: string, variables: Record<string, unknown> | undefined): unknown {
  let doc: DocumentNode;
  try {
    doc = parse(source, { noLocation: true });
  } catch {
    return undefined;
  }
  const ops = doc.definitions.filter((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION);
  const op = (operationName && ops.find((o) => o.name?.value === operationName)) || ops[0];
  for (const sel of op?.selectionSet.selections ?? []) {
    if (sel.kind !== Kind.FIELD || sel.name.value !== field) continue;
    const arg = sel.arguments?.find((a) => a.name.value === argument);
    return arg ? valueFromASTUntyped(arg.value, variables) : undefined;
  }
  return undefined;
}
