import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { operations } from './api-contract.mjs';
import { parameterDetails, schemaErrorDetails } from './error-envelope.mjs';

const validators = new Map();
export const validator = new AjvJsonSchemaValidator();
const schemas = new Map(operations.map(tool => [tool.name,tool.inputSchema]));
// Older callers spread a returned page or workspace handle into a subsequent request.
// Strip only the known read-only handle fields before checking that request.
const viewFields = new Set(['agentName','name','mode','pages','controlGeneration','activity','blockedOrigins','pageId','origin','title','profile','profileId','profileAlias',
  'pageAvailability','readyForAgent','nextAction','scope','accountAlias','ownership','syncState','syncRevision','lastSyncedAt','security','openedByOperationId','openerPageId','documentId','pendingDialogs']);

// AJV reports every alternative of a union, starting with the first one,
// even for another action kind. Only use schema-known names in recovery hints.
function actError(schema, args, message) {
  const [,field,index] = /^data\/(\w+)(?:\/(\d+))?/.exec(message) ?? [];
  const help = (path,topic) => parameterDetails(path, `Check act with {"describe":"${topic}"}`);
  const form = args.workflow !== undefined ? 'workflow' : args.observeBefore ? 'observeBefore' : 'documentId';
  const mode = schema.allOf[0].oneOf.find(rule => rule.required.includes(form));
  const missing = [...schema.required,...mode.required].find(key => args[key] === undefined);
  if (missing) return parameterDetails('$.'+missing, 'Required for this act request');
  for (const key of Object.keys(mode.properties))
    if (args[key] !== undefined) return parameterDetails('$.'+key, 'Omit this field for the selected act form');
  if (field === 'actions' && index !== undefined) {
    const path = `$.actions[${index}]`;
    const action = args.actions[index];
    const kind = action?.kind;
    const variant = schema.properties.actions.items.oneOf.find(({properties}) =>
      typeof kind === 'string' && (properties.kind.const === kind || properties.kind.enum?.includes(kind)));
    if (!variant) return parameterDetails(path, 'Choose a supported action kind');
    if (kind === 'wait' || kind === 'spatial') return help(path,kind);
    const missing = variant.required.find(key => !Object.hasOwn(action,key));
    const reason = missing ? `Missing required field ${missing}` : `Check fields for ${kind}`;
    return parameterDetails(path, reason, {...variant,properties:{...variant.properties,kind:{const:kind}}});
  }
  if (field === 'actions') return parameterDetails('$.actions','Supply 1 to 32 actions');
  if (field === 'workflow' || field === 'bindings') return help('$.'+field,'workflow');
  if (field && Object.hasOwn(schema.properties,field)) {
    const reason = message.match(/^data\/\w+ (must [^,]+)/)?.[1];
    return parameterDetails('$.'+field, reason, schema.properties[field]);
  }
  return help('$','all');
}

export function checkAgentRequest(method, params) {
  const schema = schemas.get(method);
  if (!schema) throw Object.assign(new Error('unknown_method'), {code:'unknown_method'});
  let check = validators.get(method);
  if (!check) {
    check = validator.getValidator(schema);
    validators.set(method,check);
  }
  const args = {...params};
  if (schema.properties.workspaceId) {
    for (const key of Object.keys(args))
      if (!Object.hasOwn(schema.properties,key) && viewFields.has(key)) delete args[key];
  }
  const result = check(args);
  if (!result.valid) throw Object.assign(new Error('invalid_params'), {
    code: 'invalid_params', details: method === 'act' ? actError(schema,args,result.errorMessage) : schemaErrorDetails(schema,result.errorMessage),
  });
  return args;
}
